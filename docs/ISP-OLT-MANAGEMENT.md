# OLT management and read-only ONU inventory

The Devices workspace manages branch OLT inventory and cached observations. It
supports HSGQ, VSOL, Queenslink OEM and custom models without treating their
proprietary tables as interchangeable. GET requests read PostgreSQL caches and
never contact equipment. Refresh queues background SNMP work. No SNMP SET, vendor
CLI configuration or automatic ONU provisioning is implemented here.

## Device and credential setup

Add an OLT name, vendor, exact model and literal management IP. Use the existing
SNMP setup to configure read-only access. SNMPv3 SHA/AES authentication/privacy is
preferred; SNMPv2c is available for devices that require it. Credentials remain in
the existing encrypted monitoring configuration and are excluded from OLT DTOs,
profile JSON and audit records.

Administrators may create/edit and queue reads, subject to branch access and the
central-authority transaction guard. Technicians and read-only users can inspect
their scoped caches. An enrolled or paused edge cannot manage or run this central
inventory collector. Standard interface monitoring assigned to remote gateways
continues through the existing collector; remote **ONU table inventory** is marked
`unsupported_remote` and is never silently collected from the central host.

OLT edits require `expected_revision`; new records use zero plus a UUID
`request_id`. Identical request retries return their prior result; changed reuse
is rejected. Updates can also carry a request ID. `olt_revision` increments for
all OLT inventory edits, including the legacy asset editor. Editing only the name
retains otherwise valid readings. Changing type/vendor/model/IP clears cached
device readings and increments the monitoring revision, so old in-flight samples
cannot be relabeled as data from new hardware.

## Verified table profiles

ONU inventory is disabled until an operator supplies the actual model/firmware
column mapping. A profile has this shape; the example intentionally contains no
vendor OIDs:

```json
{
  "enabled": false,
  "model": "",
  "firmware": "",
  "expected_sys_object_id": "",
  "expected_sys_description": "",
  "firmware_oid": "",
  "expected_firmware_value": "",
  "columns": {},
  "row_limit": 128,
  "interval_seconds": 60
}
```

Supported column keys are `serial`, `status`, `pon`, `rx`, `tx`, `distance` and
`model`. Each configured column requires a numeric table-column `oid`; optional
settings are numeric `scale`, integer-key `enums`, `encoding` (`text` or `hex`) and
display `unit`. A serial column anchors discovered rows. The complete numeric
suffix after the column OID is the row key: index `1.2` never matches `12`, and
missing data remains null. Optical/distance conversion requires a verified scale;
the collector does not infer units, online enum meanings or PON/ONU bit fields.

Enabling requires the profile's exact configured model, a firmware label and the
serial OID. The firmware label is an operator assertion, not proof of a device
firmware read. `expected_sys_object_id`, when supplied, is compared with a fresh
standard SNMP identity scalar before collecting ONU rows. A mismatch rejects the
sample. A change to credentials, profile revision, collector assignment or asset
identity also prevents an older poll from entering the cache.

An optional exact system description and a verified firmware scalar/value pair
provide stronger per-model qualification. The pair is read before walking table
columns; a model-description or firmware mismatch rejects the sample. A firmware
label alone remains an operator assertion.

## Cache completeness and bounded collection

The worker leases due local devices, opens a private read-only SNMP session and
collects at most 512 rows per configured column. The default is 128 rows and two
devices per tick. Polls have a total deadline and no SNMP retries. Session closure,
row limits, exact suffix checks and lease identity fence failures and concurrent
collectors. Network operations occur outside the database transaction; persistence
rechecks current role/configuration/identity before accepting a result.

`ok` means the configured columns completed for this bounded sample. Missing
columns, unsupported values, unmatched row indices or a reached limit produce
`partial`. Delayed cache is `stale`; failures are `error`; unconfigured/changed
profiles remain `unknown` or `waiting`. A total ONU count is returned only for a
current complete sample. Partial/stale samples expose `observed_count` separately;
an unknown count is null, never fabricated as zero. Historical observations do not
prove that an ONU is online now. An empty walk is explicitly partial/unknown: SNMP
alone may not distinguish an empty table from an unsupported column. It can report
zero observed rows without claiming a verified zero-ONU total.

