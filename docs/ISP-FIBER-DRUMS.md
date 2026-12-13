# Fiber drums and cable remnants

Kingslink tracks cable by usable length and origin drum, rather than treating a full drum as one indivisible serialized item. This workspace keeps warehouse pieces, job custody, installed cable, waste and accounting in the same branch ledger.

## Research translated into the workflow

| Established practice | Kingslink implementation |
| --- | --- |
| Cable manufacturers identify the physical drum and specify its cable length separately. | A company-unique drum ID, immutable received length/cost and receipt reference. |
| Reel/container identity and contained cable stock are distinct concepts. | One cable SKU is stocked in canonical millimeters; individual drums and cut pieces identify that stock. |
| Purchase and inventory units can differ, with explicit conversion. | Purchased drum count remains on the PO/bill; the receipt also records canonical stock_quantity in millimeters. |
| Internal custody transfer differs from material consumption. | Issue and Return change custody without expensing inventory. Installed length and Waste remove stock and post its cost. |
| Scrap is an explicit, traceable stock operation. | Waste requires a stated reason and remains in immutable history; it is not silently hidden in a balance adjustment. |

Primary sources:

- [Prysmian drum marking and handling guide](https://baltics.prysmian.com/sites/baltics.prysmian.com/files/2023-07/Prysmian-Group-Baltics_Drums_EN-2022.pdf): separate drum identification and product/length labels.
- [SAP batch-based packaging overview](https://help.sap.com/docs/SAP_S4HANA_ON-PREMISE/91b21005dded4984bcccf4a69ae1300c/a1cec353b677b44ce10000000a174cb4.html): distinguishes cable stock from reel packaging and full/empty reel counts.
- [Odoo units of measure](https://www.odoo.com/documentation/19.0/applications/inventory_and_mrp/inventory/product_management/configure/uom.html): stock is maintained in its inventory unit, with explicit purchase-unit conversion.
- [ERPNext stock entry](https://docs.frappe.io/erpnext/stock-entry): distinguishes receipt, internal transfer and material issue/consumption.
- [Odoo scrap inventory](https://www.odoo.com/documentation/19.0/applications/inventory_and_mrp/inventory/warehouses_storage/inventory_management/scrap_inventory.html): records unusable stock separately from usable inventory.

Millimeter storage, the specific cost allocation and the authorization rules below are Kingslink design choices, not claims that these products use the same implementation.

## Operator flow

1. Create a cable SKU in **Fiber drums → New cable SKU**. It uses unit mm internally; the operator enters meters with up to three decimal places.
2. Receive already-owned stock with **Opening drum** (owner only), or identify each drum on an approved supplier receipt. Enter its actual received length and total cable cost.
3. Open a drum and select one warehouse piece. **Issue** pins the cut length to the job's current active assignee by immutable login ID.
4. A manager records **Installed** length or **Waste** from that holding. Unused cable is **Returned** by its recorded holder or a manager.
5. Return creates a new warehouse remnant label. Mark that label on the physical piece. Separate remnants remain separate; the system never adds two short pieces together to promise one continuous run.

These records do not operate cable machinery, move stock physically, print automatically, configure network devices or change the server power state.

### Roles and custody

| Action | Owner | Admin | Technician |
| --- | --- | --- | --- |
| Manage cable SKU | Yes | Yes | No |
| Opening stock against equity | Yes | No | No |
| Receive approved supplier delivery | Yes | Yes | No |
| Issue to an assigned active branch login | Yes | Yes | No |
| Record installed length / waste | Yes | Yes | No |
| Return remaining holding | Any in branch | Any in branch | Own recorded custody only |
| View received costs and warehouse holdings | Yes | Yes | No |
| View own custody and movement evidence | Yes | Yes | Yes |

Job reassignment never transfers an existing holding to the new technician. Original holders can return unused cable even after a job is completed or cancelled, provided they still have branch access. Installed consumption is refused for cancelled jobs. Custodian login IDs and their historical name snapshots cannot be edited. Disabling a login does not erase its stock evidence.

Enrolled gateways are read-only. Cost and warehouse DTOs are omitted for technicians, including replay responses. The central shared login and branch authorization remain authoritative.

## Invariants and accounting

All API quantities are integer millimeters; all money is integer PHP centavos. Floating-point quantities, negative lengths and exponent notation are rejected.

For each drum:

received_mm = warehouse_mm + custody_mm + consumed_mm + waste_mm

Warehouse quantity equals the sum of remaining labeled warehouse pieces. Custody quantity equals remaining issued holdings. Each piece can only shrink; returns create a different piece with lineage.

For each drum-managed SKU:

- inventory on_hand = sum(warehouse_mm + custody_mm)
- inventory issued = sum(custody_mm)
- stock valued_quantity = inventory on_hand
- stock value_centavos = sum(drum remaining_cost_centavos)

A partial consumption receives floor(remaining_cost × consumed_length ÷ remaining_length) centavos. The final drain receives all residual cents. This conserves the received cost and avoids a positive remaining cable balance with zero value. Issue/Return do not change inventory asset value.

Opening posts Inventory asset / Opening equity. Supplier receipt valuation is part of the caller's one Inventory / Goods received not invoiced journal. Installed/Waste posts Materials consumed / Inventory asset. Closed-period validation rolls back both physical ledger and financial entries, including zero-cent partial usage.

Deferred database checks reconcile the drum, pieces, custody, ordinary inventory and valuation tables at commit. Direct balance tampering and generic inventory/stock actions cannot bypass the drum ledger. Events, received identity, original length/cost, piece lineage and custodian identity are immutable.

Job, item, drum and then source-piece/custody locks use a consistent order. Request UUIDs are actor-fenced and idempotent; optimistic drum revisions reject stale concurrent cuts.

## Integration contract

Initialize tools/isp-fiber-drums after inventory, ERP stock and purchasing. Route handle with the existing {db,json,readBody} context.

The dedicated component is:

window.VendoFiberDrums.open({ root, api, branch, branchName?, valid, onDone? })

It uses the shared authenticated API, guards every asynchronous response against branch/auth/navigation changes, and closes/clears on 403.

### API

All routes are under /api/admin/isp/ with the existing branch query parameter.

| Method / route | Body or query |
| --- | --- |
| GET fiber-drums | q, offset, limit 1–100; returns scoped drums, bounded item/job/assignee choices and permissions |
| GET fiber-drum-detail | id; returns warehouse pieces, permitted custody and latest movement evidence |
| POST fiber-drum-item-save | request_id, item_id?, expected_revision, sku, name, enabled, reorder_mm |
| POST fiber-drum-opening | request_id, item_id, expected_revision, reference, reason, date?, confirmed:true, drums:[{serial,length_mm,total_cost_centavos}] |
| POST fiber-drum-move | request_id, drum_id, expected_revision, kind, length_mm, reason, confirmed:true, source identifiers below |

Issue requires source_piece_id, work_order_id and custodian_user_id. Return and Installed/consume require custody_id. Waste selects exactly one source_piece_id or custody_id. The backend pins the original job/person for custody actions; clients cannot substitute them.

A returned created_piece contains its label and returned length so a technician can identify the new remnant without reading other warehouse holdings.

### Purchase receipt hook

Inside the existing receipt transaction, after inserting its receipt line:

receiveDrums(db, branch, {
  receipt_id: receiptLineUUID,
  item_id: cableSKU,
  drums: [{serial, length_mm, total_cost_centavos}, ...]
}, user)

This replaces generic inventory receive plus stock.addReceipt for that line. It verifies:

- Receipt line, PO item and branch agree.
- Sum of drum lengths equals coalesce(receipt_line.stock_quantity, receipt_line.quantity).
- Sum of individual received costs equals the receipt-line total.
- Drum IDs have not already been received elsewhere.

The hook records drum, piece, inventory movement and exact total valuation, but posts no financial journal. The purchasing caller keeps its one purchase_receipt Inventory/GRNI journal. Repeated identical hook calls do not add stock again; changed drum facts conflict.

Receipt quantity remains the purchased count (for example 2 drums). stock_quantity is the converted cable length (for example 4,000,000 mm for 2 × 2,000 m drums). Vendor bill matching continues to use purchased count and price per purchase unit.

stock.addReceiptTotal accepts canonical quantity up to 1e9 and an absolute total cost, allowing sub-cent cost per mm. Existing generic inventory quantity limits remain unchanged.

## Verification gates

| Gate | Evidence |
| --- | --- |
| Exact meter conversion and cost conservation | Unit tests plus final-cent native fixture |
| Receive/Issue/Installed/Return/Waste | Native PostgreSQL full quantity/custody/GL workflow |
| Real PO receipt-line contract | Actual PO submit/approve/receive with converted stock_quantity, one receipt journal and valuation event; partial vendor bill and payment still use drum count |
| No bypass / immutable audit | Generic-path refusals and direct SQL mutation rejection |
| No negative or duplicate allocation | Concurrent stale-cut and actor-fenced UUID retries |
| Technician privacy and reassignment | Own-custody native reads/return; other-user denial; read-only gateway checks |
| Usable phone/desktop forms | Browser journeys at 320/390/768/1600: review/back, retry, SKU/opening, issue/use/return/waste, readback and lifecycle clearing |
| Existing inventory regression safety | Existing native inventory and ERP purchasing suites |

Run with the explicitly supplied local test database only:

- node --test test/isp-fiber-drums.test.js
- node --test test/isp-inventory.test.js test/isp-erp-purchasing.test.js
- node test/isp-fiber-drums.browser.cjs

The supplied test schemas are randomly named and dropped after the native rehearsal. Browser fixtures are fictional. No production connection, deployment or physical action is part of these checks.

Drum lists are paginated. Detail exposes up to 200 current pieces/custodies and 100 recent events, with truncation flags. Older evidence is retained. SKU/job/assignee choices are bounded to 500; this slice does not add cross-branch stock transfer or automatic measured-length telemetry.
