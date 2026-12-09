# ISP invoice checkout and payment review

The customer account at `/customer` can pay the remaining balance of its own
invoice through PayMongo-hosted GCash/Maya checkout. This uses the existing
gateway settings; secret keys stay on the server. The coin/voucher checkout
remains a separate product and accounting stream.

## Configuration

Configure the merchant secret key, webhook signing secret and public HTTPS return
base URL in the existing administrator **Payment gateway** settings. Enable the
gateway only after its provider configuration is ready. Test and live modes are
shown separately in the portal. Without valid settings, online-payment actions
remain unavailable; invoice viewing and support still work.

Register the public HTTPS endpoint `/api/webhooks/paymongo` for
`checkout_session.payment.paid`. Both the documented legacy event envelope and
the newer hosted-checkout envelope are accepted after raw-body signature
verification. A browser return URL is not proof of payment. A public HTTPS
reverse proxy must route callbacks to this server and serve `/customer`.

## Customer flow

1. Sign in to the separate customer account and open Billing.
2. Choose the invoice. The server determines its remaining balance; the browser
   cannot submit a different price, currency or customer ID.
3. The server reserves one local checkout request, then creates the hosted
   session. The customer is redirected to the allowlisted PayMongo HTTPS page.
4. Resume the existing session rather than creating another payable checkout.
5. After payment/return, refresh the request or invoice status. Only the verified
   provider notification can post its payment and trigger entitlement reconciliation.
6. A paid invoice can still show activation pending while its branch is offline.
   The serving gateway must acknowledge the current policy revision.

## Reliability and accounting

An active/creating/uncertain/review checkout fences further checkout creation for
that invoice. Request IDs preserve retries. If the provider response is ambiguous,
the app retains an uncertain request and does not silently submit another charge.
Late create responses cannot replace an already verified provider-session binding.

Verified funds are recorded durably by provider payment ID before allocation.
Session, reference, currency, amount, test/live mode and paid-payment identity
must match. The invoice is locked and its current remaining balance checked in
the allocation transaction. Duplicate events, alternate event IDs and repeated
callbacks cannot post a second payment. Allocated fund evidence is immutable.

If a manual payment changes the balance, or a valid provider payment arrives
before the session is recorded, the funds remain in **Financial review**.
They are not discarded or automatically overallocated. The system does not
automatically refund or transfer these funds. Gross invoice receipts are distinct
from provider settlement/fee accounting; no pass-on fee or automatic email flag
is added by this module.

## Operator review

The Billing workspace shows online checkout requests and provider funds needing
review. Unattributed funds are identified as organization-wide unmatched records,
not silently counted as belonging to the selected branch.

Owners can reconcile an existing provider session. This performs a provider GET,
then revalidates its reference, mode, paid evidence and invoice balance. It never
creates a new charge. Uncertain creation can be reconciled using its actual
`cs_…` session ID from the merchant dashboard. A remaining conflict stays visible
for a deliberate business/provider resolution.

## Sources and verification

The integration follows PayMongo's [hosted checkout guide](https://docs.paymongo.com/docs/payment-channels-hosted-checkout),
[signature verification](https://docs.paymongo.com/docs/developer-tools-webhook-setup-management),
and [event contracts](https://docs.paymongo.com/docs/developer-tools-webhooks-events).
The existing webhook verifier checks timestamped raw-body HMAC signatures.

Native tests use mocked provider responses and isolated PostgreSQL schemas.
They cover duplicate events, changed payloads, foreign invoices, manual-payment
races, early callbacks, response uncertainty, session-binding races and financial
review. A real HTTP test exercises signed callbacks and cookie-authenticated
customer routes. No real provider charges are used for verification.
