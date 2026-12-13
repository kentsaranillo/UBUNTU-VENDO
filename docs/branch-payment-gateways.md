# Branch payment gateways

Kingslink is one company. A branch merchant setting chooses the provider account that collects a customer's invoice payment. It does not create a tenant, send a payout, or select an ERP cash account.

## Operator flow

Open **Billing → Payment gateway → Payment gateway settings** in the ISP dashboard. The dashboard branch selector determines the branch override; **Company default** is shared by branches without an active override.

1. Save a **disabled** draft with the provider, test mode, HTTPS callback origin and customer return origin. Blank secret fields preserve stored credentials when the provider is unchanged. The company default can import the existing global PayMongo secrets.
2. Copy the **next version callback URL**, register that exact URL with the provider, and complete the provider-specific verification setup.
3. Check “I registered the next version callback,” select Enabled, review and save. The enabled version becomes the route for new checkouts.
4. Complete a sandbox payment. **Check configuration** performs local validation and shows verified settlement evidence; it does not probe credentials or send a real payment.
5. When ready, use the correct live credentials/mode and register its next callback before enabling.

A first disabled draft does not interrupt the existing company PayMongo route or inherited company default. After an override has been activated, disabling or revoking that route stops new checkouts for that scope; errors never cause fallback to another merchant.

Every order freezes its branch, invoice, amount, mode, provider, merchant ID and merchant revision. The database prevents changing those snapshots or replacing a recorded provider session.

### Rotation and compromise

Every save creates an immutable version; it does not edit old credentials. Existing orders resolve their original version. Keep old provider callbacks registered while they have open orders. If a provider dashboard only permits one callback, settle/drain open orders before changing it, or reconcile those old orders using their frozen merchant credentials. Do not point a new callback at an old version.

**Revoke** is separate from rotation. Revocation is irreversible and audited with a reason. Unsettled orders move to financial review; already posted invoices/receipts and provider evidence remain intact. A replacement version must change the revoked verification credential before activation. Confirm actual provider settlements manually for revoked orders; do not create another charge to hide an uncertain result.

Secrets are encrypted using the existing AES-256-GCM subscriber secret store. Backups must retain the database and its matching subscriber-encryption.key. API responses contain set flags and public settings only.

## Providers and official contracts

| Provider | Checkout | Callback verification | Final money evidence |
|---|---|---|---|
| PayMongo | Hosted Checkout v2; GCash and Maya wallets | Paymongo-Signature HMAC over timestamp + period + exact raw body, correct test/live signature and five-minute freshness | Exact signed session, one paid payment, stored session/reference/PHP/amount/mode |
| Xendit | Payment Sessions with PAY, PAYMENT_LINK and automatic capture | Constant-time x-callback-token comparison | Authenticated GET of the **stored** session and its payment; exact business/reference, completed session, SUCCEEDED payment and one complete capture |
| Maya Checkout | Public-key Checkout creation | Official source IP from the trusted TCP socket only; X-Forwarded-For is ignored | Secret-key GET Payment of the **stored** checkout/payment ID, PAYMENT_SUCCESS, exact reference/PHP/amount under its frozen test/live merchant key |
| Company bank adapter | A generated bank reference and configured customer instructions; no transfer is initiated | First-party raw-body HMAC, freshness, event UUID | Authenticated settlement contract below, exact stored branch/order/merchant/session/reference/PHP/mode/amount |

Maya has no invented HMAC header here. It cannot be enabled until the operator confirms direct trusted source-IP delivery. A generic reverse proxy whose socket is the proxy will fail closed; do not “fix” that by trusting arbitrary forwarded headers. Sandbox and live Maya source IPs are the published allowlists in the official webhook guide. The application never accepts an API URL from callback JSON. Provider API hosts, environments, endpoints and redirect hosts are fixed in adapters.

GCash is accepted through a supported provider wallet channel. There is no undocumented direct GCash API integration.

Official documentation researched for this implementation:

