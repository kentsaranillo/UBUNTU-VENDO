# Kingslink ISP ERPNext modules

ERPNext is the ISP business system. Vendo stays an independent application on the
same development host. The ISP application does not mount Vendo data, credentials
or its database, and never runs privileged network commands on this shared host.

Use the six groups in the native left sidebar, with related pages underneath.
They keep
invoices, devices, fiber, stock, staff and payroll inside the Kingslink ISP
navigation when their native lists or forms open. Existing custom links and
filtered views survive menu upgrades; record permissions remain authoritative.

| Menu | Daily work | Native source of truth |
| --- | --- | --- |
| Customers | Add subscriber, select plan, edit contacts, view balance, Pay | Customer, ISP Subscription, Sales Invoice, Payment Entry |
| Billing | Prepaid/postpaid cycles, invoices, receipts, online-payment routes | Sales Invoice, Payment Entry, GL Entry, ISP Billing Period |
| Network | Gateway state, OLT/ONU records, profiles, monitoring, reviewed ACS tasks | ISP Gateway, ISP OLT, ISP ONU, ISP Network Action |
| Operations | Install/repair jobs, technician assignment, support, fiber ports | ISP Work Order, native Issue, ISP Fiber Node/Connection |
| Business | Purchasing, stock, assets, expenses, staff, payroll | ERPNext buying/stock/accounting and HRMS |
| Settings | Company, branches, permissions, payment routes, network adapters | Native Company and explicit ISP settings |

## Customer to collection

1. Add subscriber with a current plan, branch and gateway. Select prepaid or
   postpaid. PPPoE credentials can be generated or entered; IPoE requires a MAC.
   A new subscriber gets one open installation job automatically. Retried saves
   return their original job. Historical records keep their original workflow.
2. Record installation in its work order. Completion requires evidence and the
   current subscription configuration revision. The installation action creates
   the native period invoice exactly once when its start date is reached.
3. Open Pay from the customer directory. This prepares a native payment draft;
   reviewing a draft does not grant access. Submit the actual receipt after
   confirming funds. Native allocations and accounting remain authoritative.
4. Prepaid access requires a fully settled invoice. Postpaid has its contractual
   due/grace window; older overdue debt still blocks access. Payment cancellation
   revokes eligibility. Owner holds and closed services continue to block access.
5. The signed adapter receives a versioned finite grant. Queued, accepted,
   observed and stale results are distinct. A software acknowledgement is not
   proof that a physical ONU or Internet session is working.

Owner **Close service** stops that contract's future billing and eligibility,
cancels unfinished installation jobs, and retains invoices, payments, debt and
the ledger. It does not refund money or delete the customer. Paying an old debt
or releasing a hold cannot reopen a closed contract.

Directory search and pagination are server-side. Unpaid/overdue filters use
submitted invoice balances. Active means desired service eligibility; the UI
must not relabel it as verified online status.

## Field operations and fiber

Create an installation or repair job for the same subscription. Assign an enabled
staff user, schedule, start and complete it, or cancel it with a reason. Actions
use immutable UUIDs, revision checks and branch locks. Replaying a successful
installation returns its original invoice rather than enrolling another cycle.

Record the fiber tree as OLT -> PON -> FDT -> NAP; customer connections reserve a
specific NAP port, with optional pole/drop coordinates and native serial number.
A recorded connection is an operations record, not measured optical evidence.
Release a port before reassigning it. A work-material line links a native stock
movement, serial number or asset and does not invent a stock deduction.

Support uses native Issue records linked to the customer/subscription and branch.
Replies, resolve and reopen are scoped and audited. No email is sent by these
custom actions without separately configuring and authorizing delivery.

## Monitoring and ACS

Create an adapter and exact model profile before binding an ONU. Adapters start
paused; profiles start unqualified. Manufacturer/model/firmware and explicit
parameter paths/capabilities must match. Generic OLT monitoring is a cached/manual
record; it does not claim universal HSGQ, VSOL, Huawei, ZTE or FiberHome OIDs.

A configured GenieACS NBI adapter uses authenticated private HTTPS with certificate
verification, no redirects/environment proxies, and bounded response/time limits.
Controls are queued and audited before dispatch. An uncertain request is not
reposted automatically. A task disappearing is not success; read-back or fresh
boot evidence is required. Wi-Fi credentials stay encrypted and out of normal
DTOs and logs. Device firmware updates require separately qualified models and
firmware; no arbitrary image is flashed by this development release.

## Purchasing and inventory

