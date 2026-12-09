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
