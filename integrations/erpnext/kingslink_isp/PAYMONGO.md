# PayMongo hosted invoice checkout

This module belongs to the separate ERPNext ISP application. It does not use Vendo wallets, coins, accounts, databases, or payment settings. It defaults to no enabled payment routes and makes no merchant calls during installation or migration.

## Configuration

An ISP Owner/System Manager creates a native **ISP Payment Route**, choosing its branch, configured PHP company, Test/Live mode, and an enabled PHP bank/cash collection account. When the branch has a collection-account default, new checkout must use it. Use a dedicated clearing account and perform native bank reconciliation/fee accounting for provider settlements; this module records the gross customer receipt and does not invent settlement fees.

The API secret key and webhook signing secret are separate native Password fields restricted to owner-level access. Enabling requires a public HTTPS domain (not an IP literal/private DNS destination) and matching mode credentials. The public domain is not provisioned by this application. Configure only the `checkout_session.payment.paid` provider event, with endpoint:

`https://<configured-domain>/api/method/kingslink_isp.payments.webhook?route=<native-route-id>`

Public ingress must preserve raw request bytes and enforce appropriate request size/rate limits. Ordinary authenticated Desk financial actions retain Frappe session/CSRF validation. The guest endpoint accepts only POST and exact signed provider messages; no CSRF exemption is added to financial methods.

After a checkout exists, its route's company/branch, mode, account, public URL and credentials cannot change. Disable it and create a new route for key/settlement rotation. Old disabled routes can still reconcile previously accepted funds. Preserve the original Frappe site encryption key in complete backups: each checkout also freezes encrypted merchant credentials. Changing a branch's later default cannot redirect an already-created checkout's receipt; a now-invalid frozen account sends funds to review.

## Authenticated methods

Methods are under `kingslink_isp.payments`:

- `dashboard(branch)` returns bounded public route/checkout/event summaries to assigned-branch Finance/Owner roles. It contains no passwords or encrypted credentials.
- POST `create_checkout(request_id, invoice, route)` requires branch Finance authority and an unpaid submitted PHP invoice. It freezes its complete remaining amount, customer, company, account and merchant mode. A UUID is bound to actor/route/invoice. The response includes a provider-hosted `checkout_url` only after validating its exact HTTPS host. Its provider fragment, when present, is part of the browser handoff and must not be logged or persisted in analytics.
- `checkout_status(checkout)` reads the same scoped public state. A cancelled native Payment Entry remains visible as `payment_docstatus:2`; it never causes another automatic receipt.
- POST `reconcile_checkout(checkout, provider_session_id=None)` performs an authenticated provider GET only. It can bind a previously unknown session only when the provider's reference/mode match the frozen request. Verified paid evidence is queued for the same allocation worker; provider-confirmed expiry without paid funds releases the invoice for another explicit checkout. Staff cannot submit a paid flag or screenshot proof.

Native route configuration uses normal Frappe timestamp checks and a server-generated revision. Checkout/event records are read-only and system-generated. Operator/Viewer roles cannot read financial checkout evidence or merchant configuration.

## Financial boundary

A durable `Submitting` intent is committed **before** the external POST. A timeout, malformed/ambiguous result, or crash does not authorize another POST. Repeating the same UUID returns its saved status. The invoice remains fenced until its existing request is reconciled; there is no automatic new charge or recurring provider auto-debit.

The provider transport uses fixed `https://api.paymongo.com`, certificate verification, disabled environment proxies, no redirects, bounded time/body sizes, v2 creation and v1 retrieval. Wallet methods are GCash and Maya (`paymaya`). No pass-on-fees option is enabled, preserving the invoice's exact amount. Browser success/cancel destinations are navigation only.

Webhook verification uses HMAC-SHA256 over the timestamp, a period, and the **exact raw body**, with a five-minute timestamp window and the mode-specific `te`/`li` signature. The route identifies the trusted signing secret. Both documented legacy and current flat event envelopes are normalized; absent event IDs derive a stable session/payment identity. Only allowlisted evidence is stored, not raw customer/provider payloads.

A verified webhook is durably queued after commit. The worker re-fetches the session using the frozen merchant secret and strictly checks session/reference, mode, exactly one paid payment ID, positive exact PHP amount, and unchanged native invoice/customer/company/branch/outstanding balance. Refunded/disputed evidence is not allocated. Manual-payment races, changed terms, repeated payment IDs across invoices, and conflicting events enter financial review without discarding the provider reference.

