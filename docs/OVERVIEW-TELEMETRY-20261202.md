# Overview telemetry — December 2, 2026

Version 0.5.6 adds modem/WAN uplink cards and a labeled interface graph to Overview. Traffic comes from Linux network counters sampled every two seconds. Cards show RX/download, TX/upload, Ethernet link speed, cumulative interface errors/drops, current gateway and the latest WAN health result. The graph shows a speed scale, timestamps and current RX/TX labels; the selected interface stays selected during refreshes. RX/TX are explicitly server-relative, so a customer LAN's TX is traffic downloaded by customers.

WAN health is read from the existing multi-WAN daemon's status file, not probed by each dashboard viewer. The completed-check timestamp is shown separately because health probes run on their own schedule and can take longer than the traffic sample interval. Stale/disabled monitoring is marked unknown; it does not become a false online/down signal. A failed browser refresh retains readings and displays a retry warning. Sample freshness is computed on the server, avoiding false stale warnings when the browser and Ubuntu clocks differ.

Unavailable counters, counter resets, recreated interfaces and first samples do not generate speed spikes. The endpoint returns history only for the selected interface rather than returning every VLAN's history on every refresh. Sampling requests cannot overlap. Background tabs stop polling; requests time out and retry. No new database tables or packages are needed.

Modem signal strength, temperature, DSL/optical readings and physical modem uptime are not supplied by Ethernet byte counters. Those readings require the modem model and its supported authenticated API/SNMP/ModemManager connection; no such values are fabricated by this change. WAN health probe duration is labeled as a health probe, rather than claiming every value is ICMP latency. Ethernet negotiated link speed is separate from measured traffic and does not claim an ISP plan's available bandwidth.

Validation:

- Five telemetry tests cover counter units, unavailable readings, resets, recreated links, stale/disabled health and exclusion of raw credentials.
- The PostgreSQL suite ran 55 tests: 53 passed, zero failed, and two root-only installer rehearsals skipped under the postgres account. The five installer tests, including those two rehearsals, also passed separately as root.
- The full HTTP workflow was rerun against the final endpoint revision, including authenticated telemetry reads, sample cadence and selected-interface history checks. Synthetic credits only used isolated test schemas.
- Headless Edge checks at 1440px and 390px passed for rendering, real polling code with mocked responses, interface selection, preserving selected history across summary refresh, connection failure warning, and absence of horizontal page overflow. Screenshots were inspected. Browser fixtures used illustrative values; the live server check below is the source for production measurements.
- On the Ubuntu server, reading 304 interfaces (three physical) took a median 21.003 ms, maximum 33.647 ms over ten immediate runs. This measures the counter-reader function, not full HTTP latency or physical modem performance.

No firmware was flashed. This update does not change coin validation, financial crediting or WAN routing configuration. It restarts only the controller after checking for active coin insertion and saving rollback source plus a database backup.

Production deployment: December 2, 2026. Rollback source and database backup are retained at `/var/backups/debian-vendoos/overview-telemetry-20261202T113406Z/`. Two authenticated live reads returned HTTP 200 in 24 ms and 11 ms, with snapshots 2.001 seconds apart, 304 interfaces, and a maximum one-interface history entry per timestamp for eno1. Both WANs were online, and RX/TX values changed between samples. Response sizes were approximately 101 KB. These are two observations, not latency percentiles or proof of subsecond packet-level updates.
