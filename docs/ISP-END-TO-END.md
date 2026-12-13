# ISP service delivery: from customer to confirmed access

This document records the earlier advanced/manual enrollment workflow. For the current unified dashboard, start with the [simple client and automatic billing guide](ISP-CLIENT-DIRECTORY.md) and [current ERP workflow and UX design](ISP-ERP-UX-AND-SYSTEM-DESIGN.md). The current Add client flow saves prepaid/postpaid billing terms and starts the agreement after completed installation; it does not require the separate manual enrollment sequence described below.

Use the central dashboard as the record of customers, agreements, invoices and
field work. A branch gateway enforces local subscriber access and reports its
result. A saved form, completed checklist or posted payment is evidence of that
specific event; it does not by itself prove that a customer can reach the internet.

## Daily navigation

Use five task groups: **Today**, **Customers**, **Billing**, **Network** and
**Operations**. Start with Today's **Next actions** or **New connection**.
The new-connection wizard has Contact, Plan/gateway and Installation steps, with
Back/Next controls and one final Create connection action. Branches & staff are
available from the header settings icon.

Recommended operator sequence (each box retains its own evidence and authority):

```mermaid
flowchart LR
    A[Customer and quoted plan] --> B[Installation job]
    B --> C[Fiber circuit and materials]
    C --> D[Billing policy and invoice]
    D --> E[Verified payment]
    E --> F[Gateway acknowledgment]
    F --> G[Support and maintenance]
    H[OLT read-back and ONU checks] -.-> C
    H -.-> F
```

The sequence is an operating guide. Physical work and checklist completion do
not automatically grant access; paid entitlement and gateway application remain
separate controls. Unknown equipment verification stays visible.

## 1. Establish the branch and gateway

Select the branch before creating records. Confirm the intended gateway belongs
to that branch, has not been revoked and has a current collector report. Remote
gateways join using the pinned private HTTPS enrollment bundle. The customer
captive portal can continue using HTTP; management synchronization uses its
separate private transport. Pausing synchronization retains queued receipts and
does not turn an enrolled edge into a new billing controller.

Assign technicians the intended branch scope. Administrators manage commercial
records and payment entry; technicians manage authorized physical records and
field work. A read-only user cannot gain write privileges by sending the same API
request manually.

## 2. Create the customer and quote a plan

Under **Setup → Service plans**, prepare a branch plan with the monthly fee, access method and download/upload
limits. Check the price and speeds before submitting. Plan revisions are checked
when creating a service: if another administrator changes the quote, reload it and
confirm the new terms rather than resubmitting an obsolete quote.

The onboarding operation creates the customer, planned service and installation
work order together. An identical retry uses its request ID to return the original
result. A failed step must roll the whole operation back. Reusing a request ID for
different details is rejected. Keep the form's request identity when retrying a
network failure; creating a new request represents a new onboarding attempt.

The service stores a snapshot of its original plan. Later catalog edits or
archiving do not change that agreement's stored monthly fee or copied speeds.
Changing a customer stage is informational. Neither plan selection nor the
onboarding operation creates a billing policy, charges a wallet, posts a payment
or grants internet access.

## 3. Schedule and record installation

Assign the installation work order and schedule the visit. Start the work before
completing it. Record survey/address confirmation, physical resources, installation
and optical checks, a technician session test and customer acceptance. Completion
requires the installation's linked service, assigned technician, checked steps and
completion notes. The server records who changed each checklist item and when.

Checklist evidence is an operator assertion. It is separate from device telemetry
and does not authorize the system to claim that an ONU write was performed.
Reopening or amending terminal work requires a reason. Stale revisions are
rejected so two technicians cannot silently overwrite one another's updates.

## 4. Attach the physical fiber circuit and account for materials

Open **Network → Fiber plant** and add the ONU and NAP assets. Set the NAP's
port capacity in its asset form, then use **Attach service** to reserve the ONU
serial, NAP port and PON reference. Active reservations prevent duplicate serials, ONU assets, services and
NAP ports. The circuit inherits its customer from the service.

Legacy cable links are checked too. A numeric port already linked through a drop
must demonstrably lead to that ONU. Labels such as `P1` are not guessed to mean
port `1`; reconcile ambiguous inventory before using it as reservation evidence.
Release an old circuit with a reason before moving it. Release preserves history
and does not delete a physical cable link. Circuit trace shows the configured
topology, not an inferred geographic path.

Open **Operations → Inventory** to add stock items and receive materials. Use
**Issue** to assign materials to the actual installation job and **Return** for
unused materials. Serialized equipment requires its exact serial number; bulk
materials use a whole quantity in the catalog unit. Physical circuit
reservation does not automatically consume an ONU, cable or connector from stock.
An installation checklist does not prove a stock transaction. Do not create fake
material movements just to make an operational status appear complete.

## 5. Check OLT provisioning readiness

The provisioning plan records intended ONU operation, exact model/firmware,
profile, serial, PON and attachment revision. It remains visibly **blocked** when
there is no qualified adapter for that exact device and firmware.

No HSGQ/VSOL production write adapter has been verified on the operator's hardware
in this build. Supply the exact OLT model, firmware, private management address,
authorized management method and isolated test ONU before qualification. Generic
SNMP monitoring, a physical circuit `connected` flag or a successful simulated adapter
test is not proof of successful ONU provisioning. See
[ISP-PROVISIONING.md](ISP-PROVISIONING.md) for the adapter requirements.

