# Coin response diagnostics

Session discovery defaults changed from 3000 ms idle + up to 2000 ms jitter to 1000 ms + up to 150 ms jitter. Active sessions use 500 ms + jitter. Environment overrides remain supported, and PostgreSQL station telemetry writes remain throttled to five seconds.

Firmware 0.2.17 (ESP8266/ESP32 Wi-Fi) and 0.3.7 (W5500) report session ID, enable-output state and previous HTTP heartbeat/pulse duration. Wi-Fi modem sleep is disabled and HTTP requests use TCP_NODELAY. Pulse reports retain priority, debounce, retry identity and fail-closed behavior. Portal readiness is a reported enable output, not an acceptor voltage measurement. Older firmware is supported through its previous heartbeat request/session association.

The isolated PostgreSQL test verifies 20 concurrent client/station sessions, new/legacy readiness acknowledgements, streamed pulses and duplicate-pulse idempotency. One server run measured p95 HTTP responses of 100 ms for session opening, 55 ms for heartbeat and 103 ms for pulse-to-portal responses in the first run. The final acknowledgement regression run measured 48 ms heartbeat and 273 ms pulse p95. These exclude physical acceptor, wiring and polling wait. No production sales are created.

Before the Wi-Fi change, ten live station ICMP probes had zero loss and 2–631 ms latency (160 ms average), with RSSI -73 dBm. ICMP is separate from coin-pulse timing. A physical coin-drop/enable-voltage bench test is still required for hardware verification. Existing RAM-buffer limitations across resets/power loss are described in the firmware README.
