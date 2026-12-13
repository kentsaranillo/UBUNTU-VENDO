# Billing reminder outbox and custom relay

Billing reminders default to **disabled**. This module is an outbox and a company-owned signed HTTPS relay client. It does not include native SMS, email or Messenger provider integration, buy message credits, contact a customer during installation, or infer consent from CRM contact fields. The company must implement/configure its relay and actual channel providers separately.

The owner reviews one Kingslink company relay and an explicit Manila-time schedule. Branch admins/cashiers maintain separate destination and consent evidence for each customer/channel. Technicians cannot access reminder configuration or destinations. Changes to the company policy or contact revision cancel unsubmitted work. Previous submissions retain the original encrypted relay secret, destination and raw message body for honest reconciliation.

Due reminders run from the configured number of days before the due date through the due date. Overdue reminders start after the configured delay and repeat on the configured day cadence. Background scanning is bounded to 100 eligible invoices per minute and 2 submissions per worker tick, with a configured company-wide per-minute ceiling. GUI reads cached database records; it never launches delivery probes. A unique invoice/kind/channel/day key excludes policy revision so changing policy cannot send a second daily reminder. Cancelled daily keys are retained.

Each submission rechecks the current unpaid balance, schedule, active customer, current consent revision and current relay policy. Partial payments before the first claim change the message to the live unpaid balance. A manual retry preserves the exact original body and requires an unchanged balance; it cannot reuse an old destination after a contact revision changes. The job is committed as submitting, with immutable attempt intent, before the HTTP call. All database/payment/consent locks are released before external POST or GET. A short pre-dispatch recheck minimizes the unavoidable race: a payment, consent revocation or policy change can still occur during HTTP. Finalization preserves actual signed sending evidence and flags `stale_after_dispatch`; it never rewrites a possibly sent message as cancelled. Later retry remains blocked when live balance, consent or policy changed. Crashes, HTTP202, invalid responses or connection ambiguity become uncertain. There is no automatic retry of that submission.

## Relay contract: kingslink-reminders-v1

Configure a public DNS HTTPS origin on 443. Requests use only these fixed paths:

- `POST /vendo/reminders/v1/messages`
- `GET /vendo/reminders/v1/messages/<job UUID>`

The client resolves IPv4 addresses before each connection, rejects private/loopback/link-local/metadata/reserved destinations, and pins the chosen public IP for the verified TLS connection. It retains the DNS hostname for TLS identity checking. IPv6-only relay destinations are unsupported. Redirects are rejected. Requests time out after 5 seconds; response bodies are limited to 16 KiB. The relay secret is32–256 printable non-space characters and is encrypted using the existing subscriber secret store.

POST JSON contains `schema:1`, `idempotency_key`, `channel`, `destination`, `message`, `invoice_reference`, `balance_centavos`, `due_date`, `kind` and Manila civil `day`. The exact UTF-8 raw JSON is frozen on first claim. No credentials are included in the body.

Headers:

```
X-Kingslink-Idempotency-Key: <job UUID>
X-Kingslink-Timestamp: <Unix seconds>
X-Kingslink-Request-SHA256: <SHA256 of frozen raw POST body>
X-Kingslink-Signature: sha256=<hex HMAC-SHA256>
```

The request HMAC input is the exact string:

```
request\n<timestamp>\n<job UUID>\n<request SHA256>\n<raw request body>
```

GET signs an empty raw body while retaining the frozen POST hash header. The relay can therefore return the correctly bound hash in a genuine `not_found` response; the hash header is covered by the request signature. The relay must verify the signature and a bounded clock window before processing. It must **atomically reserve** the idempotency key and body hash before any provider call. Repeated identical keys/bodies return the same persisted outcome; a different body for the same key must be rejected. An in-flight, accepted-but-unresolved or timed-out provider operation must return `pending`, never `not_found`. The relay must persist its provider outcome and idempotency records beyond the system's manual retry window. Rechecking must not itself send a message.

Only a signed HTTP200 JSON response is recognized:

```
{"schema":1,"idempotency_key":"<job UUID>","request_sha256":"<SHA256 of frozen raw POST body>","status":"sent","receipt_id":"<stable provider/relay receipt>"}
```

Allowed statuses are `sent`, `delivered`, `pending` and `not_found`. `sent`/`delivered` require a stable receipt ID. Use the same timestamp/signature header names for responses, with HMAC input:

```
response\n<timestamp>\n<job UUID>\n<raw response body>
```

The client uses constant-time signature comparison and a 5-minute timestamp window. UUID and request body hash must match the frozen submission. Unknown extra response fields are rejected, preventing provider error/PII responses from entering the GUI. A signed `sent` receipt means **relay-confirmed sending**, not that the customer read the message. `delivered` is a relay/provider assertion, not independent proof of customer receipt. HTTP202 never confirms sending.

An operator can read back uncertain work from the frozen relay version. A fresh signed `not_found` response permits a separately reviewed retry using the **same original key and raw body**, provided current balance, schedule, consent and policy still match. A signed `pending` status blocks retry. Disabling the relay prevents future sends but still permits explicit read-only reconciliation of prior uncertainty. Cancelling uncertain work cannot recall a possibly sent message or rewrite its outcome as cancelled.

## Storage, backups and integration

Initialize after the ISP invoice/customer and ERP core tables; route `handle` through the existing ISP API and start its worker with the existing secret store. Include these encrypted columns in backup-key validation: `isp_reminder_versions.secret_cipher`, `isp_reminder_contacts.destination_cipher`, `isp_reminder_contact_history.destination_cipher`, `isp_reminder_requests.secret_cipher`, `isp_reminder_jobs.payload_cipher`. Contact history, relay policy versions and attempt evidence are immutable. No posted billing, payment or customer journal records are changed by reminder delivery.

The common dashboard launcher is `VendoBillingReminders.open({root,api,branch,valid,onDone})`. It has reviewed relay/consent/queue/recovery forms, stable UUID retries for ambiguous HTTP responses, and printable outbox export. The export labels uncertain and queued work explicitly and sends no messages.

Software tests use fictional customers, isolated PostgreSQL schemas and an HTTPS loopback mock with test-only injected transport. No real relay, channel provider or customer was contacted. Actual provider enrollment, authorization, costs, sender configuration and delivery qualification remain external setup work.
