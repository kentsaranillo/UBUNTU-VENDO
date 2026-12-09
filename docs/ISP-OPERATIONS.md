# Central ISP workspace — first implementation

Open **Admin → ISP platform**. The central workspace runs beside the existing
gateway on the first server. Existing coin portals, paid sessions, DHCP, PPPoE,
IPoE, WAN workers and shaping retain their local operation.

## Available now

- Branches with stable UUIDs, area labels and explicit staff assignments.
- Customer and service inventory, including multiple services per customer.
- Posted PHP invoices, partial/manual payments, outstanding/overdue totals and
  an immutable debit/credit journal. Monetary values are integer centavos.
- Gateway enrollment with a credential displayed once, hashed credential
  storage, revocation, heartbeat freshness and cached subscriber/WAN telemetry.
- Durable receipt outbox captured in the same PostgreSQL transaction as a new
  sale. Central ingestion deduplicates event IDs and per-gateway sequences.
- FTTH asset inventory, coordinates, unique port/core assignments, downstream
  loop rejection, editable asset records and explicit port release.
- Pole survey printing: pole code, municipality, barangay, cable type, total
  attachments, cooperative acknowledgement, remarks and coordinates.
- Installation/repair work orders and branch audit history.
- HSGQ and VSOL inventory profiles with an operator-supplied model field.

The initial `MAIN` branch and this server's gateway are created once. No
customers, invoices, payments, OLT readings or historical sales are invented.
Customer billing records are branch-owned in this first implementation.

## Staff access

Owners and administrators can manage every branch. Create other administrator
users under the existing team-access screen, then assign them using
**ISP platform → Branches & access → Assign staff**. Technicians can manage
assigned branches' fiber inventory and work orders; viewers cannot write.
Sellers and collectors keep their existing dedicated functions and cannot
access this new workspace. Assignments apply to ISP endpoints; existing local
gateway module permissions retain their current behavior.

## Billing rules

Invoice and payment references are unique within a branch. Repeating an
identical request returns the original record. Reusing a reference with changed
details fails. Concurrent payment requests lock the invoice before allocation;
the total cannot exceed its balance. Posted payments and journal records
cannot be changed or deleted through ordinary database DML.

GCash/Maya selections in this workspace are **manual verified receipts**. They
do not start a PayMongo checkout or verify a webhook. Existing vendo voucher
checkout remains separate. Do not record funds until actually confirmed.

This build does not yet provide recurring invoice jobs, taxes, credit notes,
refunds, consolidated cross-branch customer invoices or payment-triggered
subscriber provisioning. Service inventory stays `planned`; paid invoice state
does not assert that a gateway activated a subscriber.

## Enroll another gateway

1. Create its branch, select that branch, then choose **NMS → Enroll gateway**.
2. Save the returned node ID and token. Only its hash is stored centrally;
   use **Rotate token** if the credential is lost. Rotation keeps the same node ID and receipt identity.
3. Install this release on the independent branch gateway. Add these root-only
   environment entries to `/etc/debian-vendoos/vendo.env`:

   ```ini
   ISP_CENTRAL_URL=https://central-private-host/api/gateway/sync
   ISP_GATEWAY_TOKEN=credential-displayed-at-enrollment
   ```

4. Restart that branch's `debian-vendoos` app during its maintenance window.
   It sends batches of at most 100 new receipt events and cached telemetry
   every ten seconds. The configured destination must use HTTPS, except for
   loopback-only testing. Redirects are rejected; requests time out after eight
   seconds. No PostgreSQL port needs to be exposed.

The current server needs no remote URL or token: it imports its local outbox
and telemetry through the same ingestion code. Once a remote destination is
configured, the gateway leaves pending events in its outbox until that central
server acknowledges them. If connectivity fails, sale commits and local paid
access remain local. Delivery retries after connectivity returns. Keep a
gateway pinned to its original enrollment; use **Rotate token** for credential
replacement rather than creating a new gateway. This first version has no
automated reassignment or historical receipt backfill.

## Monitoring and vendor limits

Gateway heartbeat, source measurement freshness and interface quality are
different states. A reporting gateway can have stale subscriber/WAN samples.
The GUI reads cached values and never runs network probes itself.

HSGQ/VSOL labels accept any model as inventory. This does **not** establish that
every model has the same SNMP OIDs or provisioning commands. Direct OLT polling,
optical levels, ONU discovery and write provisioning are not implemented by
these generic profiles. They require verified model/firmware adapters and a
test device. No OLT write commands are issued by this release.

## Data and recovery

All `isp_*` records are in the existing PostgreSQL database and included in its
database backups. The remote gateway token remains in that gateway's root-only
environment file and must be retained separately when replacing the server.
Receipt imports are a separate reporting stream, never a second subscription
payment. Local sale IDs are qualified by stable gateway IDs.

Large tables display the latest 1,000 records, asset inventory up to 2,000 and
port assignments up to 3,000 per branch. Outstanding/overdue and imported-sale
totals are database aggregates over all records. This initial workspace needs
pagination before larger inventories are managed from the GUI.

See [the full architecture and remaining rollout](CENTRAL-ISP-PLATFORM.md) and
[the independent-gateway acceptance rules](FEATURE-ROADMAP.md). Central RADIUS,
shared roaming reservations, command reconciliation, remote provisioning,
automated billing and full model-specific NMS remain future stages.
