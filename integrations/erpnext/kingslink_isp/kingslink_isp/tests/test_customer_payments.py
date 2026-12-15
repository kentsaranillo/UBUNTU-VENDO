"""Rollback-only public invoice capability acceptance. No merchant HTTP."""
import hashlib
import json
from datetime import timedelta
from unittest.mock import MagicMock, patch
from uuid import uuid4
import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import now_datetime
from kingslink_isp import customer_payments as cap, payments as pay
from kingslink_isp.tests import test_payments as payment_fixtures


class TestCustomerPayments(IntegrationTestCase):
    onboard = payment_fixtures.TestISPPayments.onboard
    install = payment_fixtures.TestISPPayments.install
    receipt = payment_fixtures.TestISPPayments.receipt
    new_checkout = payment_fixtures.TestISPPayments.new_checkout
    paid_resource = payment_fixtures.TestISPPayments.paid_resource
    event = payment_fixtures.TestISPPayments.event
    signed = payment_fixtures.TestISPPayments.signed
    ingest = payment_fixtures.TestISPPayments.ingest
    verify = payment_fixtures.TestISPPayments.verify

    def setUp(self):
        payment_fixtures.TestISPPayments.setUp(self)
        self.rate = patch.object(cap, "rate", return_value=True).start()
        # Keep the committed provider result within native fixture rollback too.
        self.commit_result = patch.object(cap, "_commit_result").start()

    def link(self):
        sub, _ = self.onboard()
        installed = self.install(sub)
        args = {"invoice": installed["invoice"], "request_id": str(uuid4()), "ttl_days": 3}
        result = cap.issue_link(**args)
        return sub, installed, result, result["url"].rsplit("#", 1)[1], args

    def create(self, token, request_id=None, callback=None):
        def response(method, path, key, body=None):
            self.assertEqual((method, path), ("POST", "/v2/checkout_sessions"))
            self.assertEqual(body["data"]["attributes"]["success_url"], "https://payments.example.com/isp-pay#" + token)
            if callback: callback()
            return {"data": {"id": "cs_" + uuid4().hex, "type": "checkout_session", "attributes": {
                "checkout_url": "https://checkout.paymongo.com/qa#handoff", "livemode": False,
                "reference_number": body["data"]["attributes"]["reference_number"]}}}
        with patch.object(pay, "provider", side_effect=response) as provider:
            value = cap.create_link_checkout(token, request_id or str(uuid4()))
        return value, provider.call_count

    def test_issue_capability_exact_replay_encryption_and_no_ordinary_dto_secret(self):
        _, _, result, token, args = self.link()
        self.assertIn("no-store", frappe.local.response_headers["Cache-Control"])
        self.assertEqual(len(token), 43)
        self.assertNotIn("?token", result["url"])
        original = frappe.get_doc("ISP Payment Link", result["link"])
        self.assertEqual(original.token_hash, hashlib.sha256(token.encode()).hexdigest())
        self.assertNotIn(token, original.token_cipher)
        replay = cap.issue_link(**args)
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["url"], result["url"])
        self.assertEqual(replay["expires_at"], result["expires_at"])
        with self.assertRaises(frappe.ValidationError): cap.issue_link(**{**args, "ttl_days": 7})
        public = json.dumps(cap.list_links(self.branch), default=str)
        self.assertNotIn(token, public)
        self.assertNotIn("token_cipher", public)
        self.assertNotIn("token_hash", public)
        for invalid in (0, 8, "3.5"):
            with self.assertRaises(frappe.ValidationError): cap.issue_link(args["invoice"], str(uuid4()), invalid)

    def test_public_shell_and_status_are_read_only_minimal_and_secure(self):
        _, _, result, token, _ = self.link()
        before = tuple(frappe.db.count(t) for t in ("ISP Checkout", "Payment Entry", "GL Entry", "ISP Payment Link Attempt"))
        from kingslink_isp.www.isp_pay import get_context
        with patch("kingslink_isp.www.isp_pay.get_csrf_token", return_value="qa-csrf"), patch.object(pay, "provider", side_effect=AssertionError("GET/status must never probe")):
            context = get_context(frappe._dict())
            self.assertEqual(context.csrf_token, "qa-csrf")
            frappe.set_user("Guest")
            status = cap.link_status(token)
        self.assertEqual(tuple(frappe.db.count(t) for t in ("ISP Checkout", "Payment Entry", "GL Entry", "ISP Payment Link Attempt")), before)
        self.assertTrue(status["available"])
        self.assertEqual(set(status), {"available", "invoice", "company", "currency", "balance_centavos", "due_date", "expires_at", "settled", "online_available", "checkout"})
        self.assertNotIn("customer", status)
        self.assertNotIn(token, json.dumps(status))
        headers = frappe.local.response_headers
        self.assertIn("no-store", headers["Cache-Control"])
        self.assertEqual(headers["Referrer-Policy"], "no-referrer")
        self.assertIn("noindex", headers["X-Robots-Tag"])
        self.assertIn("script-src 'self'", headers["Content-Security-Policy"])

    def test_invalid_expired_revoked_capabilities_never_create_checkout(self):
        _, _, result, token, _ = self.link()
        cap.revoke_link(result["link"], 1)
        frappe.set_user("Guest")
        with patch.object(pay, "create_capability_checkout", side_effect=AssertionError("Invalid capability must not submit")):
            self.assertEqual(cap.link_status(token), cap.link_status("invalid"))
            self.assertFalse(cap.create_link_checkout(token, str(uuid4()))["available"])
        frappe.set_user("Administrator")
        _, _, other, token, _ = self.link()
        frappe.db.set_value("ISP Payment Link", other["link"], "expires_at", now_datetime() - timedelta(seconds=1), update_modified=False)
        frappe.set_user("Guest")
        with patch.object(pay, "create_capability_checkout", side_effect=AssertionError("Expired capability must not submit")):
            self.assertFalse(cap.link_status(token)["available"])
            self.assertFalse(cap.create_link_checkout(token, str(uuid4()))["available"])

    def test_guest_checkout_uses_only_own_frozen_invoice_and_keeps_original_user(self):
        sub, installed, result, token, _ = self.link()
        before = frappe.db.count("Payment Entry")
        frappe.set_user("Guest")
        value, calls = self.create(token)
        self.assertEqual(calls, 1)
        self.assertEqual(value["checkout"]["state"], "Ready")
        self.assertEqual(frappe.session.user, "Guest")
        self.assertEqual(frappe.db.count("Payment Entry"), before)
        checkout = frappe.get_doc("ISP Checkout", {"payment_link": result["link"]})
        self.assertEqual((checkout.invoice, checkout.customer, checkout.branch, checkout.company, checkout.actor), (installed["invoice"], sub["customer"], self.branch, "Kingslink", "Guest"))
        self.assertNotIn("provider_payment_id", value["checkout"])
        self.assertNotIn("credential_cipher", json.dumps(value))
        with self.assertRaises(TypeError): cap.create_link_checkout(token, str(uuid4()), invoice="foreign")
        with self.assertRaises(TypeError): cap.create_link_checkout(token, str(uuid4()), route="foreign")
        with self.assertRaises(frappe.PermissionError): pay.create_checkout(str(uuid4()), installed["invoice"], self.route)

    def test_guest_uuid_retry_and_multiple_capabilities_never_duplicate_current_checkout(self):
        _, installed, result, token, _ = self.link()
        other = cap.issue_link(installed["invoice"], str(uuid4()), 2)
        other_token = other["url"].rsplit("#", 1)[1]
        nonce = str(uuid4())
        frappe.set_user("Guest")
        first, _ = self.create(token, nonce)
        with patch.object(pay, "provider", side_effect=AssertionError("Retry must not POST")):
            self.assertTrue(cap.create_link_checkout(token, nonce)["replayed"])
            another = cap.create_link_checkout(token, str(uuid4()))
            self.assertEqual(another["checkout"]["checkout_url"], first["checkout"]["checkout_url"])
            self.assertFalse(cap.create_link_checkout(other_token, nonce)["available"])
        self.assertEqual(frappe.db.count("ISP Checkout", {"invoice": installed["invoice"]}), 1)

    def test_staff_ready_reuse_rejects_stale_amount_without_new_provider_call(self):
        _, installed, checkout, _ = self.new_checkout()
        result = cap.issue_link(installed["invoice"], str(uuid4()))
        token = result["url"].rsplit("#", 1)[1]
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=AssertionError("Ready staff intent must be reused")):
            response = cap.create_link_checkout(token, str(uuid4()))
        self.assertEqual(response["checkout"]["checkout_url"], checkout["checkout_url"])
        frappe.set_user("Administrator")
        self.receipt(installed["invoice"], 100)
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=AssertionError("Changed balance cannot charge")):
            response = cap.create_link_checkout(token, str(uuid4()))
            self.assertEqual(response["checkout"]["state"], "Review")
            self.assertNotIn("checkout_url", response["checkout"])
            self.assertFalse(cap.link_status(token)["online_available"])

    def test_uncertain_existing_intent_and_disabled_public_route_never_resubmit(self):
        _, installed, result, token, _ = self.link()
        nonce = str(uuid4())
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=pay.ProviderError("PROVIDER_UNAVAILABLE", True)) as provider:
            first = cap.create_link_checkout(token, nonce)
            second = cap.create_link_checkout(token, nonce)
            third = cap.create_link_checkout(token, str(uuid4()))
        self.assertEqual(provider.call_count, 1)
        for value in (first, second, third):
            self.assertEqual(value["checkout"]["state"], "Uncertain")
            self.assertNotIn("checkout_url", value["checkout"])
        frappe.set_user("Administrator")
        config = frappe.get_doc("ISP Payment Route", self.route)
        config.enabled = 0
        config.save()
        _, _, result, token, _ = self.link()
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=AssertionError("No configured public route must not submit")):
            self.assertFalse(cap.link_status(token)["online_available"])
            self.assertFalse(cap.create_link_checkout(token, str(uuid4()))["online_available"])

    def test_guest_webhook_receipt_updates_balance_without_browser_payment_claim(self):
        _, _, result, token, _ = self.link()
        frappe.set_user("Guest")
        self.create(token)
        checkout = frappe.get_doc("ISP Checkout", {"payment_link": result["link"]})
        proof = self.paid_resource(pay.checkout_public(checkout))
        self.verify(self.ingest(proof), proof)
        self.assertEqual(frappe.session.user, "Guest")
        status = cap.link_status(token)
        self.assertTrue(status["settled"])
        self.assertEqual(status["balance_centavos"], 0)
        self.assertNotIn("active", status)
        with self.assertRaises(TypeError): cap.create_link_checkout(token, str(uuid4()), paid=True)

    def test_revocation_during_provider_call_does_not_disclose_checkout_url(self):
        _, _, result, token, _ = self.link()
        frappe.set_user("Guest")
        def revoke():
            self.assertEqual(frappe.session.user, "Administrator")
            cap.revoke_link(result["link"], 1)
        value, calls = self.create(token, callback=revoke)
        self.assertEqual(calls, 1)
        self.assertFalse(value["available"])
        self.assertEqual(frappe.session.user, "Guest")
        self.assertTrue(frappe.db.exists("ISP Checkout", {"payment_link": result["link"]}), "Provider intent is retained for reconciliation")

    def test_staff_scope_native_immutability_rate_fail_closed_and_private_core_not_whitelisted(self):
        _, _, result, token, args = self.link()
        for role in ("ISP Viewer", "ISP Operator", "ISP Finance"):
            frappe.set_user("Administrator")
            user = frappe.get_doc({"doctype": "User", "email": "qa-cap-" + uuid4().hex[:8] + "@example.com", "first_name": "QA cap scope", "send_welcome_email": 0, "roles": [{"role": role}]}).insert(ignore_permissions=True)
            if role != "ISP Finance": frappe.get_doc({"doctype": "ISP Branch Access", "user": user.name, "branch": self.branch}).insert()
            frappe.set_user(user.name)
            with self.assertRaises(frappe.PermissionError): cap.issue_link(args["invoice"], str(uuid4()))
            with self.assertRaises(frappe.PermissionError): cap.revoke_link(result["link"], 1)
            with self.assertRaises(frappe.PermissionError): cap.list_links(self.branch)
        frappe.set_user("Administrator")
        doc = frappe.get_doc("ISP Payment Link", result["link"])
        doc.expires_at = now_datetime() + timedelta(days=100)
        with self.assertRaises(frappe.PermissionError): doc.save(ignore_permissions=True)
        self.assertNotIn(pay.create_capability_checkout, frappe.whitelisted)
        self.assertNotIn(pay._create_checkout, frappe.whitelisted)
        with patch.object(cap, "rate", return_value=False), patch.object(pay, "provider", side_effect=AssertionError("Rate-limited request must not submit")):
            self.assertFalse(cap.link_status(token)["available"])
            self.assertFalse(cap.create_link_checkout(token, str(uuid4()))["available"])

    def test_closed_and_expired_attempts_confirmed_by_server_require_a_new_pay_click(self):
        _, installed, result, token, _ = self.link()
        nonce = str(uuid4())
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=pay.ProviderError("PROVIDER_HTTP_401", False)) as create:
            failed = cap.create_link_checkout(token, nonce)
        self.assertEqual(create.call_count, 1)
        self.assertEqual(failed["checkout"]["state"], "Failed")
        frappe.set_user("Administrator")
        checkout = frappe.get_doc("ISP Checkout", {"payment_link": result["link"]})
        pay.close_rejected_checkout(checkout.name, str(checkout.modified), "QA operator fixed a rejected setup")
        before = frappe.db.count("ISP Checkout")
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=AssertionError("Status/old UUID cannot create another checkout")):
            status = cap.link_status(token, nonce)
            self.assertEqual(status["attempt_state"], "Closed")
            self.assertEqual(status["checkout"]["state"], "Closed")
            self.assertTrue(status["checkout"]["can_start_new_attempt"])
            self.assertEqual(cap.create_link_checkout(token, nonce)["checkout"]["state"], "Closed")
        self.assertEqual(frappe.db.count("ISP Checkout"), before)
        fresh_nonce = str(uuid4())
        fresh, calls = self.create(token, fresh_nonce)
        self.assertEqual(calls, 1)
        self.assertEqual(fresh["checkout"]["state"], "Ready")
        current = frappe.get_doc("ISP Checkout", {"active_invoice_key": installed["invoice"]})
        frappe.set_user("Administrator")
        expired = {"data": {"id": current.provider_session_id, "type": "checkout_session", "attributes": {
            "reference_number": "KISP:" + current.name, "livemode": False, "status": "expired", "payments": []}}}
        with patch.object(pay, "provider", return_value=expired): pay.reconcile_checkout(current.name)
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=AssertionError("Expired reply cannot automatically POST")):
            expired_status = cap.link_status(token, fresh_nonce)
        self.assertEqual(expired_status["attempt_state"], "Expired")
        self.assertEqual(expired_status["checkout"]["state"], "Expired")
        self.assertTrue(expired_status["checkout"]["can_start_new_attempt"])

    def test_wallet_limits_and_finance_issuance_replay_have_no_store(self):
        _, installed, result, token, args = self.link()
        cap.issue_link(**args)
        self.assertIn("no-store", frappe.local.response_headers["Cache-Control"])
        # Native invoice test fixture: balance can be too small for wallets even
        # though it remains payable through ordinary provider office processes.
        frappe.db.set_value("Sales Invoice", installed["invoice"], "outstanding_amount", 0.5, update_modified=False)
        frappe.set_user("Guest")
        with patch.object(pay, "provider", side_effect=AssertionError("Wallet-limit balances cannot POST")):
            self.assertFalse(cap.link_status(token)["online_available"])
            self.assertFalse(cap.create_link_checkout(token, str(uuid4()))["online_available"])
        self.assertEqual(frappe.db.count("ISP Checkout", {"invoice": installed["invoice"]}), 0)
