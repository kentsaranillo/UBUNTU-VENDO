# ISP module development standard

The operating process and GUI are developed together. Existing customer, service,
branch, invoice and equipment records remain the shared references between modules.
Use the [process map](ISP-NAVIGATION-AND-PROCESSES.md) for business responsibilities.

## Workflow contracts

| Module | Operator workflow | Backend proof required |
| --- | --- | --- |
| Billing | Configure service billing → generate invoice → verify receipt → follow activation | Integer centavos, deduplicated references, atomic posting, paid/grace entitlement and current gateway acknowledgment |
| Network | Inspect cached health → validate edit → save coordinated change → apply → confirm or recover | One writer coordinator, before/after history, worker revisions, timestamps and rollback state |
| Operations | Create job → assign eligible staff → start → record evidence → complete | Branch checks, eligible assignee, saved revision, explicit transitions, notes/checklist and history |

Invoice payment, completed installation, physical fiber assignment and confirmed
gateway access retain separate meanings. Unknown ONU verification remains visible.

## Implemented hardening in v0.18

Billing policies have a configuration revision independent of the worker's
activation revision. Existing edits must send expected_config_revision; stale or
missing versions return409 before changing records. A successful edit increments
the configuration revision. Worker reconciliation does not increment it. See
[Billing contract](ISP-BILLING-CONTRACT.md).

Network recovery mode and writer serialization are separate controls. Critical
network API writes always use the coordinator, including when
NETWORK_SAFE_APPLY=0 disables recovery/confirmation. With recovery enabled,
existing preflight and confirmation gates remain in force. Changes record whether
confirmation was required. The GUI describes recovery-disabled completion as
Saved, rather than claiming verified application. Old records retain unknown
mode metadata. Configuration changes remain blocked during active coin insertion. Coin-session creation shares a transaction-scoped gate with change/restore admission, closing races between starting coin insertion and editing the network. Different stations use shared admission and can still open concurrently.

Work-order assignments use active owners/administrators or technicians scoped to
the branch. New assignments, changes and entry into completed work are validated.
Unchanged historical assignees may remain on ordinary and reasoned historical
amendments; reopening and completing again requires valid current staff. Legal
transitions and reason requirements are described in the
[work-order contract](ISP-WORK-ORDER-CONTRACT.md). Completing work does not post
payments, issue stock or grant access.

## Guided operation in v0.19

Today's next actions carry the customer, service and known job, circuit, invoice
and gateway identifiers. The GUI displays the active context and lets operators
return to that customer or show the entire branch. Ordinary main navigation clears
that context. Read-only navigation never creates jobs, policies or financial records.

For services sold from a saved plan, billing enrollment is a separate explicit
action. The server checks the quoted plan revision and price, copies the frozen
speeds and protocol, then commits the policy, request receipt and reconciliation
together. Today's start date creates the first unpaid invoice; a future start
schedules it. Start dates before today use the existing advanced configuration
workflow. Retrying the same request returns the original enrollment. Saved payment
and gateway application remain distinct from enrollment.

An isolated server rehearsal exercises the real HTTP application and PostgreSQL
through onboarding, stock issue, circuit assignment, checklist completion, guided
billing, partial receipt, signed provider fixture, gateway report and customer
support. Provider traffic and equipment reports in that rehearsal are fixtures.

## Delivery process

1. Write the operator outcome, failure cases and acceptance criteria.
2. Define states, record ownership, roles, branch scope, API fields and retries.
3. Implement transaction boundaries and version/conflict rules in the backend.
4. Build the GUI using those rules: clear actions, allowed choices and useful errors.
5. Test success, bad inputs, conflicting edits, repeated submissions and denied access.
6. Run native PostgreSQL integration and browser workflows in isolated staging.
7. Review evidence, publish a pinned release, create a backup and deploy through the updater.
8. Verify version, services, actual GUI/API behavior and existing coin/customer service.

Do not silently resubmit conflicting writes, infer payment from a form save, or
claim equipment success from a checkbox. New financial policies, device write
adapters and lifecycle states require their own documented contracts and tests.