Use native Supplier -> Purchase Order -> Purchase Receipt -> Purchase Invoice ->
Payment Entry. Native Stock Ledger and General Ledger record receipt, valuation,
issue and payment. Use Material Issue/Transfer for field materials and link the
submitted movement to a work order. Use native Asset/Serial No records for devices.
Do not create a second balance or journal in an ISP-specific table.

Business documents can carry an immutable ISP Branch tag. Source-linked native
receipts, invoices, salary slips and expenses must keep the same branch. Branch
cost centers and PHP cash/bank collection accounts are optional explicit mappings.

## Staff and payroll

Use native Employee, Salary Component, Salary Structure and Salary Structure
Assignment. HRMS calls twice-monthly payroll **Bimonthly**: days 1-15 and 16-last
day. It differs from Fortnightly (14-day periods). Configure salary components as
fixed amounts or formulas and map expense/liability accounts before approval.
The pinned HRMS uses the Salary Component account table's **Account** field,
requires a **Payable** payroll account, and requires a submitted **Holiday List
Assignment** covering the employee's period. Serialized equipment separately
requires the owner's native Stock Settings serial/batch feature to be enabled;
the ISP installer does not silently change that policy.

Generate Payroll Entry -> draft Salary Slips -> review -> submit -> native accrual
Journal Entry -> native bank/cash payment Journal Entry. Print the Salary Slip.
Deductions must post to their liability accounts; net pay posts to payroll payable.
A formula is configuration, not statutory compliance: country contribution/tax
rules need their own reviewed effective dates and rates.

The editable **Kingslink Payslip** prints complete earnings, deductions and
employer-contribution rows with gross, deduction and net totals. It preserves
existing operator formats/defaults and never labels an accrual journal as proof
of salary payment. Internal UUID fields stay out of the ordinary customer and
invoice forms.

The branch payroll selector filters the native employee result before returning
it. Cross-branch employees cannot enter a tagged payroll run. ISP roles do not
implicitly grant payroll, HR, purchasing or accounting access: native roles and
permissions remain required. Native untagged company records keep native access
rules; the development build does not migrate or reassign them.

## Payment provider configuration

PayMongo hosted checkout uses an explicit branch route and native PHP collection
account. Keys are encrypted; routes start disabled. Enable only after configuring
its actual public HTTPS callback/domain and merchant credentials. Browser returns
are never payment proof. A verified signed webhook, provider-side verification,
exact resource/mode/currency/amount match and native invoice balance are required
before a native Payment Entry can be posted. Ambiguous external calls remain for
review instead of being blindly retried. Test-mode payments can affect only an
explicitly marked test site. No commercial payment is made by the test fixtures.

Finance can issue a private invoice link from its native invoice. The customer
opens **/isp-pay** without a staff login; its secret stays in the URL fragment
and is sent only in protected POST bodies. The page shows that invoice's current
balance and offers checkout only when the configured branch route and amount
qualify. Page load and browser returns never create receipts. Expired/revoked
links stop future portal use; an already issued provider session remains an
independent resource and any verified funds still need reconciliation.

Uncertain requests stay blocked pending explicit Finance reconciliation. A
strictly proven rejected attempt with no provider session, funds or events can
be closed locally with an audit reason; only a new deliberate click can start a
replacement. Neither action invents a provider cancellation or payment.

## Development acceptance

| Gate | Check | Pass condition |
| --- | --- | --- |
| Separation | Before/after Vendo service/version checks | No Vendo records, service PIDs or configuration changed |
| Native schema | Migrate pinned ERPNext/HRMS/Nexus/custom app | Metadata installs without manual SQL fixes |
| Permissions | Branch API/document/list tests | Other branches and secrets denied; native HR grants required |
| Billing | Prepaid and postpaid native tests | Exact invoice/payment/GL, overdue, cancel and reconnect |
| Operations | Install/repair/fiber/support tests | Valid transitions, immutable replay, revision and port conflicts |
| Network | Transport/queue/privacy/read-back tests | No false success, no external calls by fixtures |
| Business | Native purchasing/stock and twice-monthly payroll tests | Native ledgers balance, payslips render, rollback fixtures |
| GUI | Desktop/mobile forms and six groups | Direct actions, no page overflow, keyboard and accessible names |
| Recovery | Coordinated isolated backup restore | Original data/keys preserved, clone workers never start |

Server evidence and rendered captures are recorded outside Git. Full physical
provisioning, customer Internet access, arbitrary vendor/model support, commercial
settlement and production-scale load are separate qualification gates.

References: [HRMS payroll](https://docs.frappe.io/hr/how-to-process-payroll-in-frappehr),
[PayMongo hosted checkout](https://docs.paymongo.com/docs/payment-channels-hosted-checkout),
[PayMongo webhook events](https://docs.paymongo.com/docs/developer-tools-webhooks-events).