- [PayMongo webhook setup and signatures](https://docs.paymongo.com/docs/developer-tools-webhook-setup-management)
- [PayMongo hosted checkout](https://docs.paymongo.com/docs/payment-channels-hosted-checkout)
- [Xendit create session](https://docs.xendit.co/apidocs/create-session), [session retrieval](https://docs.xendit.co/apidocs/get-session), [payment retrieval](https://docs.xendit.co/apidocs/get-payment)
- [Xendit session webhook contract](https://docs.xendit.co/apidocs/webhook-notification-sent-defined-webhook-url-updates-payment-session), [webhook handling](https://docs.xendit.co/v1/docs/handling-webhooks)
- [Maya create checkout](https://developers.maya.ph/reference/createv1checkout), [payment readback](https://developers.maya.ph/reference/getpaymentviapaymentid-1), [webhook source IPs](https://developers.maya.ph/reference/configuring-your-webhook-for-maya-checkout), [production host migration](https://developers.maya.ph/changelog/new-production-url-and-migration-guide-for-online-payments)

## Company bank adapter contract

This is an authenticated integration for a company-controlled bank settlement bridge, not a claim that any bank exposes this API. Configure the bridge only after bank onboarding and access to actual confirmed settlements.

POST exact UTF-8 JSON to the versioned callback. Required headers:

- Content-Type: application/json
- X-Kingslink-Timestamp: Unix seconds, within five minutes
- X-Kingslink-Signature: lowercase hex HMAC-SHA256(secret, timestamp + "." + raw_body)

Example body with fictional identifiers:

```json
{
  "event_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "order_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "session_id": "bank_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "payment_id": "bank_transaction_123",
  "merchant": "kingslink_branch_1",
  "branch_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "mode": "test",
  "status": "settled",
  "reference": "ISP-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "amount_centavos": 10000,
  "currency": "PHP"
}
```

Use a stable event UUID and immutable bank payment ID for retries. Generate a fresh timestamp/signature for delayed redelivery, retaining identical settlement facts. The branch in the signed JSON must equal the stored order branch; it never chooses credentials. Pending/rejected transfers must never be reported as settled. Amounts are positive integer PHP centavos, not decimal pesos.

## API and integrity

Administrative endpoints under /api/admin/isp/ use the existing shared login, branch access checks and central owner/admin requirement:

- GET branch-payment-settings
- GET branch-payment-settings-health
- POST branch-payment-settings-save: request_id UUID, scope branch/company, expected_revision, provider, mode test/live, enabled, merchant_reference, callback_base_url, return_base_url, callback_registered, provider-specific confirmations, optional bank_instructions and credentials object.
- POST branch-payment-settings-revoke: request_id UUID, id, revision, reason.

Credential keys: secret_key, public_key, webhook_secret. Omitted or blank fields preserve the prior same-provider value. Provider changes do not reuse another provider's credentials. Stable request IDs and stale-revision checks protect retries and concurrent edits.

Public POST /api/webhooks/isp-payments/{merchant_id}/{revision} loads exactly that stored version, authenticates before lookup/readback, then requires an already recorded matching order. Unknown IDs never trigger a provider request or fallback. Repeated events and repeated provider payment IDs serialize and allocate at most one receipt. Mismatched money remains under financial review instead of changing an invoice. Payment receipt and invoice update commit atomically, followed by the existing billing activation/reconnection reconciliation.

The fixed /api/webhooks/paymongo remains the legacy company and Vendo callback. Its ISP allocation path accepts only null-snapshot legacy orders. An unconfigured branch can continue creating legacy company PayMongo orders until a versioned company default or branch override is activated. Existing Vendo wallet voucher checkout is unchanged.

## Verification

- node --test test/isp-branch-payments.test.js test/isp-checkout.test.js
- Set TEST_DATABASE_URL to an isolated native PostgreSQL database to run encrypted versions, rotation/revocation, concurrent receipt deduplication, cross-branch protection, signed bank settlement and Maya/Xendit fixed-host readback cases.
- test/isp-branch-payments.browser.cjs checks 320/390/768/1600 layouts, review, stable retry, omission, rotation, revoke, local health, navigation invalidation and 403 clearing. It uses fictional browser fixtures, not live API keys.

Live merchant acceptance requires provider onboarding, correctly registered callbacks and a real provider sandbox rehearsal. The automated test fixtures never initiate real payments.
