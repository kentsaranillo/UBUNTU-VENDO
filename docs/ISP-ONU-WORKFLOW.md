# ONU enrollment, customer connection and fleet synchronization

The ISP dashboard remains the shared login and PostgreSQL application. These features add no second dashboard or independent billing database.

## Enrollment

Use Customers → customer → Customer connection → Enroll ONU, or Network → TR-069 → Enroll ONU. Select an existing customer service and its saved plan. Only devices already discovered from ACS are offered; the wizard never invents an ONU identity.

Choose Monitoring only to link and queue a read-only parameter refresh, or Customer WiFi to queue only SSID/password fields advertised writable by the current device cache. These two built-in enrollment choices are not model-specific WAN/OLT provisioning profiles. Blank WiFi passwords are omitted and preserve the current key. No firmware, arbitrary parameter, WAN, OLT write or billing activation is introduced.

POST /api/admin/isp/onu-enroll?branch=<UUID> accepts request_id, customer_id, service_id, device_id, expected_revision, expected_serial, profile (monitor/wifi), and optional ssid_path, ssid, password for wifi. Owner/admin authority, writable central mode, same-branch ownership, current assignment revision, physical serial match when recorded, and existing blocking tasks are checked. Link and encrypted durable job creation occur in one transaction. A failed task validation rolls back the link. Retrying identical details with the same request_id returns the existing enrollment/job, including after an ambiguous HTTP result.

GET onu-enrollment-options?customer=<UUID> lists up to 100 active services for that customer, with a truncation flag. GET onu-enrollment?id=<UUID> returns a safe job status scoped to the still-current device/service assignment. Enrollment records contain no raw credentials; WiFi keys remain in the existing encrypted job payload. The task engine retains its no-automatic-retry rule for ambiguous submissions. Password application cannot be established by reading a secret and remains unverified when the provider task disappears; SSID-only read-back or a later refresh inform can produce observed evidence.

## One connection view

GET /api/admin/isp/customer-connection?branch=<UUID>&customer=<UUID>&service=<UUID> reads existing cached records only. It never probes, authenticates, reconnects or configures equipment. Every customer/service, circuit and device join is branch scoped. The panel shows customer-level balances separately from the selected service's access entitlement. Online/offline/suspended classification reuses the customer directory's billing/session rules.

Fresh local PPPoE sessions and valid RADIUS session/lease/gateway evidence can establish a reported subscriber session. An IPoE DHCP lease alone remains insufficient to claim online reachability. Fiber state describes the physical record; optical observations require a matching serial and the OLT collector's existing identity/profile evidence. Missing or ambiguous matches remain unknown. ACS last contact is distinct from both subscriber sessions and verified internet access. The response reports internet_verified:false.

The UI offers up to 100 service choices, 20 linked devices and four upstream OLTs per selected circuit. Limits are explicit; devices/history outside these bounded details are not implied absent. No encrypted payloads, subscriber passwords, provider documents or gateway tokens are returned.

## Complete cached fleet

Discovery uses a persisted _id cursor with ascending order, a 200-device page and one look-ahead record. Each successful page bulk-upserts into PostgreSQL while preserving ownership, assignment and revisions. Pages with more data resume after five seconds; a completed sweep waits the configured poll interval. A failed page preserves cursor/count for retry. Config edits reset an in-progress sweep; revision fencing discards an old response. A new device sorting before the current cursor is picked up by the following sweep. Disappeared provider devices remain as dated historical cache records.

Runtime fields: cycle_started_at, cycle_completed_at, cycle_devices, cycle_total, truncated (more pages remain), and cached_count for administrators. last_success_at describes a successful page, not completion of the whole fleet. The existing time/response-size bounds and central worker lock remain in force. Large or malformed responses produce a visible error and retain page progress; no unbounded provider read is performed.

GET tr069 supports q (at most 120 characters), offset (0–1,000,000), limit (1–200), and assignment (all/unassigned/assigned). Search is literal and applied before pagination. The response includes page:{offset,limit,total,has_next}; branch roles never gain visibility of other branches or unassigned devices. The dashboard uses 50-row pages; the wizard uses 25-row pages. Cached task admission age accounts for the fleet sweep size, while job outcome still requires a later device observation.

## Verification

Native PostgreSQL tests discover 10,005 simulated devices across all pages, resume a failed page, preserve scope, reject conflicts, test concurrent enrollment retries and atomic rollback, and read a recorded fiber/OLT path without inventing optical readings. Browser checks cover 320/390/768/1600 widths, search and pages, uncertain HTTP retry, read-only controls and the unified customer panel. The opt-in VENDO_QA_ONU=1 fixture hosts a loopback-only virtual ACS in its own test schema. It exercises the real HTTP app, encrypted job dispatch and SSID read-back without contacting installed GenieACS or real equipment.
