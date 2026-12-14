# Live prepaid/postpaid verification and subscriber DNS

14 December 2026

The owner authorized two controlled test clients on the existing local Ubuntu gateway. Production customer records were protected by explicit QA customer/service IDs, unique references and new nominal-price plans. The main billing policy, WAN addresses, subscriber VLAN, production clock and original subscriber listener were retained.

## Test boundaries

The two PPPoE services use per-client prepaid/postpaid terms with automatic billing after a completed software installation checklist. Their records explicitly identify the checklist as a QA workflow fixture; it is not evidence of a physical ONU, optical measurement, field visit or customer acceptance. No external payment provider is charged.

Test invoices use two centavos per period. Partial and final one-centavo cash receipts exercise real invoice and ledger code. These nominal QA entries are retained with their references for audit; they are not actual collected customer funds. Test clients and plans are archived after verification, with applied suspension confirmed. Financial history is not deleted or silently reversed.

Actual PPPoE clients run in temporary network namespaces. Each uses a separate root-side veth added to the running Accel-PPP engine through its runtime listener CLI. No existing interface is repurposed. Client PPP scripts are isolated in a private mount namespace; credentials/options are root-only. PPP session, authorization tuple, public DNS, TLS-verified HTTPS and increasing accounting counters are separate gates.

Only the QA billing calendars are moved into the past to exercise the real scheduled worker. Transactions lock the exact test service and policy, validate marker/branch/gateway/amount, and preserve recorded payments. The test does not change system time, call the branch-wide billing runner or manufacture gateway acknowledgements. The ordinary 60-second billing scheduler, collector, activation worker and subscriber worker must produce each suspension/reconnection.

## Failure found and correction

The live postpaid client authenticated, received a PPP address and had an authorized forwarding tuple. Public HTTPS worked when DNS was bypassed, but normal DNS timed out. A temporary packet trace limited to that test interface/address showed streaming DNS redirecting port 53 to local port 5354, followed by the subscriber input isolation rule dropping the request.

The fix admits only TCP/UDP traffic to port 5354 that was DNATed from original port 53 and carries a current authenticated identity: interface/IP for PPPoE, or the registered MAC/IP on the dedicated IPoE VLAN. Direct resolver-port access, other controller ports, incorrect source identities, expired/revoked clients and non-DNS redirects remain blocked.

Before installation, an auth-bound canary limited to the two QA addresses verified the live correction without restarting the subscriber engine. The canary is temporary; final checks must exercise installed release rules after removing it. A separate isolated kernel fixture combines the actual generated subscriber and streaming rules. The old rules fail its authorized DNS test; the corrected rules pass both protocols and all negative cases.

## Required evidence

| Gate | Expected result |
| --- | --- |
| Onboarding replay/conflict | Same request returns the same records; changed payload is rejected. |
| Initial prepaid/postpaid | Prepaid creates an unpaid invoice; postpaid starts with finite access and no upfront invoice. |
| Partial/final payment | Partial payment remains disabled; full payment restores finite entitlement. Receipt replay creates no duplicate. |
| Scheduled overdue | A new overdue invoice is created by the ordinary worker; current disable revision is applied. |
| Actual disconnection | The engine session, namespace PPP address and forwarding authorization disappear; correct credentials cannot establish service. |
| Automatic reconnection | Full payment produces applied enable on the same subscriber account; a retrying client can reconnect and pass DNS/HTTPS. |
| Accounting | Real traffic increases persisted counters; test journals balance and receipt totals match invoice balances. |
| Cleanup | Test clients/plans archived, final suspension applied, owned processes/listeners/namespaces/canary rules removed. Original gateway network configuration remains intact. |

Private run evidence is retained at `D:/CodexQA/isp-live-billing/` and under the root-owned QA directory on the server. It is excluded from source control. Do not infer success from a screenshot of paid or gateway-confirmed state alone; actual session and traffic observations are required.

## Regression coverage

`test/subscribers.test.js` checks the narrow renderer contract. `test/subscriber-dns-netns.py` checks real UDP/TCP packets for PPPoE and IPoE, including unauthenticated, wrong-IP/MAC, direct-port, non-DNS DNAT and revoked cases. It requires Linux root plus `RUN_SUBSCRIBER_DNS_NETNS=1`; its links, routes, resolver and nft rules exist only in two uniquely owned namespaces, removed on exit. This fixture does not claim actual PPP negotiation. The separate controlled live test supplies that evidence.
