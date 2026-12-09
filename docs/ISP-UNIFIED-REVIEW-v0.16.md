# v0.16 unified operating workflow: release evidence

## Scope

Five task groups unify the existing subscriber CRM, plan catalog, recurring
prepaid billing, payment reconciliation, gateway/RADIUS activation, cached
monitoring, fiber circuits and support with new guided onboarding and stock
custody. PostgreSQL remains the runtime database. No new package is required.

The three-step New connection wizard captures contact, quoted plan/gateway and
installation scheduling. The server creates one customer/service/job triplet
atomically, with quote revision checks and request retry deduplication. It does
not generate invoices, payments, stock movements or activation as a side effect.

Inventory uses branch-scoped stock pools, immutable movement records, serialized
custody and work-order issue/return. Quantity races, incorrect returns, branch
mismatches and role/edge ownership changes are rejected. Balances distinguish
available stock from issued custody. Corrections are explicit owner adjustments.

Progress is a read model of separate evidence. Current gateway confirmation
requires eligible paid/grace access, a reconciled policy, the matching gateway
and policy revision, an enabled applied command with matching expiry, and recent
gateway/subscriber health. It is not an individual ONU or internet-session test.
Outstanding physical tasks remain actionable even when access is confirmed.

## Review and checks

Three collaborating agents implemented inventory, reviewed operations/network
boundaries and improved the compact interface. Cross-reviews checked branch and
role enforcement, central ownership locks, immutable stock history, transaction
rollback and the distinction between physical records and confirmed access.

The complete native PostgreSQL suite reported 304 tests: 302 passed, zero failed,
two root-only installer rehearsals skipped. The separate composed operating-flow
rehearsal then passed, for **305 tests total: 303 passed, zero failed, two skipped**.
The test runner now includes that composed rehearsal for future full runs.

The composed rehearsal uses actual software module calls for onboarding, stock
receipt/issue, fiber reservation, installation completion, recurring invoices,
partial/full payments and versioned gateway acknowledgment. Only equipment work
and the final gateway acknowledgment/health are simulated; no physical device
provisioning, customer coin credit or merchant charge was performed.

An earlier staging run stopped at two legacy firmware source-read tests because
the test copy omitted firmware sources. Restoring the required source fixture
resolved both checks in the final complete run; firmware was not flashed.

The real HTTP integration test covers authenticated operations/inventory reads,
unauthenticated rejection and retry-safe onboarding through the actual server,
alongside existing customer sessions and signed payment callbacks. Merchant calls
use fixtures. JavaScript syntax and whitespace checks passed.

Staff browser workflows passed at 320/390/768/1440 pixels. Coverage includes
five-group navigation, branch/read-only enforcement, mobile task actions, wizard
validation/Back/Next/Enter behavior, stable request IDs, no-plan guidance, quoted
terms, stock issue/return/adjustments and preserved existing forms.

## Operational limits

HSGQ/VSOL write provisioning remains blocked until exact model/firmware access
and an adapter are qualified on isolated equipment with read-back and rollback.
Read-only monitoring needs real authorized management access and applicable OIDs.
PayMongo checkout needs real merchant configuration, a verified HTTPS webhook
and a customer return URL. No hardware qualification or real charge is certified.

This is an operating workflow and custody ledger, not a claim to include every
ERP feature. Inventory lists are capped at 200, operations progress at 1000
services, and Overview shows up to 12 next actions with those limits disclosed.
Purchase orders, stock transfers/valuation, external SMS/email delivery, taxes
and unrestricted financial credits are outside this release.
