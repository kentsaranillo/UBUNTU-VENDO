# External billing integration

VendoOS remains a gateway and coin/Wi-Fi system. A separate billing application can read reports, issue vouchers, and manage the existing native PPPoE/IPoE accounts through this API. Customer CRM, invoices, payment verification, reminders and billing policy stay in the external application.

## Connect

1. Open **System → API** as Owner or Admin.
2. Create a named key, choose its expiry and permissions, and optionally restrict its source IPv4 addresses/CIDRs. The initial selection is read-only; select **Issue vouchers** and/or **Create, edit, activate and suspend PPPoE/IPoE accounts** for write access.
3. Copy the key once into the external application's server-side secret store. Test `GET /whoami` before enabling writes. Revoke old keys from the same table when rotating credentials.
4. Download the OpenAPI 3.1 specification with **API docs**. An authenticated client can also request `/api/integration/v1/openapi.json`.

Base URL on this server: `http://172.16.20.11:3080/api/integration/v1`.

Use a private LAN/VPN or HTTPS transport. Tokens must not appear in URLs, browser code, screenshots or logs. The allowlist matches the actual TCP peer; forwarded IP headers are ignored. A reverse proxy or tunnel appears as its own source address, so an allowlist of loopback addresses is not an end-user access rule.

Every request needs `Authorization: Bearer <key>`. Every write also needs a unique `Idempotency-Key` (1–96 letters, digits, dots, dashes, colons or underscores). Use a stable identifier for the external operation, for example `payment-927-activate`.

## Endpoints

| Method | Path | Required scope | Purpose |
| --- | --- | --- | --- |
| GET | `/whoami` | Any valid key | Verify key name, granted permissions and expiry |
| GET | `/status` | `status:read` | Gateway/API version and health |
| GET | `/stations` | `stations:read` | Station name, zone, heartbeat and online status |
| GET | `/rates` | `rates:read` | Price in centavos, duration in seconds and speed |
| GET | `/sales` | `sales:read` | Coin/voucher/manual sales for reporting |
| GET | `/vouchers` | `vouchers:read` | Voucher status and code hints; no redeemable codes |
| POST | `/vouchers` | `vouchers:write` | Issue a batch from an enabled rate |
| GET | `/subscribers` | `subscribers:read` | Native PPPoE/IPoE accounts, online state and runtime freshness |
| POST | `/subscribers` | `subscribers:write` | Create an account with validated credentials and pool allocation |
| PATCH | `/subscribers/{id}` | `subscribers:write` | Edit account label, credentials, speeds, expiry or enabled state |
| POST | `/subscribers/{id}/suspend` | `subscribers:write` | Disable access and queue active-session disconnection |
| POST | `/subscribers/{id}/activate` | `subscribers:write` | Enable access after external payment confirmation |

List endpoints accept `limit` (1–200, default 100) and `after_id` (default 0). Responses contain `data` and `next_after_id`; keep requesting pages until the cursor is null. Amounts are integer PHP **centavos**, durations are integer **seconds**, and subscriber speeds are integer **kbps**. API responses and audit entries never contain subscriber passwords, encrypted password values or integration token hashes.

## Examples

The shell variable `VENDO_API_KEY` below comes from the external application's secret store.

```sh
curl -H "Authorization: Bearer $VENDO_API_KEY" \
  http://172.16.20.11:3080/api/integration/v1/whoami
```

Issue two vouchers for an externally paid order:

```sh
curl -X POST -H "Authorization: Bearer $VENDO_API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: order-927-vouchers' \
  --data '{"rate_id":1,"count":2,"valid_days":30,"external_reference":"ORDER-927"}' \
  http://172.16.20.11:3080/api/integration/v1/vouchers
```

The `201` response contains a `batch_code` and `vouchers: [{id, code}]`. Save these codes in the external order. Repeating the same request and idempotency key returns the same batch, not another batch. Voucher creation itself does not create a Vendo sale, invoice or payment; native redemption retains its usual accounting behavior. `count` defaults to 1, maximum 100. Omitting `valid_days` creates vouchers without a redemption deadline. An optional `zone_id` must match a zone-specific rate.

Create a PPPoE account (the external billing application supplies its password):

```json
{
  "kind": "pppoe",
  "username": "customer-927",
  "password": "<customer-specific-password>",
  "label": "Customer 927",
  "download_kbps": 50000,
  "upload_kbps": 25000,
  "enabled": true,
  "expires_at": "2027-01-16T00:00:00.000Z",
  "external_reference": "CUSTOMER-927"
}
```

For IPoE, use `kind: "ipoe"` and a valid unicast `mac`; username/password are derived by the local engine. Omit `ip_address` for allocation from the configured subscriber pool. Protocol cannot change on an existing account. Existing usernames, assigned IPs and historical roaming reservations cannot be taken over. This API does not configure VLANs, network pools, RADIUS or the subscriber engine; configure the native servers in Network first.

Suspend an unpaid account with `POST /subscribers/27/suspend`, an operation-specific idempotency key, and `{ "external_reference": "OVERDUE-927" }`. After verifying payment in the external application, call `POST /subscribers/27/activate` with a new idempotency key and, when needed, a future `expires_at`. An expired account requires a future deadline or an explicit JSON null for permanent access; it is not silently made permanent. Suspension preserves the existing expiry. IPoE API reactivation clears any preceding disconnect cooldown when the worker applies the command. Explicit manual disconnects retain their 30-second hold. Disabled, expired and blocked accounts remain denied.

An administrator's Delete action removes the subscriber from active management and from this API. If retained records reference the account, its identity and usage stay archived with internet access blocked. The account cannot be reactivated or edited through this API. Accounts without retained references are deleted completely.

Creation returns `201`. Edits, activation and suspension return `202` with `apply_state: "pending"`. Committed account changes wake the subscriber worker through PostgreSQL notifications; PPP interface events wake it again as the customer connects. Periodic reconciliation remains the fallback, and connection-flood protection stays enabled. The worker applies changes and disconnect commands asynchronously. Poll `/subscribers`; its `runtime` distinguishes fresh/stale observations, and `online: null` means the runtime is stale. An enabled account is not proof of a successful physical PPPoE session or customer internet access.

## Retries, errors and ownership

- Keep the same idempotency key, HTTP method, path and JSON values when retrying. JSON property order may differ. A replay includes `Idempotency-Replayed: true`. A key used for another operation or different values returns `409`.
- Successful results and their idempotency records commit in the same PostgreSQL transaction. Do not delete those records to reset counters; they prevent duplicate effects across retries and restarts. Revoked or expired API keys cannot replay them.
- `400`: invalid input; `401`: invalid/expired/revoked credentials; `403`: missing permission or denied source; `404`: missing route/rate/account; `409`: conflict or busy/pending network change; `429`: rate limit; `503`: temporary database/service pressure. Honor `Retry-After` where present. A failed operation can be retried after its cause is corrected.
- Limits are 120 requests/minute/key, 600/minute/direct peer, 50 active keys and 100 vouchers/batch. Maximum page size is 200. Keys expire within 366 days (default 90 days).
- Subscriber writes use the same network-change lock as manual account edits and workers. Active network changes block conflicting API edits. API credentials cannot issue coin pulses, reset sales, operate firmware or modify WAN/VLAN/system settings.
- Gateway backups include key hashes, grants and idempotency records. Protect backups as financial/access-control data. The billing system owns payment verification and should call activation only after its trusted payment confirmation.

No external billing server or payment provider is configured automatically. Existing retired `/isp`, `/erp` and ISP billing route families continue returning `410`.
