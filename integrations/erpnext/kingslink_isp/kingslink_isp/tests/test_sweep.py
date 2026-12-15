"""Native MariaDB lock/checkpoint rehearsal with >100 fictional workload items.

Only reconciliation/network delivery is mocked. Checkpoints use real Frappe DB
and commits; exact previous scheduler metadata is restored in cleanup. No
subscriber or financial documents are created or changed by this test.
"""
import unittest
import time
from datetime import timedelta
from unittest.mock import patch
import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import get_datetime, now_datetime
from kingslink_isp import billing


class TestISPSweep(IntegrationTestCase):
    def setUp(self):
        if not frappe.conf.get("kingslink_isp_test_site"):
            self.skipTest("Disposable kingslink_isp_test_site flag required")
        frappe.set_user("Administrator")
        keys = ("enabled", "billing_sweep_id", "billing_sweep_started_at", "billing_sweep_cursor_created", "billing_sweep_cursor_name", "billing_sweep_state", "last_worker_at", "modified", "modified_by")
        current = frappe.db.get_singles_dict("ISP Settings")
        self.original = {key: current.get(key) for key in keys}
        self.addCleanup(self.restore_metadata)
        frappe.db.set_single_value("ISP Settings", {"enabled": 1, "billing_sweep_state": "Complete"})

    def restore_metadata(self):
        frappe.db.rollback()
        frappe.db.set_single_value("ISP Settings", self.original, update_modified=False)
        frappe.db.commit()

    def test_bounded_continuation_resume_duplicate_and_failed_row_fairness(self):
        start = now_datetime() - timedelta(hours=1)
        records = [frappe._dict(name=f"qa-sweep-{i:04}", creation=start + timedelta(milliseconds=i)) for i in range(205)]
        attempted = []
        def candidates(cutoff, cursor_created=None, cursor_name="", limit=100):
            cursor = (get_datetime(cursor_created), cursor_name) if cursor_created else None
            return [r for r in records if r.creation <= get_datetime(cutoff) and (not cursor or (r.creation, r.name) > cursor)][:limit]
        def reconcile(name):
            attempted.append(name)
            if name == records[0].name: raise RuntimeError("Fictional locked/broken account")
            return frappe._dict(name=name), None
        original_commit = frappe.db.commit
        with patch("frappe.db.commit", wraps=original_commit) as commits, patch("frappe.enqueue") as enqueue, patch.object(billing, "sweep_candidates", candidates), patch.object(billing, "reconcile", reconcile):
            first = billing.tick()
            self.assertEqual(first, {"state": "Running", "processed": 100})
            state = frappe.get_single("ISP Settings")
            continuation = [call.kwargs for call in enqueue.call_args_list if call.args[0] == "kingslink_isp.billing.tick"][-1]
            self.assertTrue(continuation["enqueue_after_commit"])
            self.assertTrue(continuation["deduplicate"])
            self.assertTrue(continuation["job_id"])
            sweep_id, first_cursor = state.billing_sweep_id, state.billing_sweep_cursor_name
            self.assertEqual(first_cursor, records[99].name)
            self.assertGreaterEqual(commits.call_count, 100, "Each account checkpoint is committed independently")
            # An ordinary cron resumes a stranded chain without starting over.
            second = billing.tick()
            self.assertEqual(second["processed"], 100)
            self.assertEqual(frappe.get_single("ISP Settings").billing_sweep_id, sweep_id)
            before = len(attempted)
            stale = billing.tick(sweep_id=sweep_id, expected_cursor=first_cursor)
            self.assertEqual(stale["state"], "stale")
            self.assertEqual(len(attempted), before, "A duplicate old continuation does no work")
            current = frappe.get_single("ISP Settings")
            final = billing.tick(sweep_id=sweep_id, expected_cursor=current.billing_sweep_cursor_name)
            self.assertEqual(final, {"state": "Complete", "processed": 5})
            self.assertEqual(attempted, [row.name for row in records], "A failed account never starves later accounts")
            before = len(attempted)
            self.assertEqual(billing.tick(sweep_id=sweep_id, expected_cursor=records[-1].name)["state"], "stale")
            self.assertEqual(len(attempted), before)
            # Next real sweep retries failed accounts once; there is no infinite
            # continuation loop trapped at the failed first row.
            self.assertEqual(billing.tick()["processed"], 100)
            self.assertEqual(attempted.count(records[0].name), 2)

    def test_foreign_session_mutex_is_nonblocking(self):
        import hashlib
        import pymysql
        key = "isp-billing-" + hashlib.sha256(frappe.local.site.encode()).hexdigest()[:40]
        other = pymysql.connect(host=frappe.conf.db_host or "127.0.0.1", port=int(frappe.conf.db_port or 3306),
                                user=frappe.conf.db_user or frappe.conf.db_name,
                                password=frappe.conf.db_password, database=frappe.conf.db_name)
        try:
            with other.cursor() as cursor:
                cursor.execute("SELECT GET_LOCK(%s,0)", (key,))
                self.assertEqual(cursor.fetchone()[0], 1)
            with patch.object(billing, "reconcile") as reconcile, patch("frappe.enqueue") as enqueue:
                started = time.monotonic()
                self.assertEqual(billing.tick(), {"state": "busy", "processed": 0})
                self.assertLess(time.monotonic() - started, 2, "A second worker never waits for the active sweep")
                reconcile.assert_not_called()
                enqueue.assert_not_called()
        finally:
            with other.cursor() as cursor: cursor.execute("SELECT RELEASE_LOCK(%s)", (key,))
            other.close()

    def test_disabled_setting_never_starts_or_continues_a_sweep(self):
        frappe.db.set_single_value("ISP Settings", "enabled", 0)
        with patch.object(billing, "sweep_candidates") as candidates, patch.object(billing, "reconcile") as reconcile, patch("frappe.enqueue") as enqueue:
            self.assertEqual(billing.tick(), {"state": "disabled", "processed": 0})
            candidates.assert_not_called()
            reconcile.assert_not_called()
            enqueue.assert_not_called()
