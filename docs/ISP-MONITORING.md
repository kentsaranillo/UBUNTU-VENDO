# HSGQ / VSOL monitoring

Monitoring is read-only. Configure an OLT or ONU inventory asset with its
literal management IP, then save its SNMP credentials in the NMS workspace.
HSGQ and VSOL model names remain operator-supplied; standard SNMP support does
not imply a proprietary MIB is identical across every firmware release.

The default collector reads sysName, sysDescr, sysObjectID and sysUpTime,
plus IF-MIB interface names, operational state, interface capacity and 64-bit
receive/transmit counters. Rates compare consecutive successful readings;
counter decreases, OLT reboot, missing samples and long gaps produce an unknown
rate rather than a traffic spike. Interface collection is capped at 128 entries
per device. Unsupported IF-MIB columns remain unavailable.

SNMPv3 uses authentication and privacy, SHA/SHA256 plus AES. Legacy SNMPv2c can
be selected for devices that require it. Credentials are encrypted with the
server's existing subscriber encryption key, never included in cached admin
responses. Preserve that key with server recovery material.

Add model-specific optical or ONU readings as numeric OIDs obtained from the
device vendor's MIB. Each metric has a name, scale, unit, optional integer
enum labels and optional lower/upper warning thresholds. For example, a vendor
may encode optical power as hundredths of dBm; configure its verified OID with
scale `0.01`. No vendor optical OIDs are guessed or pre-populated.

The GUI reads cached samples. Refresh requests queue a poll for the background
collector; they do not run probes in the HTTP request. Poll intervals are
30–3600 seconds. At most two sessions run concurrently in each collector batch,
requests have bounded timeouts and an overall device deadline, and database
leases prevent duplicate collector work. Reconfiguring a device increments its
revision so an old in-flight sample cannot replace the new configuration.

Failures preserve the last successful sample, identify it as stale and open an
availability alarm. A subsequent successful reading resolves that alarm.
Metric threshold alarms remain active during connectivity failure until a
fresh reading establishes recovery. An explicitly disabled monitor is shown
separately from an unreachable device.

Choose the serving gateway as collector when an OLT is reachable only inside
that branch. Unassigned or local-gateway monitors are polled on the central
server. The private gateway synchronization channel can transport monitoring
configuration and samples; samples are bound to the enrolled gateway, branch
and configuration revision. They cannot change another branch's inventory or
monitoring records. No SNMP SET, ONU reboot, registration, VLAN provisioning or
other write operation is issued by this collector.

Queued samples can outlive an administrator's configuration changes. Ingestion
therefore reports per-sample rejection for obsolete revisions, disabled or
reassigned/missing monitors, stale timestamps and already-seen older readings.
These samples are discarded without blocking the gateway's receipt/command
sync or delivery of replacement monitoring configuration. Rejections contain
only the submitted asset ID, revision and reason; a gateway cannot learn or
update another branch's readings. Malformed sample payloads remain invalid
requests. The result is `{accepted, accepted_ids, rejected}`.

Module integration: `initialize(db)`,
`handle({db,json,readBody,store},req,res,method,route,branch,user)`,
`start(db,store)`, `snapshot(db,branch)`,
`exportForGateway(db,gateway,store)` and
`ingestGatewaySamples(db,gateway,samples)`. `store` is the existing
`tools/subscribers.secretStore(dataDir)` instance. HTTP routes after
`/api/admin/isp/` are `monitoring` (GET), `monitoring-config` (POST, admin), and
`monitoring-poll` (POST, admin or technician). The parent API must authenticate
the user and enforce branch access before invoking the handler.
