# Station and PostgreSQL performance test

The read optimization was deployed as version **0.5.1** after the active coin
session finished. All fourteen live Admin smoke checks and all four services
passed afterward. Controller source rollback is retained at
`/var/backups/debian-vendoos/performance-fix-20261128T233721Z/`.

Benchmarks were collected November 28, with final checks on November 29, 2026
(Asia/Manila). Tests used a private production-data clone on the same Ubuntu
server, with 1,000 synthetic stations, 1,000 synthetic customer entitlements and
50 synthetic zones. Production health was monitored throughout. Synthetic coin
and voucher requests never targeted the production API.

## Results after batching reads

| Concurrent HTTP requests | Completed requests | Requests/second | Overall p95 | Errors |
|---:|---:|---:|---:|---:|
| 10 | 2,487 | 310.0 | 95 ms | 0 |
| 50 | 2,665 | 328.9 | 459 ms | 0 |
| 100 | 2,677 | 324.0 | 971 ms | 0 |
| 200 | 2,664 | 315.1 | 1,917 ms | 0 |

Workload: approximately 50% station heartbeats, 35% access-status reads,
10% full portal-context requests and 5% Admin summaries. Each tier generated
continuous requests for eight seconds plus completion of in-flight requests.
This is a burst/load test, not a long-duration soak or a guarantee of unlimited
capacity. The generator shared server hardware; customer Wi-Fi was not part of
the loopback HTTP measurements. Dataset size is not a claim that 1,000 physical
stations were simultaneously exercised.

At 200 concurrent requests, p95 by operation was 647 ms for heartbeats, 411 ms
for access status, 1,736 ms for Admin overview and 2,179 ms for portal context.
Production health checks remained successful, with p95 10 ms and maximum 11 ms
during the optimized run.

The initial run had 34 request timeouts at concurrency 200 and approximately
93 requests/second. Repeated per-user entitlement queries and per-station rate
queries were removed. Admin summary now counts active users directly; station
totals use grouped joins; user lists render their already-fetched rows; portal
rate maps use two batched queries while preserving assignment/default rules.

## Locking and financial correctness

- All 29 application tables were readable during the test.
- Zero deadlocks, lock timeouts, statement timeouts or connection-exhaustion
  errors were observed in the optimized run.
- Row locks remained intentional: the maximum sampled lock wait was about
  53 ms during contention against the same coin/voucher records.
- 100 retries of one pulse produced one credit. A further 100 distinct pulses
  and 100 completion requests produced exactly one sale, with matching cash,
  session amount and credited time.
- 100 concurrent attempts at one voucher produced one successful redemption
  and 99 expected already-used rejections.
- 100 independent vouchers all redeemed successfully.
- The functional/regression suite passed 32 tests, without failures or skips.

No test can prove that locks will never occur. PostgreSQL uses row locks to
protect balances; the important result here is that the tested operations
completed without deadlock, lock timeout, duplicate credit or lost balance.

## Physical station observations

The ESP8266 station reported online with firmware 0.2.15. An earlier 30-ping
sample lost 22 replies; the fresh November 29 sample received 19 of 20 replies
(5% loss), averaging 158 ms and peaking at 960 ms. Reported RSSI was -72 dBm.
Connectivity therefore varied substantially between samples.

A 45-second TCP-metadata capture observed retransmissions and incomplete
request exchanges. Packet payloads and authorization headers were not captured.
The remaining station responsiveness concern is its network path, rather than
evidence of database deadlock. The current firmware also polls on the configured
heartbeat schedule, so physical action latency includes polling and network
delay. No real coin insertion or relay-actuation timing was performed.

Raw reports and the protected database clone remain on the server under
`/var/lib/postgresql/vendo-performance-20261128/`. Packet metadata remains under
`/var/backups/debian-vendoos/performance-20261128/`. They are not public downloads.
