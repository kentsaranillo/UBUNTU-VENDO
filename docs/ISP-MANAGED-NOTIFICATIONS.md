# Managed billing reminder delivery

Kingslink has one reminder outbox, one consent register and one owner configuration screen. Managed delivery adds Android SMS Gateway and Resend email transports to the existing signed relay workflow. It does not create another login, scheduler or CRM.

## Operator flow

Open **Billing → Policy → Advanced tools → Billing reminders → Delivery**.

1. Keep the delivery policy **Disabled** while preparing accounts.
2. Configure a **Company account**, or a **Branch override** for SMS/email. New accounts are paused and unqualified. Blank credential fields preserve the prior credentials on that exact route; no other branch's credentials are copied.
3. Separately verify the sender domain or Android device, account permissions, supported API version and authenticated status readback. Saving never pairs a device, probes a provider or sends a test message. The qualification checkbox records the owner's external review; it is not automatic certification.
4. Select managed delivery mode and explicitly enable the policy and required qualified accounts only when sending is authorized. A paused/revoked branch override blocks that channel; it never falls back to the company account.
5. Record explicit customer consent and a channel destination. Existing CRM phone/email values are not enrolled automatically. Queue an eligible unpaid invoice, or allow the existing cadence scanner to queue it. Missing/paused channels are skipped with their count and reasons.
6. Use the outbox to distinguish queued intent, provider acceptance, uncertain outcome and delivery report. Recheck reads the original provider; it does not submit another message.

One global cadence remains in Manila time. Account selection is per branch/channel, with an optional company default. Owner-only settings and revocation coexist with existing owner/admin/cashier outbox access and branch scopes. Managed-edge gateways remain read-only.

## What the result means

| Outbox state | Meaning |
| --- | --- |
| Queued | A durable daily invoice/channel intent exists; no external submission has been confirmed. |
| Submitting | The intent and first-dispatch timestamp were persisted before leaving the database transaction. |
| Provider accepted | The provider accepted or queued this message. It does not prove customer receipt. |
| Uncertain | A submission may have happened, or Android reports `Processed` without confirmation. No automatic resend occurs. |
| Delivery reported | The authenticated original provider reported delivery. SMS multipart reports may be partial; Resend delivery means recipient mail-server acceptance. Neither proves the customer read the reminder. |
| Failed | The provider reported a terminal failure/cancellation/suppression. It is not automatically resubmitted. |
| Cancelled | Work that had never been dispatched was stopped. Stopping a queued retry of an earlier uncertain submission preserves **Uncertain**. |
| Relay-confirmed | Existing signed-relay semantics are retained for legacy/relay jobs. |

Provider state/body text is not stored indiscriminately. Readback evidence is reduced to validated state and message ID. Recipient, sender, ID and original content are checked against the frozen message before email delivery is accepted as evidence. SMS readback checks the original ID and single intended recipient.

## Provider contracts and limits

### Android SMS Gateway

The existing `C:/apps/sms-gateway/docker-compose.yml` image was identified as `ghcr.io/android-sms-gateway/server`; credentials/configuration were not imported or printed. A paired Android phone with a working SIM and an accessible **reviewed public HTTPS origin on port443** is required. Place an existing private Docker installation behind a verified TLS reverse proxy. Plain HTTP/private-address credential delivery is not enabled by this integration.

The adapter uses Basic authentication and fixed `/3rdparty/v1/messages` paths. The outbox UUID is supplied as the message `id`; it selects the explicitly configured `deviceId`, uses one E.164 recipient, delivery reports, normal priority and a one-hour TTL. Status is read using that original ID. `Processed` remains indeterminate. An ambiguous SMS POST is never blindly retried, including after a404 readback; a message could have been sent or deleted previously.