Only then does the private worker temporarily use the Administrator accounting context to let native ERPNext create and submit one Receive Payment Entry against that invoice; it restores the original worker user in `finally`. The original initiating actor remains on the immutable checkout. Native allocation failures roll back their posting savepoint and enter review with a safe error code, retaining the verified provider-fund binding. Native ledger validation and the existing after-commit billing reconciliation remain authoritative. A paid invoice cannot override a hold, cancellation or closed subscription. Duplicate events with new event IDs reuse the original receipt; cancelling that receipt does not let a replay recreate it. No automatic provider refunds or chargeback bookkeeping are implemented: review uses native financial processes.

Test-mode funds never credit ordinary production books/access. They can create native receipts only on an explicitly marked disposable `kingslink_isp_test_site`; otherwise the record becomes **Test Verified**. The bounded scheduler retries already-verified event GETs (20 per pass), never uncertain checkout POSTs.

## Verification and limitations

`kingslink_isp.tests.test_payments` uses real native ERPNext invoices/Payment Entries under integration-test rollback. Provider HTTP and the intent commit are mocked so fictional financial fixtures cannot escape rollback; tests assert the intent precedes POST. This is not a real merchant charge or proof of public webhook reachability. Configure no real merchant key during QA.

The tests cover creation/replay, signature bytes/time/mode, flat events, duplicate/cancelled receipts, cash races, amount/customer/session mismatch, payment reuse, uncertain creation/verified expiry, early-webhook/late-create binding races, hold precedence, production test-mode refusal, branch/role/secret fences, frozen settlement account changes, and fixed TLS transport.

Official current references: [Hosted Checkout](https://docs.paymongo.com/docs/payment-channels-hosted-checkout), [v2 creation](https://docs.paymongo.com/reference/create_checkout_sessions_2), [v1 retrieval](https://docs.paymongo.com/reference/get_checkout_sessions), [webhook signing/setup](https://docs.paymongo.com/docs/developer-tools-webhook-setup-management), and [event envelopes](https://docs.paymongo.com/docs/developer-tools-webhooks-events). These describe provider contracts; merchant onboarding, enabled channels, public DNS/TLS, settlement reconciliation and production capacity still require commissioning.


## Definitively rejected checkout recovery

POST `close_rejected_checkout(checkout, expected_modified, reason)` is branch-Finance only. It locks the invoice before the checkout, checks native invoice read permission and the timestamp, and releases only a **Failed** local attempt with an approved definitive HTTP rejection (400/401/403/404/405/415/422), no provider session/payment/receipt, and no stored payment event. It records an escaped audit comment preserving the original error, actor and reason; it does not call PayMongo, expire a provider resource, post a receipt, or start a new request. Closed retries are read-only. Submitting, Uncertain, Review, Ready, Paid and Test Verified cannot be released this way.

After explicit local closure (or authenticated provider-confirmed expiry), a customer may choose **Pay online** again with a new request UUID. The page clears its old UUID only after server-confirmed Closed/Expired state and never submits automatically. Other failed/uncertain states remain fenced. A later contradictory signed paid event on a Closed checkout enters `CLOSED_CHECKOUT_FUNDS` review without automatic allocation. Finance must perform a fresh authenticated provider-read reconciliation; the unchanged invoice-balance and unique payment/receipt rules still apply.

## Customer invoice links

The standalone `/isp-pay#<opaque-token>` page is separate from staff Desk and Vendo. Fragments are never sent in page GETs or referrers. Finance explicitly issues a short-lived link (one to seven days); the native database stores only its indexed hash plus encrypted capability for immutable issuance replay. Ordinary lists/status contain no token. GET serves a static shell; the client POSTs the capability to read its minimal invoice balance/company/due date. No invoice or provider IDs can be selected by the guest. Native CSRF tokens are passed in a request header even when the visitor has an existing staff cookie; CSRF is not disabled.

No-store/no-referrer/noindex headers and a self-script CSP apply. There are no third-party assets, analytics, browser storage, automatic messages or automatic checkout on load. Explicit Pay online uses only the frozen invoice and current server-selected branch route; an existing Ready checkout can be reused only with the exact remaining balance and ownership. Revoked/expired capabilities cannot start or view checkout. Previously issued provider-hosted URLs have their own provider lifecycle; capability revocation does not falsely claim to cancel those sessions, and verified incoming funds remain reconciliable. Without configured public HTTPS payment routing, the private development page is read-only and reports online payment unavailable.
