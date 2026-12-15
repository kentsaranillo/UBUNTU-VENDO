> Legacy Vendo workspace reference. The active ISP ERP is now a separate ERPNext application. See [current ISP modules](../integrations/erpnext/MODULES.md) and [development hosting](../deploy/erpnext/README.md). Existing Vendo behavior remains independent.

# ISP workspace

ISP is one staff workspace inside VendoOS. Open `/isp` or select ISP in the existing console. The former ISP Platform and ISP ERP entries now lead to this same workspace. `/erp` remains a compatible URL for existing bookmarks. Both run in the same server process, use the existing staff login and authorization, and call the existing `/api/admin/isp/*` API. The workspace does not create a separate account system, billing engine, database, or source of truth.

## Shared records and access

PostgreSQL holds customers, service terms, work orders, invoices, immutable financial journal entries, receipts, and gateway activation commands. Branch and role checks remain on the server. A screen selection is not permission to access another branch. Staff sessions use the existing `admin_sessions` records; logout revokes the session for requests from either workspace. Static HTML remains accessible after logout and contains no customer records by itself.

The customer self-service portal at `/customer` has separate customer authentication. ERP does not turn customer accounts into staff accounts. The captive WiFi portal also keeps its existing routing and HTTP behavior.

Use one customer and service throughout the workflow. Onboarding creates their linked installation work order and preserves the selected plan terms as a snapshot. Repeating the same onboarding request returns those records instead of creating a second customer. A different payload using the same request identifier conflicts and requires review.

## Customer-to-service workflow

1. Save a service plan with its access protocol, monthly price, and speeds. Begin the customer connection from the quoted revision of that plan.
2. Complete the linked installation job. Record its checklist and fiber resources against that same service. Recorded installation evidence does not establish that an ONU was actually provisioned.
3. Explicitly enroll billing from the saved service-plan snapshot. Review the price, start date, and subscriber credentials. Enrollment creates the initial invoice when due; it does not record payment or grant an unpaid first term.
4. Record cash receipts against the invoice using a unique reference. A partial receipt reduces the balance but does not activate the subscription. Retrying the same reference must not create a second financial allocation.
5. Full payment makes the paid term eligible for a versioned enable command. The service is still awaiting gateway confirmation. Only the assigned gateway's acknowledgment of the exact current command revision can confirm application.
6. Review current subscriber telemetry. An applied command with stale or missing telemetry is not a current readiness confirmation. Gateway readiness and individual ONU provisioning proof remain separate facts.

Optimistic revisions protect edits: refresh a conflicting record and review the changes before submitting again. Do not silently retry a stale edit with a newer revision. Request identifiers protect workflow retries; changing the contents requires a new deliberate request.

## Development and release checks

`test/erp-flow.test.js` starts the real HTTP application against a random private PostgreSQL schema and a temporary data directory. Run it only with an isolated test database:

```sh
TEST_DATABASE_URL=postgresql://… node --test test/erp-flow.test.js
```

It checks that ERP and Admin are served together, then uses one staff session for the existing API workflow. Coverage includes linked onboarding identifiers and retries, another branch's customer detail denial, stale customer edits, installation checklist enforcement, billing enrollment, unpaid and partial balances, duplicate cash receipt retries, exact activation acknowledgments, fresh telemetry, restart persistence, and logout revocation. It also checks public read models exclude subscriber credentials. Cleanup stops its child application and drops only its random schema and temporary files.

The test uses fixture cash records and a simulated gateway reporting through the real sync endpoint. It does not charge a payment provider, change production data, provision an ONU, operate a coin slot, or demonstrate physical network connectivity. Its recorded installation checklist is explicitly software-test evidence. ERP browser tests separately verify navigation, shared sign-in behavior, responsive layouts, and the actual form workflow; serving the HTML in the HTTP test alone does not prove those browser behaviors.

Before deployment, run the focused rehearsal and the relevant native and browser suites, review failures, stage the combined build, and take a restorable backup. After deployment verify the live version, sign-in, customer lookup, invoice balances, and gateway status without creating production test charges or claiming unobserved equipment activation.

## One navigation

Customers, Billing, Network, Operations, Reports and Settings belong to one ISP workspace. OLT, TR-069, fiber, inventory, support, monitoring, outages, work orders, recurring billing, checkout, branches, gateway enrollment and RADIUS open inside the same dashboard. Context tabs, search, branch selection and dialogs share one light GUI. Old ISP administration bookmarks redirect to the matching dashboard section. Roles and branch permissions are enforced by the existing backend. An unavailable requested branch shows no other branch by default; staff must select an assigned branch. Losing access clears open forms and private records, while late responses cannot change a newer selection.

## Native module lifecycle

The shared tool component is mounted in the dashboard document under `ispToolsHost`; there is no iframe and no legacy console script. It receives a scoped API adapter and the validated parent branch. A fresh assigned-branch list validates the requested scope before data reads. Navigating away deactivates its dialogs and request epoch. Switching branch or staff session destroys its listeners, timers and mount; late responses cannot update the new scope. Already accepted server writes retain the existing backend request IDs and cannot be undone by merely closing a screen.

Server authorization, optimistic revisions, financial checks, device task uncertainty and hardware qualification remain in their existing owners. This GUI integration adds no device write adapter and does not establish physical ONU or internet access.

Automatic enrollment after installation is available in Billing → Manage automation. See [automatic billing](ISP-AUTOMATIC-BILLING.md) for the workflow and transaction rules.
