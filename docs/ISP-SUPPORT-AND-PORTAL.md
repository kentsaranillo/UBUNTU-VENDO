# Support, incidents and customer self-service

## Staff workflow

Use **ISP platform → Support** in the selected branch. Tickets can link a
customer, service, field job and related incident. Priorities and real staff
assignments make responsibility visible. Technicians work only in assigned
branches; viewers cannot mutate tickets, incidents, circuits or portal accounts.

The initial ticket description and **public replies** are customer-visible.
**Internal notes** stay inside staff views. Customer responses cannot select a
different customer, change priority/ownership or submit an internal note. A
customer follow-up reopens a resolved/closed conversation. Replies use request
IDs, so a retry appends one message rather than duplicating it.

Ticket edits carry an expected revision. If someone changes the ticket while
the form is open, refresh and review their changes before saving again. Linked
jobs must belong to the ticket's customer/service and selected branch.

## SLA and escalation

Owners can configure first-response and resolution targets in whole minutes for
each priority. These are elapsed wall-clock targets, not a business-calendar
engine. The initial description and private notes do not count as a staff
response; the first public staff reply does. Resolution stops the active breach
queue; a customer follow-up reopens it against the original targets.

Policy edits apply to newly created tickets. Explicit priority changes recalculate
that ticket's deadlines from its original creation time using current policy;
they do not grant a fresh deadline from the edit time. The background worker
records each ticket/kind/deadline breach once. Escalation is visible in the
application/history; this release sends no automatic email, SMS or chat messages.

## Correlated incidents

**Incidents** reads cached observations maintained by a background worker. Opening
the page does not ping a gateway, poll an OLT or run device commands.

- A delayed/never-received gateway report is a telemetry warning, not proof the
  gateway's customers have lost internet.
- A WAN is marked reported offline only from a recent explicit observation.
- Failed OLT polls, threshold warnings and delayed measurements remain distinct.
- Reconfiguring monitoring to waiting/unknown does not prove recovery. Only an
  explicit fresh successful sample can resolve an observed monitoring failure.
- Related child observations are grouped under a delayed collector or upstream
  monitoring issue. They remain recorded and inspectable rather than discarded.
- Customer/service impact comes from configured gateway assignments and mapped
  fiber circuits. Missing physical mapping is unknown coverage, not proof of
  zero affected real customers. Counts are known linked records, not a count of
  every device that might exist outside inventory.

Acknowledge an incident with its current revision and an optional note. An
acknowledgment records staff attention; it does not declare physical recovery.

## Customer account setup

Owners create a customer login from its customer workspace. Login credentials
are separate from administrator, seller/collector and PPPoE credentials. New
accounts need a strong password of at least 12 characters. Ordinary account
reads return a password-set flag, never a password or hash.

Customers open `/customer`, sign in and see only their own services, invoice
balances, payment history and public support conversations. They can view invoice
details, submit/reply to tickets and change their password. An informational
service or installation state is displayed separately from access application.

Sessions use HttpOnly cookies, server-side hashed tokens, a finite 12-hour
lifetime, same-origin JSON mutations and CSRF tokens. Password/account changes,
disabling an account and logout revoke that account's existing sessions. Real
database restoration clears restored customer sessions before cutover so old
sessions are not revived. Browser storage contains no password or session token.

Use an HTTPS reverse proxy for public customer access and preserve the Host
header. If TLS ends at that proxy, set `CUSTOMER_PORTAL_SECURE_COOKIES=1` on the
server; the application does not trust an arbitrary forwarded-protocol header.
The local captive coin portal remains HTTP with its existing behavior.

Portal accounts and authoritative support records are central-owned. A branch
gateway still accepts local coin sales and enforces already valid paid access
during a central outage; it does not become a second independent owner of
customer passwords or central invoice payments.

## Physical service records and provisioning

See [provisioning and circuit guide](ISP-PROVISIONING.md). NAP inventory requires
a finite `port_count`. The reservation workflow protects ONU identity, serial,
service and NAP port until an explicit revisioned release. Records marked
connected are technician-maintained physical records, not proof of paid access.
Provisioning plans remain blocked when exact hardware/firmware adapters have
not been qualified; no generic HSGQ/VSOL write command is assumed safe.


## Release verification

The v0.15 native PostgreSQL suite completed 283 tests: 281 passed, zero failed,
two root-only installer rehearsals skipped. Staff/customer browser workflows
passed at 320, 390, 768 and 1440 pixels, including mobile payment actions visible
without horizontal scrolling. The real HTTP integration test verified signed
callbacks, session isolation, support privacy and one-time ledger credit.
Provider requests used mocks; no real charges or hardware writes were performed.
