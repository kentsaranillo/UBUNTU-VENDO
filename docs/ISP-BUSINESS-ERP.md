> Legacy Vendo workspace reference. The active ISP ERP is now a separate ERPNext application. See [current ISP modules](../integrations/erpnext/MODULES.md) and [development hosting](../deploy/erpnext/README.md). Existing Vendo behavior remains independent.

# One ISP ERP

The ISP dashboard uses one staff login, branch access model and PostgreSQL database for customer service, network operations and the business office. Open **Business** for Purchasing, Expenses, Accounting and Staff. Customer collections remain in Billing. Field installation and support remain in Operations.

## Daily work

| Task | Flow | Recorded result |
|---|---|---|
| Connect a subscriber | Add customer → choose prepaid/postpaid plan → installation → billing → payment → gateway acknowledgment | The same customer and service link billing, fiber, ONU and access evidence |
| Buy materials | Supplier → purchase order → approval → partial or full receipt → matched supplier bill → payment | Received stock, goods awaiting billing, supplier balance and payment history |
| Use materials | Receive → issue to a work order → return unused stock or consume used stock | Quantity custody stays separate from cost recognition |
| Reimburse staff | Expense draft → submit → review → approve → partial or full reimbursement | Immutable approval and payment evidence with the remaining payable |
| Manage a team | Link an existing staff login → attendance → reviewed corrections → leave request and decision | No second authentication account or duplicate technician identity |
| Pay staff | Pay-period terms → prepare and review → approve → record salary payment and deduction remittance → payslip | Gross salary expense, separate liabilities, immutable payslips and settled balances |
| Check the books | Source documents → balanced journal → trial balance / income statement / balance sheet / cash reconciliation | Posted entries stay immutable; corrections append new evidence |

```mermaid
flowchart LR
  Customer --> Installation --> Billing --> Collections --> Gateway
  Staff --> Installation
  Supplier --> PurchaseOrder --> Receipt --> Inventory --> Installation
  Receipt --> SupplierBill --> SupplierPayment
  Staff --> Expense --> Approval --> Reimbursement
  Staff --> Payroll --> SalaryPayment
  Payroll --> DeductionRemittance
  Billing --> Ledger
  Collections --> Ledger
  Receipt --> Ledger
  SupplierBill --> Ledger
  SupplierPayment --> Ledger
  Reimbursement --> Ledger
  Payroll --> Ledger
  SalaryPayment --> Ledger
  DeductionRemittance --> Ledger
  Ledger --> Reports
  BankStatement --> Reconciliation
  Ledger --> Reconciliation
```

## Accounting design

Existing customer billing keeps its original immutable `isp_journal` records. The accounting read model combines those records with the new business journal; it does not copy historical invoices or receipts into a second ledger. Each existing two-account entry becomes two report lines.

New entries use integer PHP centavos and balanced debit/credit lines. Database constraints enforce balance at transaction commit. Posted headers and lines reject edits, deletion and later line insertion. Source identifiers and stable request UUIDs prevent duplicate financial effects after retries. Journal posting and period closure share a branch lock, with an explicit posting date in Asia/Manila.

Supplier receipt debits inventory and credits goods received awaiting billing. The matched supplier bill transfers that liability into accounts payable. Payment settles the payable against the selected clearing or bank account. Stock uses average cost; legacy or manually received unpriced stock remains explicitly unvalued until an opening valuation is recorded. Issuing and returning stock change custody, while consumption recognizes its cost.

Expense approval records an operating expense and staff payable, or records the company-paid expense against its clearing account. Reimbursements settle only the remaining approved balance. A claimant cannot approve their own expense through an ordinary administrator account; an owner exception needs an explicit reason.

Owners can configure the shared company chart, including additional assets, expense categories and cash or bank accounts. Account codes, classifications and cash-account status remain fixed after creation; names and custom-account availability can be updated with revision checks. Disabled accounts remain visible in historical reports and cannot receive new postings.

Manual journal entries cannot bypass customer, purchasing, inventory or staff payable control accounts. Generic reversal applies only to manual journals. A matched bank entry must be unmatched before it can be reversed. Statement import creates external reconciliation evidence; it never creates a payment or changes the ledger automatically.

Trial balance and balance sheet are as of the selected end date. Income statement and detailed ledger use the selected date range. Closing a completed accounting day prevents backdated postings; normal current-day billing remains available.

## Authorization and operating boundaries

Business mutations belong on the central controller. Branch gateways retain their existing local subscriber behavior. Owners and administrators manage purchasing and accounting. A linked technician sees their own staff, attendance, leave and expense records. Hiding a tab does not replace API authorization. All new writes use the existing identity and branch checks.

Recorded payments are office bookkeeping confirmations, not bank transfers. Payroll adds reviewed pay terms, salary runs, deductions, payments and printable payslips under Staff; see [Payroll](ISP-PAYROLL.md). Statutory tax and contribution calculations require company-reviewed configured deductions. Reports reflect entered operational records and opening valuations. Hardware provisioning, internet access and physical stock delivery still require their respective recorded evidence.

## Code ownership and validation

- `tools/isp-erp-core.js`: requests, permissions, periods and immutable balanced posting.
- `tools/isp-erp-finance.js`: combined ledger, reports, manual journals, closing and cash reconciliation.
- `tools/isp-erp-purchasing.js` and `tools/isp-erp-stock.js`: supplier-to-payment workflow and inventory valuation.
- `tools/isp-erp-staff.js` and `tools/isp-erp-expenses.js`: existing-login staff operations and expenses.
- `tools/isp-erp-payroll.js`: reviewed pay terms, payroll snapshots, salary payments, deduction remittances and controlled voids.
- `public/isp-business.js`: compact dashboard workspace with a scoped request lifecycle.

Tests use isolated PostgreSQL schemas, fictional records and the actual HTTP application. No test pays a supplier, transfers money, changes a live subscriber or operates equipment.

The purchasing and ledger boundaries follow the documented [ERPNext purchase cycle](https://docs.frappe.io/erpnext/purchase-cycle-ledger-impact) and [balanced accounting entries](https://docs.frappe.io/erpnext/accounting-entries). The implementation preserves this project's existing billing behavior.
