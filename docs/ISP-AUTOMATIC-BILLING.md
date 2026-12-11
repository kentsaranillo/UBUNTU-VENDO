# Automatic billing after installation

Billing → Manage automation → Automatically after installation enables this behavior for the selected branch. The equivalent control is available under Billing → Recurring billing → Automation.

1. Create a connection with an available plan and gateway.
2. Complete the installation work order after recording the technician and required evidence.
3. The server automatically creates the subscriber policy and first unpaid invoice in that same transaction.
4. Record verified payment, or allocate funds through the existing verified payment-provider flow.
5. The paid entitlement is reconciled; access is confirmed only after the gateway acknowledges its current command.

Monthly invoice reconciliation runs in the existing controller worker every 60 seconds, including when no browser is open. The first billing date is the Manila civil date of installation completion. The saved plan supplies the agreed monthly amount, access protocol and speeds. Enrolled services use the existing monthly anniversary, partial-payment, grace, suspension and gateway revision rules.

PPPoE setup generates a unique service login and a cryptographically random password, stored using the existing encrypted secret store. Access details are returned only by the authenticated administrator-only POST /api/admin/isp/billing-access. Responses are no-store; each view is audited. General billing/customer/work-order data excludes the password and cipher. IPoE requires a valid unicast router MAC during completion.

Automation is configured per branch using POST /api/admin/isp/billing-automation with enabled and expected_revision. GET billing-status includes automation settings. Changes use a branch advisory lock and stale settings return 409. Installation completion takes the matching shared lock and locks the service before checking for an existing policy. Existing policies, including disabled ones, are preserved.

Only the server work-order state transition from in_progress to completed for an installation can trigger enrollment. A role permitted to record installation evidence may trigger the preconfigured saved agreement; it cannot set a different fee, billing date, speed or access protocol. The work-order, policy, journal, invoice and activation request share the same PostgreSQL transaction. Any failure rolls back all of them. Reopening work does not reverse an already posted bill. Existing monthly workers deduplicate recurring periods.

Closed services, missing or inconsistent saved plan terms, revoked/missing gateways and invalid IPoE MACs must be resolved before automatic completion can succeed. Manual enrollment remains available by changing the branch setting. Enabling automation does not retroactively invoice earlier completed jobs. Previously enrolled services continue recurring billing even if automation for new installations is switched off.

Verification: test/isp-billing-automation.test.js exercises the actual API handler, PostgreSQL transactions, competing completions, a failing invoice trigger, saved-price preservation, MAC validation, roles, secret visibility, manual fallback and edge restrictions. test/erp-flow.test.js extends the real HTTP/authenticated flow through automatic enrollment, confirmed payment and simulated gateway acknowledgment. test/isp-billing-automation.browser.cjs exercises the actual dashboard and mounted billing component at 320/390/768/1440px with fictional API responses.

Physical ONU provisioning and internet-access tests remain deferred.
