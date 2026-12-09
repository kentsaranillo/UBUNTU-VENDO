# ISP network, FTTH and field-work research

Reviewed 2026-12-09 against VendoOS commit `30b25d8` (`v0.13.1`). Sources below
are the vendors' official documentation. This is workflow research and a
repository comparison, not a claim that an undocumented OLT command works.

## What the established products actually connect

### SmartOLT: prepare an installation, then verify the physical ONU

Its authorization workflow starts with an OLT/PON-scoped list of detected,
unconfigured ONUs. The operator identifies the serial number, reviews its
reported location/type and available positions, then supplies authorization
settings. Authorization is a separate hardware action, followed by checking
the resulting ONU state. Auto-learning behavior differs by vendor and port
configuration; an empty unconfigured list is not proof that no ONU is attached.
[Authorize an ONU](https://howto.smartolt.com/onu-authorization.html)

The separate later-authorization flow lets the office record intended ONU
settings before an installer connects the device. That preparatory record
sends nothing to the OLT; actual authorization follows detection.
[Add an ONU for later authorization](https://howto.smartolt.com/add-onu-later.html)

For ongoing support, the ONU page combines identification, observed status,
optical readings, VLAN/WAN settings and history. Hardware operations have
different service consequences; reconfiguration must not be presented as a
harmless database edit.
[Manage an authorized ONU](https://howto.smartolt.com/manage-onu.html)

**Transfer to VendoOS:** keep planned service, physical installation acceptance,
paid entitlement, requested access change and observed gateway application as
separate states. Record serial/PON/port association without inventing discovery
or authorization support for HSGQ/VSOL firmware.

### UISP: business service and network endpoint are different entities

UISP's network module represents physical topology: sites, devices, subscribers
and gateways. CRM represents people/companies and their services. A client may
have several services at different locations; a service is an individual
connection and invoice item. Network subscribers can be paired with those
services for business-controlled shaping and suspension. The documented
site model can contain an OLT and subscriber-side ONU; manually specified
third-party devices are distinct from deeply integrated supported devices.
[Site & Device Management](https://help.uisp.com/hc/en-us/articles/22590965763991-UISP-Site-Device-Management)

Its deployment guide also says advanced shaping/suspension depends on supported
gateway hardware and topology. Merely importing an arbitrary third-party device
does not give it all vendor-specific control capabilities.
[First-Time Setup & Installation](https://help.uisp.com/hc/en-us/articles/22591008678039-UISP-First-Time-Setup-Installation)

**Transfer to VendoOS:** a customer workspace should join billing identity,
service, assigned gateway and physical attachment, while preserving a separate
observed access state. A plan label or CRM status cannot itself activate a NAS.

### Sonar: dispatch is a typed job with requirements and evidence

The documented sequence is to configure technician availability, inventory,
job types and task templates; create a job from an account, site or ticket;
attach its serviceable address; then schedule the appropriate technician. Job
address history remains attached to the job even when the account's address
later changes. A failed attended visit and a simple reschedule have different
follow-up paths, preserving the failed visit's history.
[Creating and Booking a Job](https://docs.sonar.expert/jobs/scheduling-how-to-creating-and-booking-a-job)

The field application exposes assigned work, tasks, inventory, files, notes and
linked tickets. Completion is an explicit action; job-type services are
associated with successful completion.
[The Sonar Field Tech App](https://docs.sonar.expert/field-tech-app/the-sonar-field-tech-app)

Service eligibility is checked again at job completion. A job may finish while
an ineligible service is withheld, with the failure recorded in account logs.
[Service Eligibility Criteria](https://docs.sonar.expert/billing/configure-service-eligibility-criteria-overview)

**Transfer to VendoOS:** successful physical work and permission to provide paid
access must remain independently auditable. Add installation/repair types,
assignment, schedule, priority and required acceptance steps before treating
an installation as completed.

### Splynx: site, customer service, equipment and task share context

Network sites group location/contact information, equipment, customer services
and maps. Inventory has an actual deployment lifecycle: eligible stock is
linked to a site, becomes deployed and is prevented from simultaneously
belonging to another site. Hardware and linked inventory move together through
the documented association rules.
[Network sites](https://wiki.splynx.com/networking/network-sites)

Tasks can attach to customers, services or network sites. Their detail view
combines scheduling, assignee, priority, checklist, inventory, notes, files,
worklogs and activity. Tasks can originate from support tickets. Checklists
come from reusable templates rather than relying on technicians to remember
every installation step.
[Tasks](https://wiki.splynx.com/scheduling/tasks)

**Transfer to VendoOS:** do not make staff manually cross-reference unrelated
tables. Link a work order to its customer and service, and expose its history
from that customer's workspace. Resource reservation/deployment needs explicit
ownership and database conflict checks.

## Repository findings at the reviewed commit

| Domain | Present implementation | Operational gap |
| --- | --- | --- |
| Customer/service identity | `isp_customers` and branch-owned `isp_services`, assigned gateway and fee | Staff navigate separate customer, billing and work-order tables; no single customer timeline/context |
| Product catalog | Each service holds its monthly price; policy holds speed/protocol | Re-entered settings can drift; there is no reusable versioned plan or immutable per-service plan snapshot |
| FTTH assets | OLT/PON/ODF/feeder/splice/splitter/NAP/drop/ONU/pole types, coordinates and survey fields | Inventory lacks first-class customer-service attachment and validated ONU serial association |
| Connections | `isp_links` checks branch, unique parent-port text, unique downstream asset and cycles | Text port labels do not establish finite device capacity, planned reservations or complete physical circuit semantics |
| Field work | `isp_work_orders` has customer, free-text assignee/notes and four states | No service link, type, appointment, priority, checklist evidence or completion gate |
| Monitoring | Cached read-only SNMP, interface rates, verified numeric model OIDs, alerts and stale/error states | No verified proprietary ONU discovery/control adapter; generic samples cannot establish an ONU was configured |
| Billing/access | Finite paid entitlement and versioned commands, confirmed worker fingerprints | CRM and installation status must not bypass these accounting/enforcement paths |

Evidence: `tools/isp-platform.js` table definitions and `assets`, `links`,
`work-orders`, `work-order-state` handlers; `tools/isp-monitoring.js`;
`tools/isp-billing.js`; `tools/isp-activation.js`; `public/isp-platform.js`.
The current generic work-order state handler can mark an installation completed
without recording any installation evidence. This is the main immediate
workflow gap, rather than another visual dashboard layout.

## Recommended immediate build: customer-to-installation workbench

Deliver one complete operating path:

1. An administrator defines a reusable plan with code, protocol, price and
   speed. New service creation copies a versioned snapshot; later plan edits
   must not rewrite purchased service terms or posted invoices.
2. From a customer workspace, select a plan and gateway to create a **planned**
   service. A retry key prevents duplicate service creation. This action creates
   neither a payment nor a paid entitlement.
3. Create a service-linked installation or repair work order. Record assignee,
   appointment, priority and notes. Installation checklist records should
   distinguish survey, resources, physical work, session verification and
   customer acceptance, with timestamps and actor attribution.
4. Completing an installation requires its documented acceptance steps. Keep
   physical completion separate from billing eligibility and gateway apply
   state. If no verified model adapter exists, any hardware configuration is
   explicitly an operator-performed task; no speculative OLT command is sent.
5. The customer's workspace shows its plan snapshot, services, invoice balance,
   receipts, work orders and cached gateway/access observations. “Installation
   complete,” “invoice paid,” “activation queued” and “gateway applied” remain
   distinct labels with their own evidence.

This is useful on the existing server immediately. It joins the entities that
already exist and makes installation/support work repeatable without requiring
an undisclosed OLT model or vendor API credential.

### Acceptance checks for this slice

- Branch-scoped customer detail never exposes another branch's services,
  invoices, staff-only secrets or network credentials.
- Repeated service-from-plan requests create one service; conflicting retry
  payloads fail. Existing snapshots retain their original plan price/speeds.
- An archived plan remains in historical service records but cannot be selected
  for a new service.
- Plan creation and installation labels do not credit coins, post a receipt,
  modify a paid term or assert that a gateway applied a change.
- Installation completion is rejected when required steps are missing; repair
  completion follows its own requirements. Every accepted transition is audited.
- GUI status reads use existing caches, with measurement timestamps; opening
  customer/support screens never launches an OLT probe.
- Unavailable central services do not stop local coin credit, existing paid
  access or the branch's absolute expiry enforcement.

## Next coherent FTTH extension

After this workbench, add service-to-ONU/NAP attachment and explicit port
inventory/reservations. A physical circuit should connect service → ONU serial →
drop → reserved NAP/splitter port → upstream plant path. Reserve/release ports
transactionally and preserve the attachment history when an ONU is replaced.
Then derive affected-service lists from that graph for an outage/repair job.

Monitoring can supply observations to that context, but status alone is not a
physical graph and missing telemetry is not a confirmed fiber cut. Unknown,
stale, manual and device-observed evidence must remain distinguishable.

Vendor-specific ONU discovery, optical-index mapping and write provisioning
remain adapter work requiring a tested model/firmware contract. Do not derive
HSGQ commands from V-SOL behavior, or treat SmartOLT documentation as a raw OLT
CLI specification. No hardware write operation is part of the immediate slice.
