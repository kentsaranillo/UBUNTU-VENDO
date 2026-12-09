# Field-work contract

Work orders record operator work. Starting, cancelling, requeuing or completing one
does not create invoices, credit paid time, provision an ONU or issue/return stock.
Those operations retain their separate, explicit workflows.

## Authorization and assignment

`save(db, body, user)` enforces branch access directly, as does the HTTP handler.
Writes require owner, administrator or branch-scoped technician access, plus the
transactional central-authority guard. Enrolled/paused gateways cannot write central
field records. Customer/service relationships must belong to that branch and agree
with each other.

`assigned_to` is the exact stored staff username. A new nonempty assignment or a
changed nonempty assignment must resolve an enabled owner/administrator, or an
enabled technician assigned to the work order's branch. The server checks the real
user and scope rows under shared locks. A free-text invented name, disabled account,
viewer, or technician scoped only to a different branch is rejected.

Unchanged legacy names may remain on ordinary edits; the system does not rewrite
historical assignments. Entering completed revalidates assignment; unchanged completed historical amendments preserve the prior assignee.
Entering completed for an installation additionally requires a current eligible assignee, linked
service, all installation checklist flags and completion notes. Existing names are
not evidence that the account is currently enabled or authorized.

`GET work-orders` returns `assignees: [{id, username, role}]` containing currently
eligible staff and `transition_contract` describing available state changes. The
GUI should retain a historical current name visibly when it is absent from this
list, while requiring a valid current selection when completing newly started or reopened work.

## States and reasons

| Current state | Permitted different next states |
| --- | --- |
| `open` | `in_progress`, `cancelled` |
| `in_progress` | `completed`, `cancelled`, `open` |
| `completed` | `open` |
| `cancelled` | `open` |

New orders begin `open`. Same-state edits are allowed, subject to the normal
validation. A nonempty `reason` is required for cancellation, requeue from
`in_progress` to `open`, reopening terminal work, and any amendment of terminal
work. Terminal work cannot jump directly to in-progress or completed: reopen it
first. Starting an open job uses the existing save route with
`{id, expected_revision, state: 'in_progress'}`.

All updates require the exact current `expected_revision`. Concurrent stale edits
fail with HTTP 409. New requests use a UUID `request_id`; identical retries return
the existing job, and changed payload reuse is rejected. Legacy creation retains
its documented compatibility behavior when a request ID is omitted. Legacy state
routes enforce the same revisions, transitions, assignment and completion gates.

The server stamps changed checklist entries with actor and time, and records the
transition reason and before/after evidence in history. A completed checklist is
staff-provided evidence rather than device read-back or a verified live session.

## Checks

`node --test test/isp-work-orders.test.js` covers input/state rules. With
`TEST_DATABASE_URL`, the private-schema tests also cover actual enabled/scoped staff,
legacy assignment preservation, disabled and revoked-scope completion rejection,
reasons, direct API scope checks, parallel revisions, retries, terminal history,
central-role fencing and separation from billing/access records.
