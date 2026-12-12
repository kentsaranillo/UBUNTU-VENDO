# Purchasing and material costs

Use **Business → Purchasing** for suppliers, purchase orders, receiving, supplier bills, payments and material values. Item setup and physical Issue/Return remain in the existing Inventory workflow.

## Daily flow

1. Create a supplier and select existing inventory items on a draft purchase order. Enter whole quantities and unit prices in PHP centavos. A draft can be edited; submission freezes its item, price and supplier snapshots.
2. Submit, then approve the order. Approval does not increase stock or record a supplier debt.
3. Receive the actual quantities delivered. Partial deliveries are supported. Serialized items require one unique serial number per unit. Each receipt increases physical stock and records **Inventory asset / Goods received, awaiting supplier bill**.
4. Match the supplier bill to the receipt lines. The system checks the approved order price, delivered quantity and quantities already billed. It rejects price changes, unreceived quantities and duplicate supplier bill references. Posting transfers the matched amount from **Goods received, awaiting supplier bill** to **Accounts payable**.
5. Record payments against the bill. Partial payments are supported; the outstanding balance, bill revision and branch-wide payment reference prevent duplicate or excessive payments. A payment debits **Accounts payable** and credits the selected enabled company cash or bank account. Owners can add company bank accounts in Accounting; disabled and non-cash accounts cannot pay suppliers. This records a payment; it does not send money.

Receipts, supplier bills, payments and stock value events are immutable. Purchase orders with receipts cannot be cancelled. Repeated successful requests return their original result; changing their details, operation or actor conflicts. An HTTP timeout should be retried with the same request UUID and unchanged body.

Paper invoice dates are separate from the accounting posting date. The API accepts an optional supplier-bill `posting_date`; it defaults to today. Closed accounting periods and future posting dates are rejected, with all inventory and accounting changes rolled back together.

## Material values and field usage

Existing stock and manual unpriced receipts show an explicit **unvalued quantity**. The system never guesses their historical cost. An authorized operator can enter an opening unit cost for the currently unvalued quantity; this posts **Inventory asset / Opening balances** and leaves physical quantity unchanged.

Purchase receipts add their approved cost to the item's moving average. Issue and Return only transfer custody and create no journal entry: `on_hand` includes stock held by technicians. Record **Consume materials** when materials are actually installed or used. Select either available warehouse stock or a work order holding issued materials. Consumption reduces owned stock; consuming issued stock also reduces the issued quantity. Consumed materials cannot subsequently be returned as unused stock.

Consumption posts **Materials consumed / Inventory asset** at the current average cost. Centavo rounding remains with the remaining stock and is consumed with the final quantity. Fully unvalued legacy adjustments remain unvalued; reductions of mixed valued/unvalued inventory require an opening valuation first. Existing adjustments of fully valued stock also post the corresponding material expense, keeping the Inventory asset account aligned with the stock value ledger.

Serialized consumption retires the selected serial from available inventory while retaining its purchase, custody and usage history. It performs no ONU provisioning or equipment command.

## Data and controls

Supplier, item, work order, order, receipt, bill and payment must belong to the same branch. Only the central server accepts writes. Supplier, purchasing, cost reports and costed consumption require owner/admin access. Scoped technicians retain the existing quantity-only Inventory Issue/Return workflow. Every mutation uses an actor/type/request UUID fence and optimistic document or item revisions. Multi-item receipts lock items in UUID order and post their inventory and balanced journal in one PostgreSQL transaction.

Purchase order, receipt and supplier-bill details include frozen supplier and item descriptions for printing. Renaming directory entries does not rewrite posted documents. Amounts exclude tax, discount and currency conversions; this workflow matches the approved unit prices exactly.

API operations are bounded to 100 order/bill/receipt lines, 100 serialized units per receipt, 200 partial receipts and 1,000 receipt lines per order. Lists show up to 200 recent business documents and 500 catalog items; the response marks truncation. Use additional orders for larger procurement batches.

## Verification

`test/isp-erp-purchasing.test.js` uses fake suppliers and stock, a random disposable PostgreSQL schema, and no external service. It verifies concurrent retries, branch and actor fences, partial serialized receiving with complete rollback, three-way matching, partial payments and overpayment races, opening and average-cost valuation, issued-stock usage, immutable printable snapshots, balanced GL reconciliation, closed-period rollback and read-only managed edges. The existing inventory test remains a regression check for custody and serial behavior.