No discovered row is automatically attached to a customer. Use the explicit fiber
reservation workflow to link the correct service, ONU and NAP port. Device
provisioning remains blocked until an exact model/firmware write adapter has been
independently qualified, including read-back and rollback.

## Hardware evidence and limits

On 10 December 2026, read-only inspection by the integration operator identified
the actual device as Queenslink/HSGQ OEM **QLT-E04I**, firmware
`QLT-E04I_I_V3.4.3_Rel`, with sysObjectID `1.3.6.1.4.1.50224.3.1.1`.
The UI reported 127 ONUs, 104 online and 23 offline at inspection time. These are
timestamped observations, not hard-coded counts or a generic HSGQ model profile.
Bounded private walk analysis found 127 rows in the device's ONU table, but an
index or position-label column was not accepted as a serial merely because its
row count matched. A subsequent bounded read and private per-row UI comparison
qualified this minimal profile for this exact device/firmware:

| Field | Verified numeric column/scalar | Meaning and limit |
| --- | --- | --- |
| Device object | `1.3.6.1.2.1.1.2.0` | Must equal `1.3.6.1.4.1.50224.3.1.1`. |
| Device description | `1.3.6.1.2.1.1.1.0` | Must equal `QLT-E04I`. |
| Firmware | `1.3.6.1.4.1.50224.3.1.1.6.0` | Must equal `I_V3.4.3_Rel` after padding removal. |
| ONU identity | `1.3.6.1.4.1.50224.3.3.2.1.7` | Six-octet MAC, displayed as uppercase hex; matched privately to UI MACs. |
| ONU position | `1.3.6.1.4.1.50224.3.3.2.1.2` | Vendor label `ONUpp/oo`; includes both PON and ONU position. |
| Operational category | `1.3.6.1.4.1.50224.3.3.2.1.8` | `1 = online`, `2 = not_online`; the latter includes both UI Offline and Initial states. |

The second sample contained 127 matching indices, with 106 online and 21 not
online. This changed from the earlier UI aggregate and is not a fixed expected
count. Private online, offline and initial examples matched the same packed row
indices and MAC/position. No customer names or actual MAC addresses are included
in this document or committed test fixtures.

`QLT_E04I_PROFILE` exports this bounded read-only preset. It does not qualify
other firmware or models, does not distinguish Offline from Initial, and does
not configure RX/TX/distance. A similarly varying integer is not labeled distance
or RTT without a verified meaning. Optical conversion is likewise withheld until
the actual source column, unit and unavailable-value behavior are matched.

The [manufacturer download catalogue](https://www.hsgq.com/download.html) and
[manufacturer GPON management overview](https://www.hsgq.com/gpon) provide product
context. No primary enterprise-MIB mapping was identified in this review.
Third-party AI-generated MIB guesses are not used as qualification evidence.

## API and tests

- `GET /api/admin/isp/olt?branch=…`: scoped devices, profile capability catalogue,
  read/poll permissions and limits.
- `GET …/olt-detail?branch=…&id=…`: cached interfaces, ONU rows, alerts and profile
  information; explicitly unqualified provisioning state.
- `POST …/olt-save?branch=…`: strict name/vendor/model/IP/profile fields, expected
  revision and request identity. Omitted profile retains its current definition.
- `POST …/olt-poll?branch=…` with `{ "id": "…" }`: queue existing standard
  monitoring plus supported local ONU inventory; never probe in the HTTP handler.

Run `node --test test/isp-olt.test.js`. Pure tests simulate read-only SNMP sessions,
compound-index joins, limits, unsupported columns, identity mismatch and deadlines.
With `TEST_DATABASE_URL`, private PostgreSQL tests additionally cover permissions,
idempotence, revisions, cache state, concurrent leases, identity/profile invalidation,
remote-collector exclusion and edge-role fencing. Simulated tests do not substitute
for the separate live read-only device qualification.
