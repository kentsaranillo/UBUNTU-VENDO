# v0.18 process hardening: implementation and validation

The user selected both backend workflows and GUI. The process standard is
documented in [ISP-DEVELOPMENT-STANDARD.md](ISP-DEVELOPMENT-STANDARD.md), alongside
the billing and work-order API/state contracts. This implements practical
transaction, version, authorization and evidence rules; it does not assert
certification against a telecom, accounting or service-management standard.

## Changes

- Billing configuration has config_revision separate from activation revision.
  Existing edits need expected_config_revision. Stale writes cannot overwrite
  another operator; worker reconciliation does not invalidate the editor.
- Work orders validate current active branch staff on new/changed assignments
  and entry into completion. Explicit state transitions and reason requirements
  are shared with the GUI. Reasoned historical amendments retain prior staff.
- Critical network writes always use the shared coordinator. Changes record
  whether confirmation/recovery was enabled; the GUI distinguishes unverified
  saved configuration from applied state. Network HTTP replies wait for history
  finalization and lock release. Persistence failures report uncertain status
  with the change ID, rather than returning a false success.
- Coin-session creation uses a shared transaction gate; network change/restore
  admission uses its conflicting exclusive gate. Active-session checks happen
  inside that gate, and new coin sessions reject pending network work. Different
  coin stations can still create sessions concurrently. Rollback remains possible
  for recovery. Coin-session HTTP success follows commit.
- The GUI supplies configuration versions, handles stale edits without automatic
  retry, keeps duplicate-username errors editable, offers active assignees and
  clear Start/Complete actions, and requests reasons/evidence where required.

The existing prepaid billing, integer-centavo ledger, provider verification,
entitlement/grace rules, physical device qualification and paid-access enforcement
remain in their existing domain owners. Starting/completing work does not itself
post a payment, consume inventory or certify ONU provisioning.

## Verification

The complete native PostgreSQL runner exited0: **311 tests,309 passed,0failed,
2root-only installer skips**. The suite includes actual HTTP revision conflicts,
network locking with recovery disabled, coin/network race barriers, rollback,
branch and role checks, work-order states, payment and gateway-ack workflows.
All database fixtures use private test schemas; no production payments or
customer/job records were created.

The first full run exposed a sequential-network-write409 after an earlier200: the
HTTP response preceded coordinator completion. The response ordering was fixed,
then targeted HTTP/coin/end-to-end tests and the final complete suite passed.
An independent review identified the coin-open race; shared/exclusive admission
and HTTP barrier regressions now cover it. Another agent reviewed the lock and
response-finalization implementation.

The 20-station software rehearsal measured coin-open p50=71ms,p95/max=95ms;
heartbeat p50=28ms,p95=39ms,max=40ms; pulse HTTP p50=78ms,p95/max=93ms. Its separate
pulse-to-SSE fixture measured24.52ms. These are staged software measurements, not
ESP hardware or real mobile network latency guarantees.

The final ISP browser workflow suite passed at320/390/768/1440px, including policy
revisions and stale/duplicate conflicts, Start/Complete, unchecked evidence, active
assignees, state/reason requirements, historical amendments, branch isolation,
read-only controls and existing workflows. Syntax and whitespace checks passed.

## Upgrade

Existing policies receive config_revision=1. Old open billing editors must reload
to send the new version; rejected stale saves do not change the policy. Network
history receives nullable confirmation_required metadata; old mode is unknown.
Existing historical assignees are preserved, while new completion uses eligible
current staff. Deploy through the pinned GitHub updater with its database backup
and post-install health checks.
