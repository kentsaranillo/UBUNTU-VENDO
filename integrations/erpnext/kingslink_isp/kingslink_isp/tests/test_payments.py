"""Disposable-site PayMongo acceptance. Provider HTTP/intent commit are mocked.

Native invoices, Payment Entries and GL validation are real transaction fixtures.
Never configure merchant credentials or run this against production data.
"""
import hashlib
import hmac
import json
import time
from unittest.mock import patch
from uuid import uuid4
import frappe
from frappe.tests import IntegrationTestCase
from kingslink_isp import payments as pay, api, billing
from kingslink_isp.tests import test_flow as flow


class TestISPPayments(IntegrationTestCase):
    onboard = flow.TestISPFlow.onboard
    install = flow.TestISPFlow.install
    receipt = flow.TestISPFlow.receipt

    def setUp(self):
        flow.TestISPFlow.setUp(self)
        # Production commits an intent before external POST. Keep only these
        # fictional fixture records inside the integration test rollback.
        self.commit_intent = patch("kingslink_isp.payments._commit_intent").start()
        self.resolve = patch("kingslink_isp.payments.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("8.8.8.8", 443))]).start()
        collection = frappe.db.get_value("Company", "Kingslink", "default_cash_account") or frappe.db.get_value("Account", {"company": "Kingslink", "account_type": "Cash", "is_group": 0}, "name")
        route = frappe.get_doc({"doctype": "ISP Payment Route", "branch": self.branch, "company": "Kingslink", "route_name": "QA fictional PayMongo",
                               "enabled": 1, "mode": "Test", "collection_account": collection, "public_base_url": "https://payments.example.com",
                               "secret_key": "sk_test_" + "q" * 40, "webhook_secret": "whsec-qa-" + "s" * 40}).insert()
        self.route = route.name
        self.webhook_secret = route.get_password("webhook_secret")

    def new_checkout(self, **kwargs):
        subscriber, _ = self.onboard(**kwargs)
        installed = self.install(subscriber)
        args = {"request_id": str(uuid4()), "invoice": installed["invoice"], "route": self.route}
        session = "cs_" + uuid4().hex
        def create(method, path, key, body=None):
            self.assertEqual((method, path), ("POST", "/v2/checkout_sessions"))
            self.assertTrue(self.commit_intent.called, "Intent must precede provider POST")
            self.assertEqual(frappe.db.get_value("ISP Checkout", {"request_id": args["request_id"]}, "state"), "Submitting")
            self.assertEqual(body["data"]["attributes"]["payment_method_types"], ["gcash", "paymaya"])
            self.assertNotIn("pass_on_fees", body["data"]["attributes"])
            return {"data": {"id": session, "type": "checkout_session", "attributes": {"checkout_url": "https://checkout.paymongo.com/" + session + "#provider-token", "livemode": False,
                     "reference_number": body["data"]["attributes"]["reference_number"]}}}
        with patch.object(pay, "provider", side_effect=create):
            checkout = pay.create_checkout(**args)
        return subscriber, installed, checkout, args

    def paid_resource(self, checkout, payment=None, **attrs):
        return {"id": checkout["provider_session_id"], "type": "checkout_session", "attributes": {
            "reference_number": "KISP:" + checkout["name"], "livemode": False,
            "payments": [{"id": payment or "pay_" + uuid4().hex, "type": "payment", "attributes": {
                "amount": checkout["amount_centavos"], "currency": "PHP", "status": "paid", "livemode": False}}], **attrs}}

    def event(self, resource, event_id=None, mode=False):
        return {"data": {"id": event_id or "evt_" + uuid4().hex, "type": "event", "attributes": {
            "type": "checkout_session.payment.paid", "livemode": mode, "data": resource}}}

    def signed(self, value, timestamp=None):
        raw = json.dumps(value, separators=(",", ":")).encode()
        stamp = str(int(time.time()) if timestamp is None else timestamp)
        signature = hmac.new(self.webhook_secret.encode(), stamp.encode() + b"." + raw, hashlib.sha256).hexdigest()
        return raw, "t=" + stamp + ",te=" + signature + ",li="

    def ingest(self, resource, event_id=None):
        raw, header = self.signed(self.event(resource, event_id))
        return pay.ingest(self.route, raw, header)

    def verify(self, event, resource):
        with patch.object(pay, "provider", return_value={"data": resource}) as get:
            result = pay.process_event(event.name)
        get.assert_called_once()
        self.assertEqual(get.call_args.args[:2], ("GET", "/v1/checkout_sessions/" + resource["id"]))
        return result

    def test_create_terms_idempotency_disabled_route_and_no_secret_dto(self):
        _, _, checkout, args = self.new_checkout()
        self.assertEqual(checkout["state"], "Ready")
        self.assertIn("#provider-token", checkout["checkout_url"])
        with patch.object(pay, "provider", side_effect=AssertionError("Replay must not POST")):
            retry = pay.create_checkout(**args)
        self.assertTrue(retry["replayed"])
        self.assertEqual(retry["name"], checkout["name"])
        with self.assertRaises(frappe.ValidationError): pay.create_checkout(**{**args, "request_id": str(uuid4())})
        config = frappe.get_doc("ISP Payment Route", self.route)
        config.enabled = 0
        config.secret_key = config.webhook_secret = ""
        config.save()
        config.reload()
        self.assertEqual(config.get_password("webhook_secret"), self.webhook_secret)
        self.assertEqual(config.get_password("secret_key"), "sk_test_" + "q" * 40)
        subscriber, _ = self.onboard()
        installed = self.install(subscriber)
        with patch.object(pay, "provider", side_effect=AssertionError("Disabled must not POST")):
            with self.assertRaises(frappe.ValidationError): pay.create_checkout(str(uuid4()), installed["invoice"], self.route)
        public = json.dumps(pay.dashboard(self.branch), default=str)
        self.assertNotIn(self.webhook_secret, public)
        self.assertNotIn("sk_test_" + "q" * 40, public)
        self.assertNotIn("credential_cipher", public)
        config.mode = "Live"
        with self.assertRaises(frappe.ValidationError): config.save()

    def test_signature_raw_timestamp_mode_and_flat_event_normalization(self):
        _, _, checkout, _ = self.new_checkout()
        resource = self.paid_resource(checkout)
        raw, header = self.signed(self.event(resource))
        pay.verify_signature(raw, header, self.webhook_secret, "Test")
        for body, signature in ((raw + b" ", header), self.signed(self.event(resource), int(time.time()) - 301), (raw, header.replace("te=", "li="))):
            with self.assertRaises(frappe.AuthenticationError): pay.verify_signature(body, signature, self.webhook_secret, "Test")
        flat = {"event_type": "send.webhook", "data": {"type": "checkout_session.payment.paid", "livemode": False, "data": resource}}
        first = pay.normalize(flat)
        self.assertEqual(first, pay.normalize(flat))
        self.assertTrue(first["event_id"].startswith("derived_"))
        mode = self.event(resource, mode=True)
        with self.assertRaises(pay.ProviderError): pay.normalize(mode)

    def test_verified_native_payment_exact_duplicate_and_cancelled_receipt_never_recredits(self):
        sub, _, checkout, _ = self.new_checkout()
        proof = self.paid_resource(checkout)
        first = self.ingest(proof)
        before = frappe.db.count("Payment Entry")
        frappe.set_user("Guest")  # Queued signed-webhook jobs may retain Guest context.
        result = self.verify(first, proof)
        self.assertEqual(frappe.session.user, "Guest")
        frappe.set_user("Administrator")
        self.assertEqual(result["state"], "Allocated")
        self.assertEqual(frappe.db.count("Payment Entry"), before + 1)
        receipt = frappe.get_doc("Payment Entry", result["payment_entry"])
        self.assertEqual(receipt.docstatus, 1)
        self.assertEqual(receipt.owner, "Administrator")
        ledger = frappe.get_all("GL Entry", filters={"voucher_type": "Payment Entry", "voucher_no": receipt.name, "is_cancelled": 0}, fields=["debit", "credit"])
        self.assertTrue(ledger)
        self.assertEqual(round(sum(r.debit for r in ledger), 2), round(sum(r.credit for r in ledger), 2))
        self.assertEqual(receipt.references[0].reference_name, checkout["invoice"])
        same = self.ingest(proof, first.event_id)
        self.assertEqual(same.name, first.name)
        with patch.object(pay, "provider", side_effect=AssertionError("Allocated replay cannot refetch/post")):
            self.assertEqual(pay.process_event(same.name)["payment_entry"], receipt.name)
        another = self.ingest(proof)
        self.assertEqual(self.verify(another, proof)["payment_entry"], receipt.name)
        self.assertEqual(frappe.db.count("Payment Entry"), before + 1)
        receipt.cancel()
        duplicate = self.ingest(proof)
        self.assertEqual(self.verify(duplicate, proof)["payment_entry"], receipt.name)
        self.assertEqual(frappe.db.count("Payment Entry"), before + 1)
        self.assertEqual(pay.checkout_status(checkout["name"])["payment_docstatus"], 2)
        service, _ = billing.reconcile(sub["subscription"])
        self.assertFalse(service.desired_enabled)

    def test_cash_race_amount_mismatch_and_foreign_session_are_reviewed(self):
        _, installed, checkout, _ = self.new_checkout()
        proof = self.paid_resource(checkout)
        self.receipt(installed["invoice"], checkout["amount_centavos"] / 200)
        before = frappe.db.count("Payment Entry")
        result = self.verify(self.ingest(proof), proof)
        self.assertEqual(result["state"], "Review")
        self.assertEqual(result["error_code"], "INVOICE_BALANCE_OR_SCOPE_CHANGED")
        self.assertEqual(frappe.db.count("Payment Entry"), before)
        _, _, second, _ = self.new_checkout()
        bad = self.paid_resource(second)
        bad["attributes"]["payments"][0]["attributes"]["amount"] -= 1
        self.assertEqual(self.verify(self.ingest(bad), bad)["state"], "Review")
        _, _, third, _ = self.new_checkout()
        original = self.paid_resource(third)
        foreign = self.paid_resource(third, reference_number="KISP:" + str(uuid4()))
        self.assertEqual(self.verify(self.ingest(original), foreign)["state"], "Review")
        self.assertEqual(frappe.db.count("Payment Entry"), before)

    def test_provider_payment_cannot_fund_two_checkouts_and_event_body_conflicts(self):
        _, _, first, _ = self.new_checkout()
        proof = self.paid_resource(first)
        event = self.ingest(proof)
        payment = self.verify(event, proof)["payment_entry"]
        _, _, second, _ = self.new_checkout()
        duplicate = self.paid_resource(second, payment=proof["attributes"]["payments"][0]["id"])
        before = frappe.db.count("Payment Entry")
        self.assertEqual(self.verify(self.ingest(duplicate), duplicate)["error_code"], "PAYMENT_ALREADY_BOUND")
        mutated = self.paid_resource(first)
        conflict = self.ingest(mutated, event.event_id)
        self.assertEqual(conflict.error_code, "EVENT_BODY_CONFLICT")
        self.assertEqual(conflict.payment_entry, payment)
        self.assertEqual(frappe.db.count("Payment Entry"), before)

    def test_uncertain_create_never_resubmits_and_verified_expiry_releases_invoice(self):
        sub, _ = self.onboard()
        installed = self.install(sub)
        args = {"request_id": str(uuid4()), "invoice": installed["invoice"], "route": self.route}
        with patch.object(pay, "provider", side_effect=pay.ProviderError("PROVIDER_UNAVAILABLE", True)) as call:
            first = pay.create_checkout(**args)
            replay = pay.create_checkout(**args)
        self.assertEqual(first["state"], "Uncertain")
        self.assertTrue(replay["replayed"])
        call.assert_called_once()
        expired = {"data": {"id": "cs_" + uuid4().hex, "type": "checkout_session", "attributes": {
            "reference_number": "KISP:" + first["name"], "livemode": False, "status": "expired", "payments": []}}}
        with patch.object(pay, "provider", return_value=expired) as get:
            result = pay.reconcile_checkout(first["name"], expired["data"]["id"])
        self.assertEqual(result["state"], "Expired")
        self.assertEqual(get.call_args.args[0], "GET")
        self.assertFalse(frappe.db.get_value("ISP Checkout", first["name"], "active_invoice_key"))

    def test_early_verified_webhook_binding_is_not_overwritten_by_late_create(self):
        sub, _ = self.onboard()
        installed = self.install(sub)
        args = {"request_id": str(uuid4()), "invoice": installed["invoice"], "route": self.route}
        session_id = "cs_" + uuid4().hex
        def early(method, path, key, body=None):
            doc = frappe.get_doc("ISP Checkout", {"request_id": args["request_id"]})
            snapshot = pay.checkout_public(doc)
            snapshot["provider_session_id"] = session_id
            proof = self.paid_resource(snapshot)
            event = self.ingest(proof)
            with patch.object(pay, "provider", return_value={"data": proof}): pay.process_event(event.name)
            return {"data": {"id": "cs_" + uuid4().hex, "type": "checkout_session", "attributes": {
                "livemode": False, "reference_number": "KISP:" + doc.name,
                "checkout_url": "https://checkout.paymongo.com/late"}}}
        with patch.object(pay, "provider", side_effect=early): result = pay.create_checkout(**args)
        self.assertEqual(result["state"], "Paid")
        self.assertEqual(result["provider_session_id"], session_id)
        self.assertEqual(result["error_code"], "SESSION_BINDING_CONFLICT")
        self.assertTrue(result["payment_entry"])

    def test_paid_while_held_stays_blocked_and_test_mode_cannot_credit_unmarked_site(self):
        sub, _, checkout, _ = self.new_checkout()
        current = api.subscription_status(sub["subscription"])
        api.set_hold(sub["subscription"], held=1, reason="QA native hold must win", expected_configuration_revision=current["configuration_revision"])
        proof = self.paid_resource(checkout)
        self.verify(self.ingest(proof), proof)
        service, _ = billing.reconcile(sub["subscription"])
        self.assertFalse(service.desired_enabled)
        _, _, second, _ = self.new_checkout()
        proof = self.paid_resource(second)
        before = frappe.db.count("Payment Entry")
        with patch.dict(frappe.conf, {"kingslink_isp_test_site": 0}):
            self.assertEqual(self.verify(self.ingest(proof), proof)["state"], "Test Verified")
        self.assertEqual(frappe.db.count("Payment Entry"), before)

    def test_roles_branch_and_native_evidence_edit_fences(self):
        _, _, checkout, _ = self.new_checkout()
        for role in ("ISP Viewer", "ISP Operator", "ISP Finance"):
            frappe.set_user("Administrator")
            user = frappe.get_doc({"doctype": "User", "email": "qa-pay-" + uuid4().hex[:8] + "@example.com", "first_name": "QA payment scope", "send_welcome_email": 0,
                                   "roles": [{"role": role}]}).insert(ignore_permissions=True)
            if role != "ISP Finance": frappe.get_doc({"doctype": "ISP Branch Access", "user": user.name, "branch": self.branch}).insert()
            frappe.set_user(user.name)
            with self.assertRaises(frappe.PermissionError): pay.checkout_status(checkout["name"])
            with self.assertRaises(frappe.PermissionError): pay.dashboard(self.branch)
            self.assertFalse(frappe.has_permission("ISP Checkout", "read", doc=frappe.get_doc("ISP Checkout", checkout["name"])))
            if role == "ISP Finance":
                self.assertEqual(frappe.get_list("ISP Checkout", filters={"name": checkout["name"]}, pluck="name"), [])
            else:
                with self.assertRaises(frappe.PermissionError): frappe.get_list("ISP Checkout", filters={"name": checkout["name"]}, pluck="name")
        frappe.set_user("Administrator")
        doc = frappe.get_doc("ISP Checkout", checkout["name"])
        doc.state = "Paid"
        with self.assertRaises(frappe.PermissionError): doc.save(ignore_permissions=True)
        self.assertEqual(frappe.db.get_value("ISP Checkout", doc.name, "state"), "Ready")

    def test_fixed_provider_transport_tls_no_redirect_proxy_or_unbounded_body(self):
        from unittest.mock import MagicMock
        import ssl
        response = MagicMock(status=200)
        response.read1.side_effect = [b'{"data":{}}', b'']
        connection = MagicMock()
        connection.getresponse.return_value = response
        with patch.object(pay.http.client, "HTTPSConnection", return_value=connection) as factory:
            self.assertEqual(pay.provider("GET", "/v1/checkout_sessions/cs_QA", "sk_test_qa"), {"data": {}})
        self.assertEqual(factory.call_args.args, ("api.paymongo.com", 443))
        self.assertEqual(factory.call_args.kwargs["timeout"], 3)
        self.assertTrue(factory.call_args.kwargs["context"].check_hostname)
        self.assertEqual(factory.call_args.kwargs["context"].verify_mode, ssl.CERT_REQUIRED)
        self.assertEqual(connection.request.call_args.args[:2], ("GET", "/v1/checkout_sessions/cs_QA"))
        self.assertTrue(connection.sock.settimeout.called)
        response.close.assert_called_once()
        connection.close.assert_called_once()
        with self.assertRaises(pay.ProviderError): pay.provider("GET", "https://evil.example/", "unused")
        self.assertEqual(pay.url("https://checkout.paymongo.com/cs_QA#secret-token"), "https://checkout.paymongo.com/cs_QA#secret-token")
        for unsafe in ("http://checkout.paymongo.com/", "https://checkout.paymongo.com.evil.example/", "https://user@checkout.paymongo.com/", "https://checkout.paymongo.com:8443/"):
            with self.assertRaises(pay.ProviderError): pay.url(unsafe)

    def test_frozen_settlement_account_survives_branch_default_change(self):
        _, _, checkout, _ = self.new_checkout()
        frozen = frappe.db.get_value("ISP Checkout", checkout["name"], "collection_account")
        parent = frappe.db.get_value("Account", {"company": "Kingslink", "is_group": 1, "root_type": "Asset"}, "name")
        other = frappe.get_doc({"doctype": "Account", "account_name": "QA alternate clearing " + uuid4().hex[:8], "company": "Kingslink",
                               "parent_account": parent, "is_group": 0, "account_type": "Bank", "account_currency": "PHP"}).insert()
        branch = frappe.get_doc("ISP Branch", self.branch)
        branch.collection_account = other.name
        branch.save()
        proof = self.paid_resource(checkout)
        result = self.verify(self.ingest(proof), proof)
        self.assertEqual(result["state"], "Allocated")
        self.assertEqual(frappe.db.get_value("Payment Entry", result["payment_entry"], "paid_to"), frozen)

    def test_inflight_terminal_review_and_native_failure_preserve_funds_and_caller(self):
        _, _, checkout, _ = self.new_checkout()
        proof = self.paid_resource(checkout)
        event = self.ingest(proof)
        before = (frappe.db.count("Payment Entry"), frappe.db.count("GL Entry"))
        def during_get(*args, **kwargs):
            current = frappe.get_doc("ISP Payment Event", event.name)
            current.state, current.error_code = "Review", "QA_INFLIGHT_REVIEW"
            pay.save(current)
            return {"data": proof}
        with patch.object(pay, "provider", side_effect=during_get):
            self.assertEqual(pay.process_event(event.name)["state"], "Review")
        self.assertEqual((frappe.db.count("Payment Entry"), frappe.db.count("GL Entry")), before)
        self.assertEqual(frappe.db.get_value("ISP Payment Event", event.name, "error_code"), "QA_INFLIGHT_REVIEW")
        _, _, other, _ = self.new_checkout()
        proof = self.paid_resource(other)
        event = self.ingest(proof)
        before = (frappe.db.count("Payment Entry"), frappe.db.count("GL Entry"))
        frappe.set_user("Guest")
        with patch("erpnext.accounts.doctype.payment_entry.payment_entry.get_payment_entry", side_effect=frappe.ValidationError("QA native allocation failure")):
            self.assertEqual(self.verify(event, proof)["error_code"], "NATIVE_ALLOCATION_FAILED")
        self.assertEqual(frappe.session.user, "Guest")
        frappe.set_user("Administrator")
        self.assertEqual((frappe.db.count("Payment Entry"), frappe.db.count("GL Entry")), before)
        self.assertEqual(frappe.db.get_value("ISP Checkout", other["name"], "provider_payment_id"), proof["attributes"]["payments"][0]["id"])

    def test_checkout_review_blocks_new_webhook_until_explicit_provider_reconciliation(self):
        _, _, checkout, _ = self.new_checkout()
        proof = self.paid_resource(checkout)
        held = frappe.get_doc("ISP Checkout",checkout["name"])
        held.state,held.error_code = "Review","QA_REVIEW_REQUIRED"
        pay.save(held)
        before = (frappe.db.count("Payment Entry"),frappe.db.count("GL Entry"))
        first = self.ingest(proof)
        self.assertEqual(self.verify(first,proof)["error_code"],"CHECKOUT_REVIEW_REQUIRED")
        second = self.ingest(proof)
        self.assertEqual(self.verify(second,proof)["state"],"Review")
        self.assertEqual((frappe.db.count("Payment Entry"),frappe.db.count("GL Entry")),before)
        with patch.object(pay,"provider",return_value={"data":proof}):
            pay.reconcile_checkout(checkout["name"])
        explicit = frappe.db.get_value("ISP Payment Event",{"checkout":checkout["name"],"source":"Provider Read"},"name")
        self.assertTrue(explicit)
        self.assertEqual(self.verify(frappe.get_doc("ISP Payment Event",explicit),proof)["state"],"Allocated")
        self.assertEqual(frappe.db.count("Payment Entry"),before[0]+1)

    def test_new_explicit_reconciliation_recovers_after_native_posting_failure(self):
        _, _, checkout, _ = self.new_checkout()
        proof = self.paid_resource(checkout)
        before = (frappe.db.count("Payment Entry"),frappe.db.count("GL Entry"))
        first_id = str(uuid4())
        with patch.object(pay,"provider",return_value={"data":proof}):
            pay.reconcile_checkout(checkout["name"],request_id=first_id)
        first = frappe.get_doc("ISP Payment Event",{"checkout":checkout["name"],"event_id":"reconcile_"+first_id})
        with patch("erpnext.accounts.doctype.payment_entry.payment_entry.get_payment_entry",side_effect=frappe.ValidationError("QA configuration repaired later")):
            self.assertEqual(self.verify(first,proof)["state"],"Review")
        self.assertEqual((frappe.db.count("Payment Entry"),frappe.db.count("GL Entry")),before)
        second_id = str(uuid4())
        with patch.object(pay,"provider",return_value={"data":proof}):
            pay.reconcile_checkout(checkout["name"],request_id=second_id)
        second = frappe.get_doc("ISP Payment Event",{"checkout":checkout["name"],"event_id":"reconcile_"+second_id})
        self.assertNotEqual(first.name,second.name)
        result = self.verify(second,proof)
        self.assertEqual(result["state"],"Allocated")
        with patch.object(pay,"provider",return_value={"data":proof}):
            pay.reconcile_checkout(checkout["name"],request_id=second_id)
        with patch.object(pay,"provider") as no_recheck:
            self.assertEqual(pay.process_event(second.name)["payment_entry"],result["payment_entry"])
            no_recheck.assert_not_called()
        self.assertEqual(frappe.db.count("Payment Entry"),before[0]+1)

    def rejected_checkout(self, code="PROVIDER_HTTP_400"):
        sub, _ = self.onboard()
        installed = self.install(sub)
        args = {"request_id": str(uuid4()), "invoice": installed["invoice"], "route": self.route}
        with patch.object(pay, "provider", side_effect=pay.ProviderError(code, False)):
            value = pay.create_checkout(**args)
        return sub, installed, value, args

    def test_definitive_rejection_local_close_allows_only_a_new_explicit_request(self):
        _, installed, value, original_args = self.rejected_checkout("PROVIDER_HTTP_401")
        before = (frappe.db.count("Payment Entry"), frappe.db.count("GL Entry"))
        with patch.object(pay, "provider", side_effect=AssertionError("Local closure must never call provider")):
            closed = pay.close_rejected_checkout(value["name"], value["modified"], "QA merchant credentials rejected; create corrected route")
            replay = pay.close_rejected_checkout(value["name"], value["modified"], "QA immutable close replay")
            self.assertEqual(pay.create_checkout(**original_args)["state"], "Closed")
        self.assertEqual(closed["state"], "Closed")
        self.assertEqual(replay["state"], "Closed")
        self.assertEqual(closed["error_code"], "PROVIDER_HTTP_401")
        self.assertFalse(frappe.db.get_value("ISP Checkout", value["name"], "active_invoice_key"))
        audit = frappe.get_all("Comment", filters={"reference_doctype": "ISP Checkout", "reference_name": value["name"], "comment_type": "Info"}, pluck="content")
        self.assertEqual(len(audit), 1)
        self.assertIn("PROVIDER_HTTP_401", audit[0])
        self.assertIn("Administrator", audit[0])
        self.assertEqual((frappe.db.count("Payment Entry"), frappe.db.count("GL Entry")), before)
        config = frappe.get_doc("ISP Payment Route", self.route)
        config.enabled = 0
        config.save()
        fixed = frappe.get_doc({"doctype": "ISP Payment Route", "branch": self.branch, "company": "Kingslink", "route_name": "QA corrected route", "mode": "Test", "enabled": 1,
            "collection_account": config.collection_account, "public_base_url": config.public_base_url, "secret_key": "sk_test_" + "f" * 40, "webhook_secret": "whsec-qa-fixed-" + "s" * 40}).insert()
        result = {"data": {"id": "cs_" + uuid4().hex, "type": "checkout_session", "attributes": {"livemode": False, "checkout_url": "https://checkout.paymongo.com/fixed"}}}
        with patch.object(pay, "provider", return_value=result) as create:
            fresh = pay.create_checkout(str(uuid4()), installed["invoice"], fixed.name)
        self.assertEqual(fresh["state"], "Ready")
        self.assertNotEqual(fresh["name"], value["name"])
        create.assert_called_once()

    def test_rejected_close_cas_roles_and_all_unknown_funds_states_are_denied(self):
        _, _, failed, _ = self.rejected_checkout()
        with self.assertRaises(frappe.TimestampMismatchError): pay.close_rejected_checkout(failed["name"], "stale", "QA reject stale editor")
        with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(failed["name"], failed["modified"], "short")
        for role in ("ISP Viewer", "ISP Operator", "ISP Finance"):
            user = frappe.get_doc({"doctype": "User", "email": "qa-close-" + uuid4().hex[:8] + "@example.com", "first_name": "QA close scope", "send_welcome_email": 0, "roles": [{"role": role}]}).insert(ignore_permissions=True)
            if role != "ISP Finance": frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user.name}).insert()
            frappe.set_user(user.name)
            with self.assertRaises(frappe.PermissionError): pay.close_rejected_checkout(failed["name"], failed["modified"], "QA unauthorized release")
            frappe.set_user("Administrator")
        doc = frappe.get_doc("ISP Checkout", failed["name"])
        for state in ("Submitting", "Uncertain", "Review", "Ready", "Paid", "Test Verified"):
            doc.state = state
            pay.save(doc)
            with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(doc.name, str(doc.modified), "QA unknown funds cannot release")
        doc.state, doc.error_code = "Failed", "PROVIDER_HTTP_500"
        pay.save(doc)
        with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(doc.name, str(doc.modified), "QA ambiguous provider error")
        doc.error_code, doc.provider_session_id = "PROVIDER_HTTP_400", "cs_" + uuid4().hex
        pay.save(doc)
        with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(doc.name, str(doc.modified), "QA session exists already")
        doc.provider_session_id, doc.provider_payment_id = None, "pay_" + uuid4().hex
        pay.save(doc)
        with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(doc.name, str(doc.modified), "QA provider funds already exist")
        doc.provider_payment_id = None
        pay.save(doc)
        checkout = pay.checkout_public(doc)
        checkout["provider_session_id"] = "cs_" + uuid4().hex
        self.ingest(self.paid_resource(checkout))
        with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(doc.name, str(doc.modified), "QA received event blocks release")
        _, _, allocated, _ = self.new_checkout()
        proof = self.paid_resource(allocated)
        self.verify(self.ingest(proof), proof)
        record = frappe.get_doc("ISP Checkout", allocated["name"])
        record.state, record.error_code = "Failed", "PROVIDER_HTTP_400"
        record.provider_session_id = record.provider_payment_id = None
        pay.save(record)  # Private inconsistent fixture: receipt evidence must win.
        with self.assertRaises(frappe.ValidationError): pay.close_rejected_checkout(record.name, str(record.modified), "QA receipt cannot be released")

    def test_future_paid_evidence_on_closed_checkout_requires_finance_provider_read(self):
        _, _, failed, _ = self.rejected_checkout()
        pay.close_rejected_checkout(failed["name"], failed["modified"], "QA definite rejection local closure")
        snapshot = dict(failed)
        snapshot["provider_session_id"] = "cs_" + uuid4().hex
        proof = self.paid_resource(snapshot)
        before = (frappe.db.count("Payment Entry"), frappe.db.count("GL Entry"))
        event = self.ingest(proof)
        self.assertEqual(self.verify(event, proof)["error_code"], "CLOSED_CHECKOUT_FUNDS")
        self.assertEqual((frappe.db.count("Payment Entry"), frappe.db.count("GL Entry")), before)
        with patch.object(pay, "provider", return_value={"data": proof}):
            pay.reconcile_checkout(failed["name"], proof["id"], request_id=str(uuid4()))
        request = frappe.get_doc("ISP Payment Event", {"checkout": failed["name"], "source": "Provider Read"})
        result = self.verify(request, proof)
        self.assertEqual(result["state"], "Allocated")
        self.assertEqual(frappe.db.count("Payment Entry"), before[0] + 1)
        self.assertEqual(pay.process_event(request.name)["payment_entry"], result["payment_entry"])

    def test_used_route_native_password_masks_retain_keys_without_false_revision(self):
        self.new_checkout()
        route = frappe.get_doc("ISP Payment Route", self.route)
        self.assertTrue(route.is_dummy_password(route.secret_key))
        self.assertTrue(route.is_dummy_password(route.webhook_secret))
        original = {key: route.get_password(key) for key in ("secret_key", "webhook_secret")}
        version = route.revision
        route.save()
        self.assertEqual(route.revision, version, "Unchanged native masks are not credential edits")
        route.reload()
        route.enabled = 0
        route.save()
        self.assertEqual(route.revision, version + 1)
        route.reload()
        route.enabled = 1
        route.save()
        self.assertEqual(route.revision, version + 2)
        route.reload()
        # Both arbitrary dummy lengths are accepted by the actual native helper;
        # neither is a real new secret or a logical configuration edit.
        route.secret_key, route.webhook_secret = "*", "*" * 37
        route.save()
        self.assertEqual(route.revision, version + 2)
        route.reload()
        for key, value in original.items(): self.assertEqual(route.get_password(key), value)
        route.secret_key = "sk_test_" + "different" * 7
        with self.assertRaises(frappe.ValidationError): route.save()
