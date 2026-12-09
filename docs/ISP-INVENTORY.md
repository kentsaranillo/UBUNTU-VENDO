# ISP branch inventory

One central-owned stock pool per branch. Inventory records installation materials and serialized devices; issuing material has no billing, invoice, payment, or customer-access effect. Managed edge gateways can read authorized branch data but cannot change inventory.

## HTTP API

The parent ISP dispatcher supplies an authenticated user and a scoped branch. All routes use `/api/admin/isp/<route>?branch=<branch UUID>`. Existing session and CSRF protection applies.

- `GET inventory` returns `{items,units,movements,summary,limit:200,permissions:{manage,issue,adjust}}`.
- `POST inventory-item` returns `{item}`. Owner/admin only. Body: `{id?,expected_revision,sku,name,unit,serialized,reorder_level,enabled}`. Creation uses `expected_revision:0`; edits require the current revision. SKU is trimmed uppercase and unique within the branch. Unit and serial tracking cannot change after the first movement. Archive with `enabled:false`; historical movements remain intact.
- `POST inventory-move` returns `{movement,replayed}`. Body: `{request_id,item_id,kind,quantity,serial?,work_order_id?,reason?,direction?}`. `request_id` is a client-generated UUID reused for retries of the same operation. Altering its normalized payload returns HTTP 409. Unknown movement fields are rejected.

Movement kinds:

| Kind | Role | Required details | Effect |
|---|---|---|---|
| `receive` | Owner/admin | Positive quantity, serial when tracked | Increase owned stock |
| `issue` | Owner/admin/technician | Same-branch open/in-progress work order | Move available stock into job custody |
| `return` | Owner/admin/technician | Original same-branch work order | Release outstanding job custody |
| `adjust` | Owner only | `direction:in` or `out`, nonempty reason | Correct owned stock without changing job custody |

Quantity is an integer from 1 through 1,000,000. Serialized movements require quantity 1 and a serial; bulk movements forbid serials. Issue/return require `work_order_id`; receive/adjust forbid it. Archived items cannot receive new stock or be issued, but returns and owner adjustments remain available. Cancelled/completed jobs permit returns but cannot receive new issues.

## Public response fields

Items: `{id,branch_id,sku,name,unit,serialized,reorder_level,enabled,revision,on_hand,issued,available,created_at,updated_at}`. `on_hand` means all branch-owned stock including units issued to jobs; `available=on_hand-issued` is the warehouse balance. Reorder warnings compare enabled items' available balance against their reorder level. Stock changes increment the item revision, so an editor must refresh after stock activity.

Units: `{id,item_id,serial,state,work_order_id}`. Public state is `available` or `issued`. Serial identifiers are trimmed, Unicode NFKC-normalized, and uppercased, with global uniqueness across branches and items. Removing an available serialized unit by adjustment retains a private retired tombstone; its serial cannot be silently reused. Returns must match the exact job holding the serial.

Movements: `{id,branch_id,item_id,kind,quantity,direction,serial,work_order_id,reason,actor,created_at}`. Summary: `{items,available,issued,low_stock}`. Aggregate quantities span different units and should be treated as counts for overview purposes; item-level balances retain the meaningful unit.

All three lists are bounded at 200 records. Items/units sort by SKU/serial; movements show the latest 200. Summary is computed over the whole authorized branch, independently of list limits. Large warehouses will need pagination before operational use beyond these selection limits. There are no transfers, purchase orders, reservations, valuations, or automatic invoice charges in this first version.

## Consistency and audit

`isp_inventory_items` stores row-locked derived balances; `isp_inventory_movements` is an immutable ledger with actor, reason, request identity, and normalized-payload fingerprint. The database prevents movement update/delete. Same-branch composite foreign keys bind items and jobs. Returns cannot exceed an item's outstanding quantity for that job. All item, unit, balance, movement and audit writes share one transaction. Work-order locks precede item locks so cancellation and issue cannot race; concurrent requests for the final units can succeed only once. Corrections use new adjustment movements.

Tables are initialized under a schema-specific transaction advisory lock. Exports: `initialize(db)`, `handle(context,req,res,method,route,branch,user)`, `list(db,branch,user)`, `saveItem(db,branch,body,user)`, `move(db,branch,body,user)`. Initialize after the core ISP/work-order schema; register the handler under the existing authenticated ISP API. No daemon or external hardware integration is needed.

## Verification

`node --test test/isp-inventory.test.js` runs input checks. Set `TEST_DATABASE_URL` to a disposable PostgreSQL test database to enable the native integration suite. It creates a random private schema and drops that schema afterward. It checks optimistic edits, retry deduplication, concurrent last-stock allocation, insufficient-stock rollback, job custody, cancelled returns, role/branch isolation, normalized global serials, retired serial reuse, immutable movement records, and edge read-only enforcement. Never point tests at a production data schema.
