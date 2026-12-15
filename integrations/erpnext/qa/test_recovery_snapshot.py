"""Execute the retained ERP snapshot with an in-memory DB and local fake PDFs."""
import ast
from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[3] / "deploy" / "erpnext" / "preview-recovery.py"
TREE = ast.parse(SOURCE.read_text(encoding="utf-8"))
SNAPSHOT = next(node for node in TREE.body if isinstance(node, ast.FunctionDef) and node.name == "snapshot")
ERP_CODE = ast.literal_eval(next(node.value for node in SNAPSHOT.body if isinstance(node, ast.Assign) and node.targets[0].id == "erp"))


class Row(dict):
    def __getattr__(self, key): return self[key]


class NativeValidationError(Exception):
    pass


class RecoverySnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.site = Path(self.temporary.name)
        self.files = self.site / "private" / "files"
        self.files.mkdir(parents=True)
        (self.files / "fictional-payslip.pdf").write_bytes(b"%PDF-1.7\nFictional private payroll fixture\n")
        self.token = "PRIVATE_LINK_TOKEN_NEVER_PRINT"
        self.values = {"outbox-cipher": "PRIVATE_OUTBOX_NEVER_PRINT", "network-cipher": "PRIVATE_WIFI_KEY_NEVER_PRINT",
                       "checkout-cipher": "PRIVATE_GATEWAY_KEY_NEVER_PRINT", "token-cipher": self.token}
        self.rows = {
            "Company": [Row(name="Fictional company")], "GL Entry": [Row(name="GL1", debit=5, credit=5)],
            "ISP Subscription": [Row(name="PRIVATE_CUSTOMER_NAME_NEVER_PRINT", configuration_revision=3, desired_sequence=8)],
            "ISP Branch": [Row(name="BRANCH1")], "ISP Network Adapter": [Row(name="ADAPTER1")], "ISP Payment Route": [Row(name="ROUTE1")],
            "Salary Detail": [Row(name="SAL-CHILD", parent="SAL1", amount=1000)],
            "ISP Work Material": [Row(name="WORK-CHILD", parent="WORK1", quantity=2)],
            "ISP Payment Link Attempt": [Row(name="LINK-CHILD", request_id="fictional-request")],
            "ISP Outbox": [Row(name="OUT1", payload_cipher="outbox-cipher")],
            "ISP Network Action": [Row(name="ACT1", payload_cipher="network-cipher")],
            "ISP Checkout": [Row(name="CHECK1", credential_cipher="checkout-cipher")],
            "ISP Payment Link": [Row(name="LINK1", token_cipher="token-cipher", token_hash=hashlib.sha256(self.token.encode()).hexdigest())],
            "File": [Row(name="PRIVATE_STAFF_FILENAME_NEVER_PRINT", attached_to_doctype="Salary Slip", is_private=1,
                         file_url="/private/files/fictional-payslip.pdf")],
        }
        self.passwords = {("ISP Settings", "ISP Settings", "bridge_secret"): "PRIVATE_SINGLE_BRIDGE_SECRET_NEVER_PRINT",
                          ("ISP Subscription", "PRIVATE_CUSTOMER_NAME_NEVER_PRINT", "password"): "PRIVATE_PPPOE_SECRET_NEVER_PRINT",
                          ("ISP Network Adapter", "ADAPTER1", "password"): "PRIVATE_NBI_SECRET_NEVER_PRINT",
                          ("ISP Payment Route", "ROUTE1", "secret_key"): "PRIVATE_ROUTE_SECRET_NEVER_PRINT",
                          ("ISP Payment Route", "ROUTE1", "webhook_secret"): "PRIVATE_WEBHOOK_SECRET_NEVER_PRINT"}
        self.read_only, self.decrypted, self.calls, self.password_calls = False, [], [], []

    def run_snapshot(self):
        fake = ModuleType("frappe")
        fake.conf = Row(kingslink_isp_preview=True, encryption_key="PRIVATE_SITE_KEY_NEVER_PRINT")
        fake.init = fake.connect = fake.set_user = fake.destroy = lambda *a, **k: None
        def sql(statement, values=None):
            if statement == "START TRANSACTION READ ONLY": self.read_only = True; return []
            self.assertTrue(self.read_only)
            if statement.startswith("SELECT 1 FROM `__Auth`"):
                self.assertEqual(statement, "SELECT 1 FROM `__Auth` WHERE doctype=%s AND name=%s AND fieldname=%s AND encrypted=1 LIMIT 1")
                return [(1,)] if tuple(values) in self.passwords else []
            self.assertTrue(statement.startswith("SELECT COALESCE(SUM(debit)"))
            return [(5, 5)]
        def exists(doctype, name):
            self.assertTrue(self.read_only)
            self.assertEqual(doctype, "DocType")
            return name in self.rows or name == "ISP Settings"
        fake.db = SimpleNamespace(sql=sql, exists=exists, rollback=lambda: None)
        def get_all(doctype, *, fields, order_by, limit_page_length, filters=None):
            self.assertTrue(self.read_only)
            self.assertEqual((order_by, limit_page_length), ("name asc", 0))
            self.calls.append((doctype, fields, filters))
            rows = sorted(self.rows[doctype], key=lambda row: row["name"])
            if filters: rows = [row for row in rows if all(row.get(key) == value for key, value in filters.items())]
            return [Row(row) if fields == ["*"] else Row({key: row.get(key) for key in fields}) for row in rows]
        fake.get_all = get_all
        def get_doc(doctype, name):
            def get_password(field, raise_exception=False):
                self.password_calls.append((doctype, name, field, raise_exception))
                value = self.passwords.get((doctype, name, field))
                if isinstance(value, NativeValidationError) and not raise_exception: return None
                if isinstance(value, Exception): raise value
                return value
            return SimpleNamespace(get_password=get_password)
        fake.get_doc = get_doc
        fake.get_site_path = lambda *parts: str(self.site.joinpath(*parts))
        password = ModuleType("frappe.utils.password")
        def decrypt(cipher): self.decrypted.append(cipher); return self.values[cipher]
        password.decrypt = decrypt
        output, namespace = io.StringIO(), {}
        with patch.dict(sys.modules, {"frappe": fake, "frappe.utils": ModuleType("frappe.utils"), "frappe.utils.password": password}), patch.object(os, "chdir"), redirect_stdout(output):
            exec(compile(ERP_CODE, "<retained ERP snapshot>", "exec"), namespace)
        text = output.getvalue()
        for secret in list(self.values.values()) + [v for v in self.passwords.values() if isinstance(v,str)] + ["PRIVATE_SITE_KEY_NEVER_PRINT", "PRIVATE_CUSTOMER_NAME_NEVER_PRINT", "PRIVATE_STAFF_FILENAME_NEVER_PRINT"]:
            self.assertNotIn(secret, text)
        return json.loads(text)

    def test_hashes_all_existing_native_children_and_decrypts_without_outputting_rows(self):
        result = self.run_snapshot()
        self.assertEqual(set(result["records"]), set(self.rows))
        self.assertEqual(result["counts"]["Salary Detail"], 1)
        self.assertEqual(set(self.decrypted), set(self.values))
        self.assertEqual(result["decrypted_records"], {name: 1 for name in ("ISP Outbox", "ISP Network Action", "ISP Checkout", "ISP Payment Link")})
        self.assertNotIn("subscriptions", result)
        for row in result["records"].values(): self.assertRegex(row["sha256"], r"^[a-f0-9]{64}$")
        digest = hashlib.sha256((self.files / "fictional-payslip.pdf").read_bytes()).hexdigest()
        self.assertEqual(result["private_payslip_files"]["files"][0]["sha256"], digest)
        self.assertEqual(result["private_payslip_files"]["count"], 1)
        self.assertEqual(result["password_fields"]["ISP Branch.bridge_secret"]["count"], 0)
        self.assertEqual(result["password_fields"]["ISP Settings.bridge_secret"]["count"], 1)
        self.assertTrue(all(call[3] is True for call in self.password_calls))
        self.assertNotIn(("ISP Branch", "BRANCH1", "bridge_secret", True), self.password_calls)

    def test_child_change_and_pdf_change_each_change_their_proof(self):
        initial = self.run_snapshot()
        self.rows["Salary Detail"][0]["amount"] = 2000
        changed = self.run_snapshot()
        self.assertEqual(initial["counts"], changed["counts"])
        self.assertNotEqual(initial["records"]["Salary Detail"]["sha256"], changed["records"]["Salary Detail"]["sha256"])
        (self.files / "fictional-payslip.pdf").write_bytes(b"%PDF-1.7\nChanged fixture\n")
        changed_file = self.run_snapshot()
        self.assertNotEqual(changed["private_payslip_files"], changed_file["private_payslip_files"])

    def test_bad_token_hash_and_missing_or_undecryptable_credentials_fail(self):
        self.rows["ISP Payment Link"][0]["token_hash"] = "0" * 64
        with self.assertRaisesRegex(AssertionError, "token recovery mismatch"): self.run_snapshot()
        self.rows["ISP Payment Link"][0]["token_hash"] = hashlib.sha256(self.token.encode()).hexdigest()
        self.rows["ISP Checkout"][0]["credential_cipher"] = None
        with self.assertRaisesRegex(AssertionError, "Encrypted recovery value is missing"): self.run_snapshot()
        self.rows["ISP Checkout"][0]["credential_cipher"] = "not-decryptable"
        with self.assertRaises(KeyError): self.run_snapshot()

    def test_private_attachment_rejects_cloud_query_fragment_and_traversal(self):
        for value in ("https://cloud.invalid/private.pdf", "//cloud.invalid/private.pdf", "/private/files/../outside.pdf",
                      "/private/files/%2e%2e/outside.pdf", "/private/files/missing.pdf", "/private/files/fictional-payslip.pdf?download=1",
                      "/private/files/fictional-payslip.pdf#fragment", "/private/files/%00file", "/etc/passwd"):
            self.rows["File"][0]["file_url"] = value
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, "missing or outside site private files"): self.run_snapshot()

    def test_resolved_attachment_cannot_escape_through_symlink(self):
        outside = self.site / "outside.pdf"; outside.write_bytes(b"PRIVATE_OUTSIDE_NEVER_READ")
        link = self.files / "escape.pdf"
        self.rows["File"][0]["file_url"] = "/private/files/escape.pdf"
        try: link.symlink_to(outside)
        except OSError:
            # Windows can prohibit unprivileged symlinks. Exercise the same
            # post-resolution containment guard with an injected resolved path.
            original = Path.resolve
            def resolve(path, **kwargs): return outside if path == link else original(path, **kwargs)
            with patch.object(Path, "resolve", autospec=True, side_effect=resolve):
                with self.assertRaisesRegex(RuntimeError, "missing or outside site private files"): self.run_snapshot()
        else:
            with self.assertRaisesRegex(RuntimeError, "missing or outside site private files"): self.run_snapshot()

    def test_private_files_root_cannot_redirect_outside_exact_site_path(self):
        redirected = self.site / "elsewhere"; redirected.mkdir()
        original = Path.resolve
        def resolve(path, **kwargs): return redirected if path == self.files else original(path, **kwargs)
        with patch.object(Path, "resolve", autospec=True, side_effect=resolve):
            with self.assertRaisesRegex(RuntimeError, "exact site private files directory"): self.run_snapshot()

    def test_explicit_native_password_proofs_change_on_value_loss_or_rotation(self):
        key = ("ISP Network Adapter", "ADAPTER1", "password")
        before = self.run_snapshot()["password_fields"]["ISP Network Adapter.password"]
        self.passwords[key] = "PRIVATE_ROTATED_NBI_SECRET_NEVER_PRINT"
        rotated = self.run_snapshot()["password_fields"]["ISP Network Adapter.password"]
        self.assertEqual(before["count"], rotated["count"])
        self.assertNotEqual(before["hmac_sha256"], rotated["hmac_sha256"])
        del self.passwords[key]
        self.assertEqual(self.run_snapshot()["password_fields"]["ISP Network Adapter.password"]["count"], 0)
        self.passwords[key] = NativeValidationError("Fictional native decryption failure")
        with self.assertRaisesRegex(NativeValidationError, "Fictional native decryption failure"): self.run_snapshot()
        self.assertTrue(all(call[3] is True for call in self.password_calls))


if __name__ == "__main__": unittest.main()
