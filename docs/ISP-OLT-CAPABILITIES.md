# OLT capability catalogue and normalized telemetry

The catalogue is a registration and evidence inventory, not a universal device driver. New Huawei, ZTE, FiberHome, HSGQ and VSOL model registrations have no vendor OIDs, device commands or write adapters. They remain **unqualified** until the exact running model/firmware and its read-only mappings are verified. This implementation was built and tested locally; the production server remained shut down and no hardware was contacted.

## Research references

Manufacturer product documentation establishes the following exact model registrations. It does not establish telemetry OIDs, sensor scale, invalid-value semantics, alarm thresholds, or qualification of a particular deployed unit.

| Vendor | Registered models | Primary source |
| --- | --- | --- |
| Huawei | MA5800-X2, MA5800-X7, MA5800-X15, MA5800-X17 | [Huawei SmartAX MA5800](https://carrier.huawei.com/en/products/fixed-network/access/olt/smart-ng-olt-ma5800) identifies these frame models. Its [manufacturer brochure](https://carrier.huawei.com/dam/asset/view/ma5800-en.pdf) describes management architecture, not an implemented adapter here. |
| ZTE | ZXA10 C600, ZXA10 C650, ZXA10 C620 | [ZTE access documentation map](https://support.zte.com.cn/support/docmap/00000455/en/index.html) lists this product documentation family. [C650 product description](https://www.zte.com.cn/global/product_index/optical_access_en/pon-olt/zxa10/zxa10-c650.html) documents that particular product. |
| FiberHome | AN6000-2 | [FiberHome AN6000-2](https://en.fiberhome.com/AN6000Series/20240118/46015.html) identifies the platform and its unified NMS management context. |
| HSGQ | HSGQ-G04L | [HSGQ G04L product specification](https://www.hsgq.com/4_pon_ports/4Port_GPON_OLT_45.html) identifies this model. [HSGQ management overview](https://www.hsgq.com/gpon/) explicitly describes management options as model-dependent. |
| VSOL | V1600G1-R | [VSOL V1600G1-R](https://www.vsolcn.com/product/8port-gpon-olt-v1600g1-r) identifies this model and lists EMS/WEB/SNMP/Telnet/CLI management. [Official downloads](https://www.vsolcn.com/downloads/all) separate model-specific firmware. |

[RFC 3433, Entity Sensor MIB](https://www.rfc-editor.org/rfc/inline-errata/rfc3433.html) explains why a sensor number cannot be interpreted without its data type, scale and precision, and distinguishes invalid/underflow representations. No standard or vendor sensor OID is automatically applied by this change. A chassis environmental operating range in a product datasheet is not a measured ONU temperature or a default alarm threshold.

The existing Queenslink QLT-E04I / QLT-E04I_I_V3.4.3_Rel catalogue reference retains its earlier limited read-only comparison for serial/MAC, position and online versus not-online. It does not qualify optics, temperature, distance, LOS or writes, and is not a new hardware test. The preconfigured read profile remains unchanged.

## API additions

Existing routes, authentication, branch scoping and response fields remain compatible:

- `GET /api/admin/isp/olt?branch=...` adds `vendors` and `capability_catalog`. Each device has `capabilities`, including `profile_status`, `observation_state`, `catalogue_id`, and `catalogue_read_qualified_fields`.
- `GET /api/admin/isp/olt-detail?branch=...&id=...` adds `sensor_alerts`. Its `onus` rows have `telemetry.rx`, `tx`, `temperature`, `los`, and `distance`.
- `POST olt-save` accepts vendor registrations `HUAWEI`, `ZTE`, and `FIBERHOME` in addition to the existing vendors. The existing administrator, branch, optimistic-revision, idempotency and central-writable checks still apply.

Each normalized point returns `state`, `value`, `unit`, `reason`, `sampled_at`, `qualification: "operator_configured"` and `hardware_qualified: false`. An administrator-provided reference or successful generic SNMP read does not promote catalogue hardware qualification. States `configured_operator_profile` and `observed_operator_profile` describe configuration and observations only.

Render normalized `telemetry` fields and their states for the new UI. Legacy numeric fields remain compatible for older unqualified profiles; they must not be relabeled as verified measurements. For qualified mappings, invalid/sentinel values also become `null` in the corresponding legacy numeric field. Stale normalized points return unknown/null rather than healthy zero.

## Explicit model profile contract

New columns `temperature` and `los` use the same bounded, exact numeric OID/index-join collector as existing ONU fields. Each meaningful normalized mapping requires:

1. An exact configured model and firmware label, the expected system object ID, and an observed firmware scalar/value pin.
2. A bounded `evidence` reference to the actual model/firmware MIB or validated read-only mapping.
3. A documented input `unit` and explicit `invalid_values` array. An empty array means the operator explicitly reviewed and documented that there are no numeric invalid-value sentinels.
4. For numeric fields, documented scale and optional offset; for LOS, explicit numeric enumerations mapping to `los`, `clear`, or `unknown`.

Supported canonical conversions:

| Field | Documented input | Output |
| --- | --- | --- |
| RX/TX | `dBm`; or `mW` with `transform: "dbm_from_mw"`; or `uW` with `transform: "dbm_from_uw"` | `dBm` |
| Temperature | `C`, `F`, or `K` after configured scale/offset | `C` |
| Distance | `m` or `km` after configured scale/offset | `m` |
| LOS | `unit: "boolean"`, numeric enum values explicitly mapped to `los` and `clear` | Boolean; unknown/unmapped remains null |

Sentinels are checked **before** arithmetic. Nonpositive optical power is unavailable, not negative infinity or zero dBm. Zero Celsius is valid. Nonfinite, malformed, or physically out-of-bounds values remain unknown. Numeric bounds are protective parser limits, not manufacturer alarm recommendations. If a configured status column does not explicitly map the ONU to `online`, retained optics/temperature/distance are unknown; LOS assertion can still raise, but an offline clear reading cannot resolve an alarm.

Example below uses **fictional test OIDs**, not a production preset:

```json
{
  "temperature": {
    "oid": "1.3.6.1.4.1.99999.5",
    "unit": "C",
    "scale": 0.1,
    "invalid_values": [-32768],
    "evidence": "Fictional QA MIB: signed tenths Celsius; invalid -32768",
    "thresholds": {"high": 80, "hysteresis": 2}
  },
  "los": {
    "oid": "1.3.6.1.4.1.99999.6",
    "unit": "boolean",
    "invalid_values": [999],
    "evidence": "Fictional QA MIB: 1 LOS, 2 clear, 3 unknown",
    "enums": {"1": "los", "2": "clear", "3": "unknown"}
  }
}
```

The surrounding profile must contain the exact identity/firmware guards and serial index. Arbitrary expressions, shell commands and executable transforms are rejected. The only optical transforms are the two named logarithmic unit conversions. No default optical or temperature thresholds are guessed for a vendor.

## Alert lifecycle and cache boundaries

`isp_olt_sensor_alerts` persists separate episodes keyed by asset identity, profile/credential revision, exact row index, serial and metric. Bulk SQL bounds database work per completed sample. Thresholds use configured low/high limits and recovery margin. LOS assertion is critical; configured numeric threshold breaches are warnings.

Fresh abnormal readings raise or update an episode. Only a **complete, fresh sample with an explicit valid normal point** resolves it; recovery stores the normal value and timestamp. Partial reads, missing rows, sentinels, offline retained data, timeouts, stale samples and identity changes never resolve alarms implicitly. A new breach after recovery creates a separate episode with retained history. Configuration changes mark prior episodes `superseded` in the DTO rather than pretending the equipment recovered. Missing current row evidence is `unknown`, not current.

All alert persistence runs after the existing role, asset identity, profile revision, monitor/credential revision, collector affinity and lease fencing inside the runtime transaction. Reads return cached data only. The background collector retains bounded serial-table walks and deadlines. Remote ONU collection stays explicitly unsupported; standard remote interface monitoring is unchanged. No SNMP SET, vendor CLI, provisioning or hardware restart path was added.

## Verification

Run with a disposable PostgreSQL database and a random per-test schema:

```text
node --test test/isp-olt.test.js test/isp-olt-telemetry.test.js
```

Coverage includes legacy profile compatibility, documented catalogue registration without fake qualification, numeric/sentinel/unit conversions, exact compound row joins, firmware mismatch, durable alarm episodes and recovery margins, partial/error/offline retention, stale cache, profile/credential/identity fences, role/branch restrictions and paused-edge denial. Simulated SNMP sessions are used; no real device or merchant is contacted. Tests drop only their own randomly named schema.