If the device was configured manually, record that field evidence honestly. It
does not convert a blocked automated plan into an `applied` automated job.

## 6. Configure the subscriber billing policy

Use the service's guided billing enrollment separately from onboarding. Confirm
the saved agreement's fee and revision, then enter the billing start and subscriber
identity. The server takes access method and speeds from that immutable agreement,
rather than accepting a new price or speed from this short form. Enrollment saves
the policy and reconciles its first term atomically; identical request retries do
not create another enrollment or invoice. A changed payload under the same request
ID is rejected. The form cannot backdate enrollment to silently generate historical
charges. For PPPoE protect the subscriber password; for IPoE ensure the required
MAC/network identity is correct. Confirm the assigned gateway has the intended
dedicated subscriber network and the required access engine.

Use expert policy settings only when needed for existing enrollment options such
as grace, roaming or offline limits. These edits require the current configuration
revision. Guided defaults do not automatically grant grace or roaming. A custom
service without a saved plan agreement requires explicit expert review rather than
an invented agreement snapshot.

Enabling automatic billing allows the billing worker to generate dated periods
and invoices. It does not make an unpaid period paid. Monthly billing uses
Asia/Manila dates. Review generated invoices and the service policy before taking
payment. Plan snapshots and billing policies are distinct records: editing a
catalog plan does not silently update an existing subscriber policy.

## 7. Record actual payment, then follow activation

For manual cash, bank, GCash or Maya entry, verify receipt of money outside the
form before posting the payment. Use a stable unique reference. An identical
reference retry is safe only when its invoice, amount and method match. Partial
payment reduces the invoice balance but does not purchase a complete billing
term. Only contiguous fully paid periods create the normal paid entitlement.

Provider checkout is a separate integration: saving a manual payment does not
charge a wallet or prove a PayMongo webhook. Without configured provider credentials
and a verified transaction, do not describe a checkout as operational.

Payment reconciliation computes the desired access state and queues a versioned
activation command. Observe these separately:

| Evidence | Meaning |
| --- | --- |
| Invoice paid | The financial record has a fully posted balance. |
| Desired enable / pending | Central policy requests access; gateway application is not yet confirmed. |
| Applying or saved locally | Work has reached a worker, but current access-engine read-back is still pending. |
| Current revision applied | The assigned gateway acknowledged this exact policy revision after its local engine check. |
| Fresh gateway subscriber report | The collector's current state is recent enough to assess; it is not a per-customer internet speed test. |
| Failed, unknown or delayed | Follow the reported error or restore telemetry; do not infer success from an older applied revision. |

An applied disable command confirms suspension, not ready customer access. A
service label left as active cannot override a suspended/disabled policy, expired
entitlement, superseded command, revoked gateway or stale report. Grace access is
an explicit allowance beyond the paid boundary and should not be described as a
newly paid term. Gateway-confirmed configuration is also separate from a live
customer session or technician connectivity test.

## 8. Handle support and maintenance

Use the customer workspace to review saved terms, invoices, posted payments,
installation history and desired/confirmed access result. Open a ticket against
the correct customer and service. Keep internal staff notes separate from public
customer replies. Assign the appropriate technician, link relevant work and follow
the response/resolution deadlines. Acknowledging an incident records ownership;
it does not repair equipment or restore a paid session.

Incidents use cached monitoring. Delayed or never-reported telemetry remains
unknown rather than a confirmed healthy device. Parent incident suppression keeps
child findings visible. Customer impact is limited to known mapped circuits and
must not imply complete coverage when inventory is incomplete.

During a central connection outage, an edge retains its valid local paid-access
configuration and durable receipt outbox, subject to the configured offline and
expiry limits. New central-dependent roaming or administrative changes can remain
unavailable. Restore the verified connection and inspect queued acknowledgements;
do not manually convert or discard financial events to clear a warning.

## Acceptance before declaring a service ready

Confirm the correct customer/branch/service and saved agreement; inspect field
evidence and physical circuit separately; confirm billing and posted entitlement;
check the current activation revision and enabled result; inspect gateway freshness
and actual customer connectivity. Any unavailable evidence stays pending, blocked
or unknown. The operations dashboard is a guide to the next task, not a replacement
for subscriber access enforcement or device verification.

The operations API's `ready` flag describes eligible, gateway-confirmed subscriber configuration with fresh gateway reports. It does not mean every physical, installation, material or ONU-provisioning step is complete. Inspect those separate steps and the actual customer connection before treating an installation as delivered.

Next-action links carry the specific service/customer, assigned gateway, latest
installation, current attachment and first due unpaid service invoice IDs where
those records exist. They open that record or a prefilled draft; opening a link
does not post a payment, save a policy, change work status or alter a circuit.
Missing IDs remain explicit rather than falling back to a different customer's
invoice. The first invoice link is scoped through the service's billing periods;
manual unrelated customer invoices are not substituted.

The composed software rehearsal in `test/isp-operating-flow.test.js` exercises
onboarding, staff work/checklists, physical reservation, material issue/return,
guided billing enrollment, partial/full/repeated payments, grace/expiry and a
following paid term. Its gateway acknowledgments and health reports are simulated
inside a private PostgreSQL schema. Advancing the reconciliation fixture clock does
not change the host clock. Passing this rehearsal is not a hardware, OLT write,
live subscriber-session or provider checkout test.
