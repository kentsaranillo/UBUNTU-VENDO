# Guided ISP workflow review — v0.19.0

The operator outcome is one connected workflow across Billing, Network and
Operations. The shared customer/service identity remains visible between tasks;
financial entry, field evidence and gateway application keep distinct meanings.
This follows the project's development standard and process reference, without
claiming external certification.

## Delivered behavior

- Today provides a first-connection guide for empty branches and next actions for
  existing services. Main navigation remains Today, Customers, Billing, Network,
  Operations, with Setup separated from daily tasks.
- Continue opens the known installation, service circuit, billing setup, unpaid
  service invoice or assigned gateway. The context bar offers Return to customer
  and Show all records. Manual main navigation clears that scope.
- Guided billing copies the frozen sold-plan protocol, speeds and fee. An
  administrator chooses the first date and subscriber credentials, reviews the
  invoice terms, then explicitly starts billing. A future date schedules billing.
  Advanced policy configuration remains available for custom/existing services.
- Billing enrollment, first invoice, journal, activation request and retry receipt
  commit atomically. Current unpaid access stays disabled. Retries are private and
  deduplicated; a changed quote, reused request or existing policy is rejected.
- Opening a screen never posts a payment, completes a job or claims that an ONU
  has been provisioned. Late customer reads cannot open a dialog after navigation.
- Contextual manual invoice, work-order and ticket drafts pin the intended
  customer/service. Branch-wide Inventory, Reports and Outages clear that context.
  Restore validation also checks the encrypted enrollment retry verifier.

## Server verification

Native tests ran on the Ubuntu server against `vendo_integration_20261128` with
private randomized PostgreSQL schemas. The runner completed with exit 0:
**322 tests, 320 passed, 0 failed, 2 skipped**. The five installer tests were then
run separately as root using temporary mock installation paths: **5 passed,
0 failed, 0 skipped**, covering the two omitted root-only cases.

| Gate | Evidence | Result |
| --- | --- | --- |
| Actual HTTP application journey | `test/isp-guided-http.test.js`: plan, onboarding/retry, stock issue/retry, circuit, failed incomplete checklist, completed work, quote mismatch, enrollment/retry, customer portal, partial receipt, signed callback/replay, exact gateway acknowledgment, private/public support notes | Pass |
| Monthly billing and installation lifecycle | `test/isp-operating-flow.test.js`: archived catalog preserves sold terms, partial/full/duplicate/overpayment handling, material issue/return restrictions, grace expiry, renewal and stale acknowledgment | Pass |
| Enrollment integrity | `test/isp-billing-enrollment.test.js`: same/different request concurrency, rollback after invoice creation, frozen quote, permissions/branch/edge fences, IPoE MAC/future date, encrypted retry verifier after credential rotation | Pass |
| Network and coin safety | Existing native HTTP/network suites: coordinator lock, recovery-disabled serialization, coin admission races, active coin protection, history and sequential writes | Pass |
| Existing system regression | Native runner: subscriber access/accounting, payment/checkout, backup/update, portals, network/VLAN/WAN, support, inventory and FreeRADIUS loopback PAP/CHAP/accounting | Pass |
| Restore compatibility | Enrollment regression validates the current verifier, rejects corrupted ciphertext inside a rolled-back test transaction, and validates the restored value; absent legacy tables remain supported | Pass |
| GUI workflow | Actual frontend with controlled API fixtures at 320, 390, 768 and 1440px: first-use placement, context handoffs/pinned drafts, two-customer selection, stable retries, late-read fencing, branch/role checks and no document overflow | Pass |

Full server output: `/tmp/vendo-guided-final.log`; isolated installer output:
`/tmp/vendo-guided-installer.log`. Native billing and journey source hashes were
compared between the tested staging tree and the release checkout.

Browser checks use the actual ISP frontend with controlled API fixtures for
mutating scenarios. Deployment verification separately uses the live server with
read-only navigation. Fixture reports and live reports must not be conflated.

## Limits

The signed PayMongo callbacks, financial receipts, installation evidence and
branch gateway acknowledgments in the journey test are fixtures. No merchant
charge, real subscriber installation, coin insertion or ONU write is performed.
The current deployment has no configured merchant keys or registered OLT assets.
HSGQ/VSOL device writes still require a qualified exact model/firmware adapter and
actual equipment access. Cached gateway confirmation is not an individual
subscriber internet test. No production test customers or receipts are created.