Official references: [sending and request fields](https://docs.sms-gate.app/features/sending-messages/), [status tracking and indeterminate Processed messages](https://docs.sms-gate.app/features/status-tracking/), [authentication](https://docs.sms-gate.app/integration/authentication/), [private server and HTTPS reverse proxy](https://docs.sms-gate.app/getting-started/private-server/).

### Resend email

The adapter uses Bearer authentication at the fixed `https://api.resend.com` host, POST `/emails`, and GET `/emails/{originalEmailId}`. The sender must be a verified address. The key must permit sending and reading the original email; sending-only credentials cannot establish readback qualification.

Each POST uses the existing intent UUID as `Idempotency-Key` and the same frozen body/version. Resend documents24-hour key retention. The application permits an explicit retry of a no-ID uncertain email only within **23hours of the first durable dispatch**, with unchanged live consent, unpaid balance, policy and current route. The worker checks that window again at claim and immediately before dispatch. Waiting in the queue cannot renew it. No new key is generated to bypass expiry. An unknown outcome outside that window remains unresolved for manual review.

Official references: [send email API](https://resend.com/docs/api-reference/emails/send-email), [idempotency retention](https://resend.com/docs/dashboard/emails/idempotency-keys), [retrieve original email](https://resend.com/docs/api-reference/emails/retrieve-email), [official OpenAPI event states](https://github.com/resend/resend-openapi/blob/main/resend.yaml).

### Messenger

Messenger remains on the existing signed external relay, disabled by default in managed mode. No universal direct connector is claimed. Standard messaging depends on a user-initiated conversation window; other mechanisms require applicable account permissions or approved templates. The company relay must enforce those rules before accepting a message.

Official reference: [Meta Messenger messaging policies and windows](https://developers.facebook.com/docs/messenger-platform/send-messages/).

## Versioning, revocation and privacy

Every managed job freezes delivery mode, provider version and route ID when queued. Rotation creates immutable account versions. Original accepted/uncertain jobs can read their original qualified version after rotation; no status request is sent to a replacement merchant/account. Pausing or changing the current route stops queued work and future dispatch on the old route. No fallback occurs from an explicit branch override.

**Revoke route credentials** stops all saved versions on that exact company-or-branch/channel route sharing the selected credentials. The review shows the exact affected version IDs/count, independently of the latest20-history display. A current-route revision fence rejects a review made stale by another save. Same credentials cannot later reactivate a version on that route. Other routes and the external provider account are unchanged. In-flight requests cannot be recalled; their outcomes remain evidence for review.

Ciphertext is stored using the existing server secret store:

- `isp_notification_versions.credentials_cipher`
- `isp_notification_requests.secrets_cipher`
- Existing reminder payload/contact/request ciphertext columns remain in use.

Safe DTOs return credential-presence flags, never passwords/API keys or ciphertext. Omitted secrets preserve the same route's prior values. Stable request UUIDs are actor-fenced and reject altered public or secret details. UI review hides credentials; auth/branch/navigation changes abort and clear the dialog and print output.

## Transaction and worker behavior

Account versions, revocations and credential-history rows are immutable. Managed job identity, branch, contact revision, routing and dispatched body/first timestamp cannot be rewritten. A database intent is committed before each external call. No invoice/customer locks are held during HTTPS; a concurrent payment or consent change is recorded as stale-after-dispatch rather than concealed.

The existing single-worker advisory lock, daily invoice/kind/channel key, rate cap and two-message delivery batch are reused. Readbacks are bounded to two due observations per tick, normally one minute apart, with automatic observation limited to the first24hours. Explicit later rechecks remain available when the original provider permits them. Network failure remains unverified; transient database failures are retryable and do not permanently quarantine a provider. Revoked/unavailable original versions stop automatic readback with an explicit review reason.

Transport requires verified TLS1.2+, pinned public IPv4 DNS, a five-second total DNS/request deadline, fixed paths, bounded request/response sizes and no redirects. Test injections are the only mechanism used to direct these calls to local HTTPS mocks.

## Compatibility and integration

Omitted/default `mode` means the original signed relay workflow. Existing raw request fingerprints, cached results, job states, signatures, signed not-found checks and relay endpoints remain compatible. Old jobs are not converted to native providers. In managed mode SMS/email use their frozen native routes; Messenger uses the relay only when separately enabled/configured.

`isp-billing-reminders.initialize()` initializes the new delivery schema inside the existing migration transaction. No new worker/service/login is required. Existing dialog and launcher are extended; no new script include is needed.

New routes, using the existing admin ISP branch/auth context:

- POST `billing-reminders-provider`: owner-only immutable account version save.
- POST `billing-reminders-provider-revoke`: owner-only reviewed same-route credential-group revocation, requiring selected version and current route revisions.
- GET `billing-reminders-provider-export`: owner-only printable latest20 account history with exact related saved-version IDs.
- Existing GET `billing-reminders` includes safe route health/history and retry/readback capabilities.

## Verification

All data and addresses below are fictional. Production remains off and no real number, email address, Page account or provider key was contacted.

- `test/isp-notification-delivery.test.js`: official wire shapes, original body/ID binding, DNS timeout, actual local HTTPS mocks, TLS/auth/path/redirect/size guards; native PostgreSQL permissions, encryption, omission preservation, stale settings, branch fallback fences, acceptance/readback, original-key retry, rotation/revocation, credential-group review, concurrent workers, crash recovery and payment/consent races.
- Six native stop paths prove that stopping an already-dispatched queued retry preserves uncertainty: operator, contact, route, global policy, deadline and revocation.
- Existing `test/isp-billing-reminders.test.js`: signed legacy relay regression.
- `test/isp-notification-delivery.browser.cjs`: actual component at320/390/768/1600px with mocked APIs, reviewed paused setup, stable ambiguous-save retry, secret omission, role403/stale branch clearing, exact group review, print cleanup and no horizontal overflow.
- Existing `test/isp-billing-reminders.browser.cjs`: legacy UI regression at390/1600px.
- `test/isp-notification-delivery-live.browser.cjs`: guarded loopback disposable app/HTTP/PostgreSQL owner GUI at390/1600px. It saves paused company email and branch Android accounts with fictional credentials, keeps the policy disabled, checks secret omission/readback, rejects a stale GUI edit and reviews exact group IDs. It never queues or sends a reminder.

Live rehearsal reads the existing marked `connection.json` through stdin, accepts only disposable loopback ports13089/3089 and verifies the fictional owner identity. Screenshots and temporary artifacts belong on `D:/CodexQA/isp-erp-research/notifications`. External account/device/domain qualifications remain pending until separately performed and authorized.
