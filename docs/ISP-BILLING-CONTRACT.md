# Billing policy edit contract

Billing configuration has its own optimistic revision, separate from gateway activation revisions.

| Field | Meaning | Changed by |
|---|---|---|
| `config_revision` | Version of saved operator configuration; starts at 1 | Successful policy save only |
| `revision` | Version of the desired gateway command | Billing reconciliation when desired access changes |
| `expected_config_revision` | Configuration version the editor originally loaded | Sent by the editor; not stored as policy data |

`GET /api/admin/isp/billing-status?branch=<UUID>` includes `config_revision` on each public policy. Customer service policy read models must expose the same field for editors. Password ciphertext and desired fingerprints remain private.

`POST /api/admin/isp/service-policy?branch=<UUID>` retains its existing policy fields and permissions:

- Creating a policy permits `expected_config_revision` omitted or integer `0`. The returned policy has `config_revision:1`.
- Updating an existing policy requires integer `expected_config_revision` equal to its current `config_revision`.
- Missing, stale or invalid update revisions return HTTP 409 with a reload instruction. No policy, credential, audit, invoice or command changes are committed by the rejected save.
- A successful update increments `config_revision`, keeps activation `revision` unchanged until reconciliation, and clears reconciliation status as before. The existing HTTP handler then attempts reconciliation.

The check runs inside `savePolicy` under the same service/policy locks as its write. HTTP callers and internal callers use the same rule. Two editors saving the same loaded configuration cannot overwrite one another: one succeeds; the other must reload and review current values. Do not fetch the latest revision and automatically retry an old form.

Background reconciliation, payments and command acknowledgments do not increment `config_revision`. Worker activity therefore does not invalidate an otherwise current configuration form. A configuration save may still require a new gateway command, which is reported separately through its activation revision and result.

Existing policies migrate to `config_revision:1`. Existing prepaid billing, integer-centavo accounting, term purchase, grace, suspension, permissions and gateway acknowledgment rules are unchanged.

Verification: `node --test test/isp-billing.test.js`. With `TEST_DATABASE_URL`, the private-schema native suite additionally verifies creation rules, missing/stale revisions, concurrent editor conflicts, rollback/audit consistency and independent worker revisions. Tests do not create production records or provider charges.

## Guided enrollment from saved service terms

`POST /api/admin/isp/billing-enroll?branch=<UUID>` is an explicit owner/admin operation on the central controller. The existing expert `service-policy` operation remains available separately.

Request:

```json
{
  "request_id": "client-generated UUID retained for retries",
  "service_id": "saved service UUID",
  "expected_plan_revision": 1,
  "expected_monthly_centavos": 150000,
  "billing_start": "YYYY-MM-DD",
  "username": "PPPoE subscriber username",
  "password": "PPPoE subscriber password",
  "ip_address": "optional IPv4 address"
}
```

For an IPoE saved plan, send `mac` instead of PPPoE username/password. Do not send speed, protocol, enabled, grace, roaming or offline settings: the server derives protocol and speeds from the immutable service plan snapshot and applies enabled billing, zero grace, roaming disabled and a 300-second offline allowance. The service's monthly fee must still equal that snapshot's fee. The expected revision refers to the **saved service snapshot**, not the latest catalog plan revision. Later catalog edits or archiving do not rewrite a sold agreement.

The first billing date must be today in Asia/Manila or a future date. Backdating is rejected for new enrollment. Today creates its first unpaid monthly invoice; a future start creates no invoice yet. Both remain unpaid with access disabled. This operation neither records a payment nor asserts installation, ONU provisioning or gateway application.

Response: `{policy,reconciliation,invoice,replayed}`. `policy` is the existing public policy DTO; `invoice` is its first public recurring invoice row or `null`. The first successful response has `replayed:false`. Same-payload retries by the same administrator return current public policy/command/invoice information with `replayed:true`, without another policy, invoice or financial entry. A successful first policy starts with `config_revision:1`.

A service without a saved plan snapshot requires expert configuration. Closed services, changed saved-fee quotes, invalid credentials, and services with an existing policy cannot be enrolled through a new guided request. An existing manual policy is never replaced. Branch access and central ownership apply to direct internal calls as well as HTTP requests.

Reusing a request UUID for changed details or another actor returns HTTP 409. Reopen setup, reload the service, and deliberately start another request when the input changes. Retry of the original successful request remains possible after its start date has passed. Request identity and the service are locked; policy creation, reconciliation, first invoice, financial journal, command and enrollment receipt commit together or all roll back.

`isp_billing_enrollments` stores branch, actor, service ownership and a normalized metadata fingerprint. Passwords are excluded from that fingerprint. Its `credential_cipher` contains an encrypted SHA-256 credential verifier, not the original password or a readable password hash. The verifier is compared privately for exact retry matching, including after a later explicit subscriber password rotation. Database-only access cannot use it for offline guessing without the subscriber encryption key. Passwords and ciphertext never appear in public results or audit entries. The existing subscriber encryption key remains required for backup recovery.

Implementation: `tools/isp-billing-enrollment.js` exports `initialize(db)`, `enroll(db,store,branch,input,user)` and input normalization. Billing initialization and routing include the module automatically. Focused checks: `node --test test/isp-billing-enrollment.test.js` with `TEST_DATABASE_URL` for the isolated PostgreSQL suite. QA covers retries/concurrency, frozen terms, privacy, rollback after invoice generation, permissions, edge restrictions and future IPoE enrollment; it performs no merchant or device calls.
