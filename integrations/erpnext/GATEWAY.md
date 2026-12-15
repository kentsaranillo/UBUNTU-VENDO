# Isolated ERPNext development gateway

ERPNext and Vendo are separate systems. Run this adapter only in the dedicated
development gateway service, with its own PostgreSQL database, data directory,
login and private configuration. Do not point this preview at the existing Vendo
database, copy live records, enable its bridge, or migrate/adopt existing clients.
The default, without an explicit configuration file, is disabled.

Set `ISP_ERPNEXT_BRIDGE_CONFIG_FILE` to an absolute path to a private regular JSON
file. On Linux, its mode must deny group and other access (for example `0600`).
The secret stays in this server file and Frappe Password storage; it never goes to
browser code, URLs, command arguments or logs.

```json
{
  "enabled": true,
  "keys": [
    {
      "key_id": "development-branch-key",
      "secret": "REPLACE_WITH_A_PRIVATE_RANDOM_SECRET_OF_AT_LEAST_32_CHARACTERS",
      "branch_id": "00000000-0000-0000-0000-000000000000",
      "operations": [
        "catalog.read",
        "subscriber.upsert",
        "subscriber.entitlement",
        "subscriber.status",
        "network.read"
      ]
    }
  ]
}
```

Replace the example branch UUID with a branch from the isolated gateway. Each
key is bound to exactly one branch and an explicit subset of these operations.
Secrets contain 32–256 printable ASCII characters, including spaces. HMAC uses
the exact UTF-8 bytes, without trimming or hex/base64 decoding. Replacing the
file lets operators rotate keys; duplicate key IDs and malformed files fail
closed. Use private authenticated HTTPS outside a loopback-only preview.

The exact route, raw-byte signature and request shapes are in
[CONTRACT.md](CONTRACT.md). Request bodies are limited to 64 KiB. Clock skew must
be at most 60 seconds. Every authenticated attempt consumes a durable nonce,
including requests rejected after authentication. A logical retry reuses the
same `request_id` and operation/payload with a newly signed nonce. It returns the
stored result with `replayed: true`; changing that payload returns HTTP 409
`IDEMPOTENCY_CONFLICT`. Use a new request ID to poll current status.

`subscriber.upsert` creates fresh local customer/service UUIDs under immutable
external UUID mappings. It does not search for or attach an existing native
service. Existing mappings cannot change their customer, gateway, protocol,
username or explicit address. Such a move needs a separate reviewed migration
contract. PPPoE requires a prepared password on first creation; updates may omit
it to preserve the encrypted secret. Service names are limited to 80 characters
to fit native subscriber labels. RouterOS gateway address validation remains in
force; this adapter neither invents router pools nor configures hardware.

Provisioning saves an administratively enabled policy whose external term starts
blocked. Only a later enabled entitlement with a strictly increasing sequence
and finite future UTC `valid_until` can request full access. A new request whose
sequence is at or below the stored sequence returns HTTP 409 `STALE_SEQUENCE`;
retrying the same accepted logical request returns its stored result. Local
disable/suspend holds, archived customers, closed services and revoked gateways
always block eligibility. Upserts preserve those holds. The native policy editor
permits only administrative hold changes for an ERPNext-owned policy.

ERPNext-owned services bypass native recurring invoice/period creation; local
invoice and payment entry for their newly mapped customers is rejected with
`EXTERNAL_BILLING_OWNED`. Native policy DTOs expose `billing_owner: "erpnext"`,
`external_billing: true` and `billing_notice: "Managed by ERPNext"`. Existing
native customers, financial records, subscribers, coin/voucher accounting and
their schedulers keep their existing ownership and behavior.

Status data has this bounded public shape, with no credentials:

```text
external_customer_key, external_service_key, customer_id, service_id,
gateway_id, billing_owner
desired: sequence, enabled, requested_enabled, valid_until, reason,
         source_reason, source_document, mode
activation: state, revision, applied_at, error_code
observed: state, mode, observed_at, fresh, internet_confirmed
```

`desired.reason` reflects local holds; `source_reason` retains the ERP event
reason. Saving an entitlement queues the existing activation command. It does
not mark a service active. Existing worker acknowledgement is still required.
Native observations require a matching account-version witness sampled within
20 seconds; RouterOS observations require a current command's verified job
evidence within 60 seconds. Unavailable or stale observations remain unknown.
`internet_confirmed` is always false: configuration readback is not an end-user
internet or real-payment test. Expired grants fail closed at the subscriber
worker's existing finite deadline, even before the next billing reconciliation.

Request credential fields are encrypted in the subscriber store. The persisted
logical request hash is encrypted as well; request audit rows contain immutable
IDs, operation, sequence, boolean entitlement and a bounded source-document ID,
never the request body, password, customer contact details or HMAC secret. Back
up the isolated database together with its separate subscriber encryption key.

The dedicated regression suite is `test/isp-erpnext-bridge.test.js`. Its native
PostgreSQL cases require `TEST_DATABASE_URL` pointing at a disposable development
database; they create/drop only a unique schema and never contact hardware.
Synthetic ACK/runtime witnesses verify the saved/queued/applied distinction.
They do not qualify live router behavior, commercial payment settlement or a
production migration.
