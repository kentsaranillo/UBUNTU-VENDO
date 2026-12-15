# Kingslink ERPNext integration contract v1

User decision, 15 December 2026: ERPNext becomes the main ISP ERP, with Nexus Theme and ISP features integrated into the same authenticated Desk. VendoOS is a separate system. Both may share one development server, but never databases, data directories or application logins. The development ISP gateway adapter reuses existing telecom code in a distinct runtime and database; it does not require or configure the existing Vendo installation. Existing records and live billing are preserved. The earlier Node UI refinement is held in another worktree and is not part of this release.

## Ownership

- ERPNext: customer CRM, plans/items, submitted sales invoices, confirmed payment entries, purchasing, inventory, accounting, assets. HRMS supplies staff/payroll.
- Custom `kingslink_isp` Frappe app: simple ISP workspaces, branches/gateways, subscriber agreements, plan rates, installation evidence, prepaid/postpaid lifecycle, payment/activation outbox and network/device views.
- VendoOS: local PPPoE/IPoE enforcement, existing RADIUS/MikroTik jobs, local coin accounting, OLT/TR-069 adapters and observed gateway results. A desired grant and a gateway-confirmed result remain separate.
- One Kingslink company, PHP, Asia/Manila; branch isolation remains enforced. ERPNext's supported database is separate from VendoOS PostgreSQL; no cross-database writes or shared database credentials.
- Main application authentication is ERPNext. Its server enforces roles/branch scope before calling the authenticated gateway bridge. No browser receives the bridge key. Existing local gateway login remains available for recovery.

## Gateway bridge

Opt-in only; default disabled. No change to legacy clients or schedulers unless an individual service has explicit ERPNext ownership. No generic admin-API proxy.

`POST /api/erpnext-bridge/v1/request`, JSON body:

```
{"request_id":"UUID","operation":"catalog.read","payload":{"branch_id":"UUID"}}
```

Headers: `x-isp-key-id`, `x-isp-timestamp` (decimal UTC epoch seconds), `x-isp-nonce` (32 hex characters), `x-isp-signature` (64 lowercase hex).

Signing material, UTF-8 with literal newlines and no final newline:

```
v1
POST
/api/erpnext-bridge/v1/request
<sha256 of exact raw request-body bytes>
<timestamp>
<nonce>
```

Signature is HMAC-SHA256 using a private configured secret. Reject clock skew over60seconds, reused nonce, unknown key, unknown operation, unauthorized branch, extra fields and oversized bodies. Compare signatures with constant-time bytes. Retrying a logical operation uses the same request_id/payload but a new nonce/timestamp/signature; the stored payload hash must match. Nonce rejection and financial idempotency are separate checks.

Operations:

- `catalog.read`: safe branch/gateway/plan summaries, no credentials.
- `subscriber.upsert`: `{branch_id,external_customer_key,external_service_key,customer:{name,reference,phone,address},service:{name,access_kind,username,password,mac_address,ip_address,download_kbps,upload_kbps,gateway_id}}`. Idempotently establishes an explicitly ERPNext-owned service. `external_*_key` are immutable UUID fields on Frappe records. Provisioning alone never grants general internet. Credential creation/readback is restricted to this authenticated server path and encrypted by Frappe/VendoOS stores; never log credentials.
- `subscriber.entitlement`: `{branch_id,external_service_key,sequence,enabled,valid_until,reason,source_document}`. Sequence is a positive increasing integer. Enabled grants require a finite future UTC deadline. Old/replayed revisions cannot restore access. ERPNext computes this only from submitted installation/billing/payment facts; administrator holds always win at the gateway. Disabled events revoke eligibility. `source_document` is a bounded audit identifier, not payment proof supplied by a browser.
- `subscriber.status`: `{branch_id,external_service_key}`; safe saved/queued/applied/failed state and observed freshness/mode, never secrets or false internet confirmation.
- `network.read`: `{branch_id,kind}` with allowlisted `kind`: `health`, `gateways`, `olt`, `tr069`, `fiber`, `inventory`, `support`, `work`. Branch-scoped sanitized observations only. Further configuration operations require explicit validation/contract extension; they are not arbitrary URLs.

Response: `{ok:true,request_id,state,data}`; failures use bounded JSON `{error,code}` and an appropriate4xx/5xx. Do not include source stack traces or secrets.

## Billing safety

ERPNext-owned services bypass native recurring invoice creation. Local coin/voucher accounting and legacy subscribers remain unchanged. Native manual holds and closed/removed services cannot be overridden by an ERP event. Native billing screens must identify external ownership rather than silently create another invoice stream.

Prepaid: installation complete → one submitted invoice per period → verified full settlement → bounded access grant. Postpaid: installation complete → service through the configured due/grace deadline → submitted monthly invoice → overdue revocation → verified settlement → new eligibility. Partial payments, checkout redirects and unsigned browser claims do not grant access. Cancelled receipts/invoices must reconcile eligibility. Events are queued after transaction commit and delivered with retry/idempotency.

UI edits and draft records save directly. Confirmations remain for submitted financial/network/destructive effects. Views distinguish saved settings, pending delivery and gateway-confirmed access. Unknown devices/models and unavailable hardware evidence stay explicit.

## Development boundaries

Use a named isolated Docker project and private loopback preview first. Do not stop/prune other containers, share production volumes or alter live gateway networking. ERPNext/Nexus/HRMS revisions and images must be pinned after compatibility verification. Do not install Docker with default firewall mutation on the live Vendo gateway without a validated deployment method. No real money, actual ONU provisioning or automatic migration of live financial records is part of a synthetic test.
