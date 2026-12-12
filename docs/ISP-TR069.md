# TR-069 through GenieACS

The ISP application remains the PostgreSQL source of record for branch ownership, service links and operator jobs. GenieACS handles CWMP sessions and device tasks. This integration uses its NBI API; it is not a second CWMP implementation.

The implementation targets the documented stable GenieACS 1.2.16 API. The official documentation describes next-inform task queuing, task identifiers and parameter read-back. This implementation intentionally omits `connection_request`, so an operator task does not ask ACS to fetch a CPE-supplied connection-request URL. It does not expose general NBI access. [API reference](https://docs.genieacs.com/en/stable/api-reference.html), [versioned NBI source](https://github.com/genieacs/genieacs/blob/v1.2.16/lib/nbi.ts).

## Dynamic system settings

Open **ISP → Network → TR-069 → Edit network**. Owners/admins with network access can edit the management trunk, free VLAN (1–4094), private IPv4 subnet, gateway, DHCP pool, DHCP lease in minutes and HTTPS port. VLAN 4091, 10.69.0.0/24 and port 7548 remain defaults, not fixed deployment values. The separate **ACS connection** form edits the NBI URL, optional credentials and polling interval. CPE authentication remains enforced by the installed engine.

Choose **Review changes**, inspect saved versus proposed values, then **Apply settings**. The dashboard shows Applying, Ready to confirm, Applied, delayed observations or worker errors. **Keep settings** becomes available only after the network workers and the ACS worker acknowledge the same change. **Roll back**, or leaving a change unconfirmed, restores the previous network and endpoint. Customer VLANs, subscriber pools and WAN sources remain subject to reciprocal overlap checks.

For an already installed local HTTPS ingress, enable **Keep local ACS endpoint in sync** with the current matching network first. Once adopted, address/port edits reissue the leaf certificate with the existing CA and server key, update the private listener and verify TLS/upstream health. The worker refreshes readiness independently of the GUI. It shares the installer/backup lock and defers during maintenance. An interrupted managed migration uses its protected backup on the next run. Unknown/manual migration journals require operator recovery.

Disruptive changes to an enabled managed network are refused if cached or actual GenieACS devices are registered. Historical restores use the same device check. No CPE URL or credential is rewritten implicitly. Renewal at the same endpoint preserves CA trust and does not require zero devices. Network rollback has a trusted recovery path even if a device arrives during an unconfirmed change.

The oneshot service is **vendo-acs-reconcile.service**, triggered by the existing VLAN worker. It reads the saved PostgreSQL settings and writes public, credential-free status in /run/debian-vendoos. It never exposes NBI, MongoDB or private certificate keys. Fresh installations must install/configure the optional local ACS engine and ingress before adopting automation; the GUI does not silently install those dependencies.

## Configure the protocol engine

Install and operate GenieACS separately, with its own supported MongoDB storage and service supervision. Its NBI port must be loopback-only or protected behind an authenticated HTTPS proxy. The integration's username/password authenticate that protected NBI endpoint; they do not configure CPE authentication.

Configure CPE-to-ACS authentication before accepting production devices. GenieACS documentation states that its default accepts incoming CPE connections and describes the `cwmp.auth` expression for authentication. Discovery in this application is not proof that a CPE is authorized. Administrators must validate identity before linking a discovered device. [CPE authentication](https://docs.genieacs.com/en/stable/cpe-authentication.html).

The default integration is disabled at `http://127.0.0.1:7557`. HTTP is accepted only for loopback; remote endpoints require normal certificate-verified HTTPS. URL credentials, paths, query strings, fragments, metadata addresses and link-local destinations are rejected. DNS results are checked before connecting. Redirects are not followed. Each response is capped at 4 MiB and each request has an eight-second total timeout. Customer captive-portal HTTP behavior is unchanged.

## API contract

All routes use the existing authenticated ISP API and selected branch: `/api/admin/isp/<route>?branch=<UUID>`. Existing CSRF checks apply. Managed edge gateways retain read access but cannot configure, assign, queue or dispatch these operations.

`GET tr069` returns:

- `config`: administrators only; `{enabled,base_url,username,password_set,interval_seconds,revision}`. Other roles receive `null`.
- `local_acs`: administrators only; a verified local ingress configuration `{cwmp_url,ca_available,certificate_expires_at}`, or `null`. This describes configuration, not CPE connectivity. `GET tr069-ca` is also scoped to owners/admins and returns only `{filename,certificate}` for the public trust certificate.
- `runtime`: `{state,last_poll_at,last_success_at,error,next_poll_at,truncated}`. Errors are generic and never include provider response bodies or credentials.
- `devices`: cached records `{id,acs_id,branch_id,service_id,revision,model,identity,last_inform,uptime,ip_address,ssids,capabilities,sampled_at}`. `model` identifies TR181/TR098; `identity` contains manufacturer, hardware model, serial and software version. SSIDs contain `{path,value,writable,key_path,key_writable,observed_at}`. Key paths represent capability metadata; key values are never cached.
- `jobs`: `{id,device_id,operation,state,provider_task_id,error,created_at,updated_at,reviewed_at,reviewed_by,review_reason}`. Blocking jobs appear first; `jobs_truncated` reports omitted history. Each visible device also contains a safe `blocking_job` DTO when needed, so an older blocked job remains reviewable beyond the history limit.
- `permissions`: `{configure,link,task,review}` and `limits:{devices:200,jobs:100}`.

Administrators see unassigned discoveries and devices assigned to the selected branch. Other scoped users see only that branch's assigned devices. Global ACS task payloads and raw device documents are never returned. Lists are bounded; devices outside the first discovery batch retain old, visibly dated cache entries. `truncated:true` means discovery exceeded the current 200-device batch limit, not that all ACS devices were synchronized.

| POST route | Body | Authority and effect |
|---|---|---|
| `tr069-config` | `{expected_revision,enabled,base_url,username,password,interval_seconds}` | Owner/admin; initial revision 1, poll interval 30–3600 seconds. Blank password preserves it. Settings save without probing. Changing ACS URL after discovery requires a separately reviewed migration. |
| `tr069-sync` | `{}` | Owner/admin; queues a background cache poll. It does not claim a live CPE response. |
| `tr069-link` | `{device_id,expected_revision,service_id:null or UUID}` | Owner/admin; assigns discovery to the selected branch and optional same-branch service. Cannot take another branch's device. Pending and unreviewed uncertain jobs block reassignment. |
| `tr069-task` | `{request_id,device_id,expected_revision,operation,...}` | Owner/admin/technician; device must be assigned to their branch and have a recent cache. Returns HTTP 202 `{job,replayed}`. |
| `tr069-review` | `{job_id,expected_state:"uncertain",reason}` | Owner/admin; acknowledges a still-uncertain job after independent review. Requires a nonblank reason up to 1000 characters. No device operation is sent. |

Task operations:

- `refresh`: fixed TR181/TR098 object refresh; no arbitrary parameter names.
- `reboot`: explicit reboot task, requiring the UI's operator confirmation.
- `wifi`: also requires `ssid_path` matching a cached SSID, with optional `ssid` and/or `password`. SSID writes require an actual cached `_writable:true` leaf; password writes additionally require a matching writable key leaf. TR181 access-point `SSIDReference` mapping or TR098 WLAN instances establish the allowed path. Capabilities and assignment are checked again before dispatch. Passwords use an 8–63 printable-character passphrase or 64 hexadecimal digits; SSIDs are at most 32 UTF-8 bytes.

No factory reset, firmware download, arbitrary parameters, presets, scripts, remote connection request, device deletion or raw proxy endpoints are available.

## Durable jobs and evidence

Job payloads, including WiFi credentials, are encrypted with the subscriber secret store. Audit events contain actor/action/record identity only. Request UUIDs and normalized metadata deduplicate concurrent retries; a changed operation or secret conflicts. Queued tasks are not automatically replaced by a new request.

Uncertainty review records `reviewed_at`, `reviewed_by` and `review_reason` while keeping state `uncertain`. Repeating the same reason is idempotent and preserves the first reviewer; a different reason or changed job state conflicts. This acknowledges risk without confirming application. Queued/submitting/pending and unreviewed uncertain jobs block new requests and assignment changes; reviewed uncertainty permits a deliberate new request. Late faults or observations may still update the original result and retain its review history. Same-request task retries return the original job before checking this fence and never submit again.

A worker commits `submitting` before posting to ACS. Timeout, interrupted dispatch, invalid acknowledgment or crash leaves `uncertain`; write operations are never automatically resent. Accepted tasks with an identifier become `pending`. ACS task absence alone remains `uncertain`, rather than being interpreted as success. Matching provider faults become `failed` with a generic explanation.

`observed` is deliberately narrower than an all-purpose Applied label: refresh requires a subsequent cached inform; reboot requires a subsequent inform with lower uptime; SSID-only changes require a newer cached value matching the requested SSID. Password changes cannot be proven by reading a secret and therefore remain unverified when the provider task disappears. An observed inform/SSID value is not proof of internet service, billing eligibility, optical condition or every requested hardware setting. Staff must review uncertain operations in GenieACS and on the CPE before deliberately requesting another write.

The worker uses a schema-specific advisory lock, processes one queued submission and at most ten reconciliations per tick, and uses central role/config/assignment fencing around writes. Disable integration to stop future dispatch; already queued provider tasks may still execute on a later CPE inform and require ACS-side review.

## Integration and verification

Exports: `initialize(db)`, `handle({db,json,readBody,store},req,res,method,route,branch,user)`, `start(db,store,options)` returning a stop function, and `tick(db,store,{send,now})`. Injected `send(config,path,{method,body,store})` returns `{status,data}` for isolated QA. `initialize` runs after core ISP tables. Add `isp_tr069_config.password_cipher` and `isp_tr069_jobs.payload_cipher` to encrypted backup verification. Controller-to-edge conversion must preserve/review these central device assignments rather than silently abandoning them.

Run `node --test test/isp-tr069.test.js`. Pure tests exercise sanitization, capability checks and real loopback HTTP transport limits, redirects, timeout, provider-error redaction and DNS metadata rejection. With `TEST_DATABASE_URL`, a random private PostgreSQL schema checks ownership, optimistic edits, concurrent assignment and request retries, encryption, committed submission state, uncertainty/no automatic writes, fault privacy and paused-edge restrictions. NBI/CPE responses are mocked; passing QA does not establish interoperability with an untested physical CPE model.
