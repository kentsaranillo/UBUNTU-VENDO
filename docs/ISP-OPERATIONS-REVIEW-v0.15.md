# ISP operations v0.15 final review

Reviewed 2026-12-09 against the release working tree before publication.

## Verdict

No remaining concrete software security or financial-accounting blockers were found in the reviewed support, customer portal and invoice checkout paths. The implemented software is suitable for release with the integration limits below stated explicitly. This verdict does not certify an undocumented OLT write adapter or a live merchant payment that has not been performed.

## Independent review and verification

This reviewer inspected the implementation and integration routes, separately from the parent agent's native test execution:

- Customer summary, invoice, payment, ticket and reply queries enforce account ownership and branch scope. Customer ticket responses exclude internal staff notes and staff-only event history. Customer and administrator authentication use separate credentials and session namespaces.
- Customer mutations require JSON, valid same-origin checks and a session-bound CSRF token. Passwords use bounded scrypt work; session records store token/CSRF hashes, account revision and expiry. Account changes and password changes revoke existing sessions.
- Ticket creation and message replay use principal-bound request fingerprints. Staff changes require branch access and appropriate role; authoritative writes are denied on enrolled edge databases.
- Checkout creation serializes on the invoice and retains one open request. An ambiguous provider result remains durable and is not silently submitted again. Customer checkout reads remain scoped to their own invoice/account.
- Signed webhook dispatch distinguishes ISP invoice orders from existing voucher orders. Allocation checks the provider session, order reference, signed/resource mode, currency, amount and current invoice balance. Duplicate delivery cannot allocate another ledger payment. Conflicting or unattributed funds remain recorded for financial review.
- The late checkout-creation response now uses a compare-and-set session binding. A different previously verified session is preserved; the conflict is recorded and a non-paid order enters financial review.
- PostgreSQL restore removes staged `public.isp_portal_sessions` before cutover, so restored backups do not revive old customer browser sessions. Encrypted subscriber data is checked before cutover.
- Unknown or waiting monitor states cannot resolve a failure without a fresh, explicit successful sample. Incident worker runtime is stamped after reconciliation; incident reads mark observations unknown when the worker snapshot is older than 45 seconds. Reading a page does not launch network probes.

This reviewer independently ran the staff browser suite at 320, 390, 768 and 1440 pixels, plus syntax/diff checks and the non-database checkout parser/URL tests. Coverage included customer access, immutable plan snapshots, work evidence, public/private ticket replies, role restrictions, scoped detail clearing, checkout reconciliation and absence of financial side effects from operational forms. The latest parent-run UI evidence also covers the final customer payment cards.

## Native evidence supplied by the parent agent

The parent agent reports the final PostgreSQL/native suite as **282 tests: 280 passed, 0 failed, 2 skipped**. The skips require privileged installer execution. The parent also reports real HTTP signed-webhook/customer-isolation checks with exactly one credited payment, final staff checks at four widths, and final customer portal/mobile payment-card checks at four widths after visual inspection. The parent states the backend was unchanged after that native run; only customer UI cards and documentation changed afterward.

These native results are attributed to the parent execution; this reviewer did not independently rerun that PostgreSQL suite in a separate database environment.

## Integration limits and remaining operator inputs

- HSGQ/VSOL monitoring needs the actual management address, model, firmware, authorized read-only credentials and any model-specific OIDs. Cached standard SNMP support does not imply every model-specific metric exists.
- Physical fiber assignments and an installation checklist are recorded evidence. They do not prove an ONU is provisioned or online. Provisioning readiness remains visibly blocked until an exact model/firmware adapter is qualified on isolated hardware with identity checks, preflight, read-back verification and rollback. No arbitrary device-command execution or fabricated production records were added.
- Live GCash/Maya checkout requires the operator's PayMongo configuration, webhook secret and reachable HTTPS customer return URL. Existing-session reconciliation performs provider reads, not a new charge. Balance conflicts remain in review; no automatic overpayment or refund is claimed. No live merchant charge is certified by fixture/native tests.
- Central dashboard or billing labels do not replace actual gateway application acknowledgments. Branch local paid access remains independent of a healthy central connection, subject to the configured authorization/offline limits.

Publication should describe these as implemented software with configured integrations and explicitly blocked hardware writes, rather than claiming unspecified OLT provisioning or unconfigured live payments are complete.


Parent release integration added the unmatched-provider-funds ownership fence and
its native regression after this source review. The final complete release run
reported 283 tests: 281 passed, zero failed, two root-only installer skips.


## Live deployment verification

v0.15.0 (3b08ff72) was published and installed using the existing GitHub updater.
Its automatic database backup and health checks completed. All ten core services
were active; private TLS identity and RADIUS listener scope were preserved.
The support collector reported Applied with a current sample and no error.
Staff screens passed live browser checks at 390/1440 pixels; customer sign-in
passed at 320/390/768/1440, without horizontal overflow or page exceptions.
The new authenticated read APIs returned successfully. Customer APIs rejected
an admin bearer without a customer cookie. No production test customers,
invoices, payments, support tickets, circuits or portal accounts were created.

The final visual check found a misleading expired-session message on the first
anonymous visit. v0.15.1 changes only that login display behavior and adds browser
regressions for both a neutral anonymous visit and a genuinely expired session.
The customer browser suite passed again at all four widths; backend code is
unchanged from the complete PostgreSQL release test run.
