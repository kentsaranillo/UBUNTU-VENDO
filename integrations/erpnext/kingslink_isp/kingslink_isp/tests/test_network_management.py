"""Native inventory/outbox fixtures. Disposable site only; no actual equipment.

NBI is injected, including HTTP acceptance, lost replies and cached readbacks.
Dispatch commit/rollback boundaries are mocked inside this transactional suite
so no fictional inventory records survive IntegrationTestCase rollback.
"""
import json
from datetime import timedelta, timezone
from unittest.mock import patch
from uuid import uuid4

import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import now_datetime

from kingslink_isp import network_management as network, network_transport as transport
from kingslink_isp.models import save_internal


class TestNetworkManagement(IntegrationTestCase):
    def setUp(self):
        if not frappe.conf.get("kingslink_isp_test_site"):
            self.skipTest("Disposable kingslink_isp_test_site flag required")
        frappe.set_user("Administrator")
        self.addCleanup(frappe.set_user, "Administrator")
        self.enqueue = patch("frappe.enqueue").start()
        self.addCleanup(patch.stopall)
        self.branch = frappe.get_doc({"doctype": "ISP Branch", "branch_name": "QA network branch", "external_key": str(uuid4()), "company": "Kingslink", "enabled": 1}).insert().name
        self.adapter = frappe.get_doc({"doctype": "ISP Network Adapter", "branch": self.branch, "adapter_name": "QA NBI fixture",
            "kind": "GenieACS", "enabled": 1, "endpoint_url": "https://10.91.0.2:7557", "allowed_cidr": "10.91.0.0/24",
            "username": "fixture-only", "password": "not-an-account-secret"}).insert()
        self.profile = frappe.get_doc({"doctype": "ISP Network Profile", "branch": self.branch, "profile_name": "Fictional exact model",
            "kind": "GenieACS", "manufacturer": "QA Fixture", "model": "M1", "oui": "AABBCC", "product_class": "Fixture",
            "hardware_version": "1", "software_version": "2", "qualified": 1, "qualification_note": "Fictional controlled fixture proof; no vendor compatibility claim",
            "allow_refresh": 1, "allow_reboot": 1, "allow_wifi": 1, "rx_path": "Device.Optical.Interface.1.RxPower",
            "tx_path": "Device.Optical.Interface.1.TxPower", "los_path": "Device.Optical.Interface.1.LOS", "los_true_value": "true",
            "ssid_path": "Device.WiFi.SSID.1.SSID", "wifi_password_path": "Device.WiFi.AccessPoint.1.Security.KeyPassphrase",
            "rx_scale": .01, "tx_scale": .01, "rx_warning_dbm": -27, "rx_critical_dbm": -30, "stale_seconds": 600}).insert()
        self.onu = frappe.get_doc({"doctype": "ISP ONU", "branch": self.branch, "onu_name": "Fictional ONU", "adapter": self.adapter.name,
            "profile": self.profile.name, "serial": "QA-" + uuid4().hex[:12], "acs_device_id": "AABBCC-Fixture-" + uuid4().hex[:12], "enabled": 1}).insert()
        self.calls, self.pending, self.post_status, self.post_error = [], True, 202, None
        self.device = self.device_value()
        self.request = patch.object(transport, "request", side_effect=self.nbi).start()
        network.sample_onu(self.onu.name)
        self.onu.reload()

    def device_value(self, *, ssid="Fixture WiFi", rx=-2600, age=0, software="2"):
        stamp = (now_datetime() - timedelta(seconds=age)).replace(tzinfo=network.MANILA).astimezone(timezone.utc).isoformat()
        leaf = lambda value: {"_value": value, "_timestamp": stamp}
        return {"_id": self.onu.acs_device_id, "_deviceId": {"_OUI": "AABBCC", "_ProductClass": "Fixture", "_SerialNumber": self.onu.serial},
            "_lastInform": stamp, "Device": {"DeviceInfo": {"Manufacturer": leaf("QA Fixture"), "ModelName": leaf("M1"),
                "HardwareVersion": leaf("1"), "SoftwareVersion": leaf(software)},
                "Optical": {"Interface": {"1": {"RxPower": leaf(rx), "TxPower": leaf(200), "LOS": leaf(False)}}},
                "WiFi": {"SSID": {"1": {"SSID": leaf(ssid)}}}}}

    def nbi(self, connection, method, path, body=None):
        self.calls.append((method, path, body))
        self.assertEqual(connection["endpoint_url"], self.adapter.endpoint_url)
        if method == "POST":
            self.assertEqual(frappe.db.get_value("ISP Network Action", {"onu": self.onu.name, "state": "Submitting"}, "state"), "Submitting")
            if self.post_error: raise self.post_error
            return self.post_status, {"_id": "fixture-task-123"}
        return (200, [{"_id": "fixture-task-123", "device": self.onu.acs_device_id}]) if path.startswith("/tasks/") and self.pending else (200, []) if path.startswith("/tasks/") else (200, [self.device])

    def queue(self, operation="reboot", **extra):
        args = {"onu": self.onu.name, "operation": operation, "request_id": str(uuid4()), "expected_revision": self.onu.configuration_revision,
                "reason": "Fictional reviewed test action; no actual equipment", "confirmed": 1, **extra}
        return network.queue_action(**args), args

    def dispatch(self):
        with patch.object(frappe.db, "commit"), patch.object(frappe.db, "rollback"):
            network.dispatch()

    def test_cached_reads_redact_secrets_and_do_not_probe(self):
        before = self.request.call_count
        result = network.network_dashboard(self.branch)
        details = network.onu_details(self.onu.name)
        self.assertEqual(self.request.call_count, before)
        self.assertEqual(result["onus"][0]["rx_dbm"], -26)
        self.assertEqual(result["onus"][0]["status"], "Good")
        self.assertTrue(details["onu"]["capabilities"]["reboot"])
        serialized = json.dumps(result, default=str)
        for secret in ("not-an-account-secret", "password", "payload_cipher"):
            self.assertNotIn(secret, serialized)

    def test_stable_request_replay_and_no_duplicate_submission(self):
        first, args = self.queue()
        self.assertTrue(network.queue_action(**args)["replayed"])
        with self.assertRaises(frappe.ValidationError): network.queue_action(**{**args, "reason": "A different reviewed request"})
        self.dispatch(); self.dispatch()
        self.assertEqual(len([c for c in self.calls if c[0] == "POST"]), 1)
        self.assertEqual(frappe.db.get_value("ISP Network Action", first["action"]["name"], "state"), "Pending")

    def test_acceptance_is_distinct_from_observed_and_task_disappearance_uncertain(self):
        result, _ = self.queue("wifi", ssid="Updated fixture WiFi")
        self.dispatch()
        self.pending = False
        network.sample_onu(self.onu.name)
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Uncertain")
        self.device = self.device_value(ssid="Updated fixture WiFi", age=-1)
        network.sample_onu(self.onu.name)
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Observed")

    def test_timeout_keeps_uncertainty_and_never_reposts(self):
        result, _ = self.queue()
        self.post_error = transport.NetworkError("NETWORK_RESULT_UNCONFIRMED")
        self.dispatch(); self.dispatch()
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Uncertain")
        self.assertEqual(len([c for c in self.calls if c[0] == "POST"]), 1)
        with self.assertRaises(frappe.ValidationError): self.queue()

    def test_configuration_change_cancels_unsent_and_stale_ui_is_rejected(self):
        result, _ = self.queue()
        self.adapter.enabled = 0; self.adapter.save()
        self.dispatch()
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Cancelled")
        self.assertFalse(any(c[0] == "POST" for c in self.calls))
        self.onu.onu_name = "Changed fixture label"; self.onu.save()
        with self.assertRaises(frappe.ValidationError): self.queue(expected_revision=self.onu.configuration_revision - 1)

    def test_identity_mismatch_optical_threshold_and_stale_sample(self):
        self.device = self.device_value(rx=-3100)
        network.sample_onu(self.onu.name)
        self.assertEqual(network.onu_details(self.onu.name)["onu"]["status"], "Critical")
        self.device = self.device_value(age=601)
        network.sample_onu(self.onu.name)
        self.assertEqual(network.onu_details(self.onu.name)["onu"]["status"], "Stale")
        self.device = self.device_value(software="different-firmware")
        network.sample_onu(self.onu.name)
        self.assertEqual(network.onu_details(self.onu.name)["onu"]["status"], "Identity mismatch")
        with self.assertRaises(frappe.ValidationError): self.queue()

    def test_native_branch_fences_and_finance_cannot_control(self):
        foreign = frappe.get_doc({"doctype": "ISP Branch", "branch_name": "QA other network", "external_key": str(uuid4()), "company": "Kingslink", "enabled": 1}).insert()
        user = frappe.get_doc({"doctype": "User", "email": "network-" + uuid4().hex + "@example.invalid", "first_name": "Fictional viewer",
            "send_welcome_email": 0, "roles": [{"role": "ISP Finance"}]}).insert(ignore_permissions=True)
        frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user.name}).insert()
        frappe.set_user(user.name)
        self.assertEqual(network.network_dashboard(self.branch)["onus"][0]["name"], self.onu.name)
        with self.assertRaises(frappe.PermissionError): network.network_dashboard(foreign.name)
        with self.assertRaises(frappe.PermissionError): self.queue()
        self.assertFalse(network.document_permission(self.adapter, permission_type="write"))
        self.assertFalse(network.document_permission(frappe._dict(doctype="ISP ONU", branch=foreign.name)))

    def test_cached_olt_records_operator_source_and_rejects_older_evidence(self):
        profile = frappe.get_doc({"doctype": "ISP Network Profile", "branch": self.branch, "profile_name": "Fictional OLT generic",
            "kind": "Cached OLT", "manufacturer": "Fixture", "model": "Exact fixture", "rx_scale": 1, "tx_scale": 1,
            "rx_warning_dbm": -27, "rx_critical_dbm": -30, "stale_seconds": 600}).insert()
        olt = frappe.get_doc({"doctype": "ISP OLT", "branch": self.branch, "olt_name": "Fictional OLT", "profile": profile.name}).insert()
        observed = now_datetime().replace(tzinfo=network.MANILA).astimezone(timezone.utc).isoformat()
        result = network.record_olt_sample(olt.name, olt.configuration_revision, observed, "Up", "Fictional operator inspection")
        self.assertEqual(result["source"], "Operator recorded")
        self.assertFalse(any(c[0] == "POST" for c in self.calls))
        with self.assertRaises(frappe.ValidationError):
            network.record_olt_sample(olt.name, olt.configuration_revision, "2020-01-01T00:00:00Z", "Down", "An older fictional observation")

    def test_native_acceptance_does_not_claim_secret_readback_or_leak_payload(self):
        self.post_status = 200
        result, _ = self.queue("wifi", ssid="Updated fixture WiFi", wifi_password="fixture-new-private-key")
        action = frappe.get_doc("ISP Network Action", result["action"]["name"])
        self.assertNotIn("fixture-new-private-key", action.payload_cipher)
        self.dispatch()
        self.device = self.device_value(ssid="Updated fixture WiFi", age=-1)
        network.sample_onu(self.onu.name)
        row = network.onu_details(self.onu.name)["actions"][0]
        self.assertEqual(row["state"], "Acknowledged")
        self.assertIn("independent readback", row["acknowledgement"])
        self.assertNotIn("fixture-new-private-key", json.dumps(row, default=str))
        action.reload(); action.reason = "Attempted native audit rewrite"
        with self.assertRaises(frappe.PermissionError): action.save()

    def test_model_changes_require_qualification_and_generic_fields_are_real_types(self):
        self.profile.rx_path = "Device.Optical.Interface.2.RxPower"
        self.profile.save()
        self.assertFalse(self.profile.qualified)
        self.assertFalse(network.onu_details(self.onu.name)["onu"]["capabilities"]["wifi"])
        allowed = set(frappe.get_meta("DocField").get_field("fieldtype").options.splitlines())
        for doctype in network.TYPES:
            for df in frappe.get_meta(doctype).fields:
                self.assertIn(df.fieldtype, allowed)

    def test_changed_onu_target_requires_new_identity_collection(self):
        old_context = self.onu.identity_context
        self.onu.acs_device_id = "AABBCC-Fixture-rebound-" + uuid4().hex[:8]
        self.onu.serial = "QA-REBOUND-" + uuid4().hex[:8]
        self.onu.save()
        self.assertEqual(self.onu.identity_context, old_context)
        details = network.onu_details(self.onu.name)["onu"]
        self.assertFalse(details["identity_match"])
        self.assertEqual(details["status"], "Unknown")
        with self.assertRaises(frappe.ValidationError): self.queue()
        self.assertFalse(any(call[0] == "POST" for call in self.calls))
        self.device = self.device_value()
        network.sample_onu(self.onu.name)
        self.onu.reload()
        self.assertNotEqual(self.onu.identity_context, old_context)
        result, _ = self.queue()
        self.dispatch()
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Pending")

    def test_adapter_and_reviewed_profile_changes_invalidate_prior_identity(self):
        self.adapter.endpoint_url = "https://10.91.0.3:7557"
        self.adapter.save()
        with self.assertRaises(frappe.ValidationError): self.queue()
        network.sample_onu(self.onu.name)
        self.onu.reload()
        self.assertTrue(network.onu_details(self.onu.name)["onu"]["capabilities"]["reboot"])
        self.profile.stale_seconds = 601
        self.profile.qualification_note = "New fictional review of the exact firmware and changed freshness policy"
        self.profile.save()
        self.assertTrue(self.profile.qualified)
        with self.assertRaises(frappe.ValidationError): self.queue()
        network.sample_onu(self.onu.name)
        self.onu.reload()
        self.assertTrue(network.onu_details(self.onu.name)["onu"]["capabilities"]["reboot"])

    def test_identity_freshness_is_checked_at_queue_and_durable_submission(self):
        result, _ = self.queue()
        with patch.object(network, "now_datetime", return_value=now_datetime() + timedelta(seconds=601)):
            self.assertFalse(network.onu_details(self.onu.name)["onu"]["capabilities"]["reboot"])
            with self.assertRaises(frappe.ValidationError): self.queue()
            self.dispatch()
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Cancelled")
        self.assertFalse(any(call[0] == "POST" for call in self.calls))
        self.device.pop("_lastInform")
        network.sample_onu(self.onu.name)
        self.onu.reload()
        with self.assertRaises(frappe.ValidationError): self.queue()

    def test_missing_legacy_identity_context_requires_new_readback(self):
        self.onu.identity_context = None
        save_internal(self.onu)
        with self.assertRaises(frappe.ValidationError): self.queue()
        network.sample_onu(self.onu.name)
        self.onu.reload()
        self.assertTrue(network.onu_details(self.onu.name)["onu"]["capabilities"]["reboot"])

    def test_fresh_inform_does_not_qualify_stale_or_undated_identity_values(self):
        self.device = self.device_value()
        self.device["Device"]["DeviceInfo"]["SoftwareVersion"]["_timestamp"] = self.device_value(age=601)["_lastInform"]
        network.sample_onu(self.onu.name)
        self.onu.reload()
        with self.assertRaises(frappe.ValidationError): self.queue()
        self.device["Device"]["DeviceInfo"]["SoftwareVersion"].pop("_timestamp")
        network.sample_onu(self.onu.name)
        self.onu.reload()
        with self.assertRaises(frappe.ValidationError): self.queue()
        self.assertFalse(any(call[0] == "POST" for call in self.calls))
        result, _ = self.queue("refresh")
        self.dispatch()
        post = [call for call in self.calls if call[0] == "POST"]
        self.assertEqual(len(post), 1)
        self.assertEqual(post[0][2]["name"], "getParameterValues")
        self.assertNotIn(self.profile.wifi_password_path, post[0][2]["parameterNames"])
        self.assertEqual(frappe.db.get_value("ISP Network Action", result["action"]["name"], "state"), "Pending")

    def test_static_device_metadata_needs_no_invented_parameter_timestamp(self):
        self.device["_deviceId"]["_Manufacturer"] = "QA Fixture"
        self.device["Device"]["DeviceInfo"].pop("Manufacturer")
        self.device["Device"]["DeviceInfo"]["ModelName"].pop("_timestamp")
        network.sample_onu(self.onu.name)
        self.onu.reload()
        self.assertTrue(network.onu_details(self.onu.name)["onu"]["capabilities"]["reboot"])
