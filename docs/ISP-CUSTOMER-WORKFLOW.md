# Plans, customer workspace and field work

Open **Admin → ISP platform** on the central controller. Select the correct
branch first. Existing custom services and customers keep their current records.

## Normal sell, install and activate flow

1. Under **Plans**, create the offer: code, name, PPPoE/IPoE protocol, monthly
   PHP price and download/upload speeds. The plan is available for future sales.
2. Under **Customers**, add/select the customer. Its workspace brings together
   contacts, services, outstanding balances, invoices, payments and field work.
   Commercial stages such as lead, pending installation and ready are staff
   labels; they do not control authentication or recurring billing.
3. Use **Planned service / Use plan**, choose the customer and serving gateway,
   and save. This creates a planned service with the selected plan's original
   version and terms. It does not create a billing policy, invoice or access
   account. A retried request keeps the same service.
4. Create a service-linked **Work order**. Choose installation, priority,
   technician and schedule. The form converts local schedule input to an
   explicit timestamp so browsers in different timezones read the same instant.
5. Start the job. Record survey, resources, physical installation, customer
   session testing and acceptance. Completion needs all installation checklist
   items, a linked service, technician and completion notes. These entries are
   operator evidence; they are not an automatic OLT or gateway verification.
6. Under **Billing**, explicitly enroll/enable the service policy. Check the
   subscriber identity, credentials, date, speed and gateway configuration.
   Snapshot defaults can help fill the form; the saved policy remains a
   separate decision. Follow [monthly billing rules](ISP-BILLING.md).
7. Record a payment only after confirming the actual funds. A fully paid
   contiguous term queues the versioned entitlement. The customer workspace
   distinguishes desired activation, failed/pending delivery and the gateway's
   acknowledged result. A disconnected gateway remains pending.
8. Use the same customer workspace for support, repair jobs and invoice history.
   Gateway status is cached and timestamped; opening a record launches no device
   probes. Customer-specific aggregate balances cover all its invoices even when
   the visible invoice/payment history has a documented row limit.

## Editing and commercial history

Catalog changes and archiving affect future selections. Existing service plan
snapshots and posted invoices retain their original terms. This release does
not bulk reprice existing subscriptions or automatically upgrade their speeds.
Existing services without a catalog snapshot are shown as custom services.

Customer contacts, stage labels, plans and work orders carry revisions. Saving
an outdated form returns a conflict; refresh and review the current record
before resubmitting. Planned-service and job creation use request IDs so a
connection retry does not create a second record. Reusing a request ID with
different details is rejected.

Closed jobs retain evidence and history. Reopening/amending terminal work
requires a reason. A started job's type or service cannot be changed until it
is reopened, preventing a completion request from dropping installation gates.
Work-order state changes through the older API use these same checks.

## Roles and branches

Owners/administrators manage catalog, customers and commercial labels centrally.
Technicians can read assigned branches and manage field work there; viewers
read assigned branches without writes. Submitted customer/service/gateway IDs
are checked against the selected branch, and a job's service must belong to
its linked customer. Customer views never return saved passwords, credential
ciphers, SNMP secrets, NAS secrets or gateway enrollment credentials.

An enrolled edge gateway cannot create authoritative central plans, customer
changes or field jobs through these screens. Its existing local coin sales,
subscriber enforcement and offline accounting continue independently. Offline
field-job editing is not included in this release.

## Recovery and rollout

The new tables and columns are additive and part of the normal PostgreSQL
backup. Keep the existing encryption keys and private TLS identity alongside
protected backups. Updating does not enroll existing customers in new policies
or create example prices, customers, invoices or payments on the server.

See [research and development sequence](ISP-RESEARCH-AND-BUILD.md) for the
source-backed design and remaining ticketing, incident-correlation, physical
circuit, payment-portal and model-specific provisioning workstreams.
