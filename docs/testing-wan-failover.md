# Isolated automatic WAN failover and recovery

Run on Linux with Node, iproute2, nftables, curl, OpenSSL, Python and iputils-ping:

```sh
sudo env RUN_WAN_FAILOVER_NETNS=1 timeout 240s unshare -n node test/wan-failover-linux.cjs
```

The opt-in and fresh network namespace are mandatory. Running in the host namespace is rejected before allocating interfaces or changing routing. The router, client and both simulated providers have separate unnamed network namespaces. Test veth links never enter the host namespace. Temporary certificates are trusted only by the fixture's curl child processes; the system CA store is untouched. All child processes and temporary files are removed on completion.

The fixture imports `createWanProbe`, `createHealthLoop`, the bound UDP/TCP DNS probe and `createStickyWan` from the project. A database-free controller uses the same two-second polling and prompt suspect confirmation, active-WAN selection and default-route application as the gateway. It runs real ICMP, certificate-verified HTTPS and DNS packets against simulated provider endpoints. Sixty-four private client addresses generate UDP and new TCP traffic through the PCC rules.

For each WAN, it verifies:

| Fault | Expected behavior |
| --- | --- |
| Carrier down | The next health sample withdraws the failed WAN; client traffic uses its surviving peer. |
| Upstream blackhole with carrier and gateway available | The first failed health sample retains the WAN; the second withdraws it. Client traffic then uses its surviving peer. |
| Recovery from either fault | Successful health probes restore both WANs and the 1:1 route. New traffic uses both paths. Existing healthy UDP flows keep their current WAN marks. |

It also blocks one independent provider and introduces one failed protocol sample on each WAN. These cases must preserve both active uplinks and produce no unconfirmed protocol warning. Upstream failover has a 12-second regression limit in the isolated fixture; individual TLS/DNS deadlines and the two-failure confirmation rule remain intact.

`VENDO_TEST_ROOT` optionally selects the read-only module source directory, allowing the fixture to live outside an installed application. `VENDO_FAILOVER_REPORT` writes the detailed JSON observations and cycle timings. Neither the live application database nor its workers, settings, routes, firewall or interfaces are used. Compare live service, configuration and record snapshots independently when running on a development gateway.

This verifies automatic decisions and kernel packet forwarding in isolation. It does not claim a physical ISP outage test or guarantee that a TCP connection NATed through a failed ISP keeps the same external address. The surviving path remains pinned; affected real-world applications may need to reconnect after their public source address changes.
