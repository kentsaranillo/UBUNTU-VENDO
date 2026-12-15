# ISP ERPNext 0.2.0 · Customers to collections and operations

15 December 2026

The ISP ERP now has six main groups: **Customers, Billing, Network, Operations,
Business and Settings**. Direct row actions and native ERPNext forms keep daily
work in one Desk, with Nexus styling. Vendo remains a separate running system;
its records, database, credentials and services are preserved.

Add subscriber selects the plan, branch, gateway, prepaid/postpaid policy and
PPPoE/IPoE identity in one form. It creates one installation job automatically.
Schedule, start and complete that job to start native billing. Retried actions
return their original result. Pay opens a native receipt draft for review;
only a submitted, valid payment allocation grants prepaid eligibility. Postpaid
overdue debt, cancelled receipts, owner holds and closed contracts deny access.
The customer directory supports server search, pagination and billing filters.

Operations includes installation and repair jobs, technician assignment, native
support tickets, stock movement references and an OLT → PON → FDT → NAP fiber
tree with reserved customer ports. Closing a service retains its customer,
invoices, receipts and accounting history while stopping future billing and
eligibility. It does not refund funds or erase debt.

Business uses ERPNext purchasing, stock, assets, expenses and double-entry
accounting, plus HRMS staff and payroll. Branch tags follow source documents and
cannot be reassigned after creation. HRMS Bimonthly payroll covers 1–15 and
16–month-end, with configurable salary components and deductions. The editable
Kingslink Payslip prints all earnings and deductions with gross, deductions and
net totals using local fonts, while preserving operator print-format changes.

Finance can issue a private invoice payment link from a native invoice. Customers
can open its minimal payment page without a staff login. Branch PayMongo routes
start disabled; real merchant credentials, collection account and a public HTTPS
callback are required to enable checkout. Browser returns never confirm payment.
Signed events and provider verification must match the invoice, amount and mode
before a native receipt is posted. Ambiguous requests stay for review. Rejected
attempts can be closed only with proven no-payment evidence and an audit reason.

Network records and model profiles separate cached observations from queued,
accepted and verified outcomes. Configured private HTTPS GenieACS adapters use
exact model identity, bounded requests and reviewed capabilities. The system
does not guess vendor OIDs, replay uncertain commands or label an unknown ONU
as online. Physical provisioning still requires the actual model and firmware
to be qualified.

Coordinated development recovery retains exact application/database images,
both databases, files, original keys and matching recovery tools. Its isolated
restore proof compares native records and critical child tables, ledger totals,
sequences, encrypted payloads, payment-link hashes and private payslip bytes.
Restored application workers remain stopped.

These inspected headless Edge captures use fictional development records.
Phone-sized captures are browser checks, not tests on a physical phone.

**Start — previous ERPNext dashboard, before task grouping:**

![Previous ERPNext dashboard](../screenshots/isp-v0450/dashboard-desktop.png)

**Key step — completed automatic installation job:**

![Installation work order in the Operations group](../screenshots/isp-erpnext-020/installation-completed.png)

**Result — native twice-monthly payroll, printable on one A4 page:**

![Native Kingslink Payslip with earnings, deductions and net pay](../screenshots/isp-erpnext-020/payslip.png)

The release is qualified on the isolated development server. Native tests cover
prepaid/postpaid invoicing, overdue eligibility, full/partial payment,
cancellation/reconnection, branch permissions, work/fiber/support actions,
network commands, native business boundaries, provider fixtures and payment-link
controls. Persistent fictional purchasing, stock and twice-monthly payroll flows
also use real native ledgers. No merchant charge, real salary transfer, live
router change or physical ONU Internet test is performed by those fixtures.

Use the [module and workflow guide](../../integrations/erpnext/MODULES.md) and
[development setup and recovery guide](../../deploy/erpnext/README.md). Production
capacity, actual ONU provisioning and Internet access, real payment settlement,
statutory payroll rules and an accounting cutover remain separate qualification
gates. This release does not migrate existing Vendo or legacy business records.
