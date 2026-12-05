# Network Control Center

Health keeps four overview values (internet reachability, healthy WANs, paid/bypass-authorized clients and recent station heartbeats), equal WAN cards, the six VLAN/DHCP checks and an exception-only attention list. Network path, normal configuration checks, policy details and WAN history are expandable. Mobile navigation stays below the sticky global menu; all five task tabs remain visible.

WAN traffic uses the existing cached /api/admin/usage response every two seconds while Overview or Network is active. Health observations still come from /api/admin/network/insights at its existing five-second cadence. No GUI ping/DNS probes or configuration writes were added. Missing/stale traffic displays a dash; unverified links are gray. Utilization is explicitly the Ethernet link load, calculated from max(RX,TX) divided by measured link speed, not the subscribed ISP bandwidth. ICMP latency/loss come from background WAN samples, not the HTTP health-probe duration.

Attention includes failed/degraded WANs (including mean ICMP latency at or above 100 ms), worker errors, configuration findings, failed VLAN checks and offline/high-ping/RTO stations. Station ICMP remains independent of heartbeat availability. Alert links open the applicable existing view; roles without station access do not receive station navigation controls. Long findings lists are bounded and scroll within the panel.

WAN task views use the same status cards. VLANs show compact totals and last snapshot time. Stations have All/Online/Offline/High ping/RTO filters, which clear the text search when selected. Existing edit actions, safe apply previews, confirmation/rollback and access permissions retain their behavior. Traffic updates do not replace configuration form elements or focused fields.

The browser harness test/network-control-center.browser.cjs uses Playwright via PLAYWRIGHT_MODULE and optionally BROWSER_EXECUTABLE. It verifies five widths, measured utilization, exception links, station filtering, stale data, read-only access, focused-input preservation and document overflow.
# WAN freshness and browser clock differences

Usage and insights responses include `server_time`. WAN cards anchor that server time at receipt and advance it using browser monotonic elapsed time. A wrong phone/PC wall clock therefore cannot make current server observations appear future-dated or stale. Actual old samples, stale worker observations and interrupted refreshes remain unverified. Server-side recovery and maintenance checks continue using the server clock.

Ethernet utilization uses a native meter value instead of an inline CSS width, so it renders under the admin Content Security Policy. Missing readings show an empty meter and an unavailable label. Browser regressions exercise clocks five minutes ahead/behind, actual expired samples, meter values and responsive widths from 320 to 1440 px.
