# Kingslink operating model

Kingslink is one company with multiple branches and payment accounts. The chart of accounts is shared. Invoices, receipts, stock, payroll, service records and journal lines carry their branch. Owners and company administrators manage all branches; assigned operational roles use their existing branch access. This is not independent-company SaaS tenancy or separate legal accounting books.

## Daily work

| Task | Where | Outcome |
| --- | --- | --- |
| Add a subscriber | Customers → Add client | Select plan and prepaid/postpaid terms; generate or enter the subscriber account |
| Complete installation | Operations → Work orders | Review installation evidence; automatic billing begins after completion |
| Collect money | Customers → Pay, or Billing | Confirm received funds; eligible access reconciliation runs automatically |
| Check access | Customer connection → Network | Distinguish saved intent, gateway application, live session and device evidence |
| Check fiber/CPE | Network → OLT / TR-069 / Fiber | Review cached monitoring and controlled device actions in the same dashboard |
| Buy or issue materials | Business → Purchasing | Order, receive, bill, pay and track stock through the existing ledger |
| Pay employees | Business → Staff → Payroll | Prepare, submit, approve, pay and print payslips; employer contributions remain separate |

## Reviewed setup

- Billing → Policy & settings contains the plan terms and advanced company tax/reminder controls. Price, due date, grace period and billing type are separate, visible decisions.
- Billing → Payment gateway contains branch override/company default credentials and version-specific callbacks. Existing legacy PayMongo checkout stays available until a reviewed route is activated.
- Settings → RouterOS adapters links an external gateway to a reviewed RouterOS identity. The existing Ubuntu gateway retains its native subscriber and RADIUS path.
- Business → Staff → Workforce contains reviewed employee identity, effective pay terms, optional statutory policy, approved overtime, completed-job incentives, attendance and employer remittances. Manual payroll remains manual by default.

## Control boundaries

Money and device actions have durable request IDs, revision checks and audit evidence. An HTTP success or a queued provider job is not treated as confirmed payment, active internet or applied configuration. Ambiguous external results remain uncertain until verified; they are not automatically repeated.

Notification delivery uses a custom reviewed HTTPS relay contract. It does not pretend to contain direct SMS, email or Messenger provider accounts. The company supplies and qualifies that relay, obtains contact consent, and explicitly enables its cadence. No real messages are sent by the test suite.

OLT, ONU and router qualification remains specific to actual model, firmware and management path. Generic monitoring profiles do not prove safe zero-touch provisioning. LAN disabling, unqualified vendor provisioning, physical internet tests and firmware canaries remain gated on real equipment evidence. The earlier deferred actual-ONU test is still deferred.

Tax and statutory payroll tables are optional, effective-dated inputs for reviewed calculations. The platform does not claim government certification, tax filing or automatic bank payroll transfer. New integrations start disabled so installing the software does not change sold customer terms, send messages, move funds or provision equipment.
