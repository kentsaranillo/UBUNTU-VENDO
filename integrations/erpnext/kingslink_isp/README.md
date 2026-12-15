# Kingslink ISP for ERPNext

This is a separate ERPNext/Frappe application and login, backed by ERPNext's own database. Existing Vendo/coin services, records, database, and login remain independent. The optional bridge is disabled by default and is intended first for the isolated development gateway. Installing this app never migrates or adopts an existing subscriber, creates a company, submits an invoice, or changes a live gateway.

Requires the pinned ERPNext v16, Frappe v16 and HRMS installation documented by the parent preview deployment. The app registers metadata without requiring any company or customer to exist. Choose the native company in **ISP Settings** before creating ISP branches; it must use **PHP** and the site must use **Asia/Manila**. The development bootstrap uses Kingslink. The configured company Link is canonical, so native company renames are supported; replacing that company after ISP branches, plans, or agreements exist requires a reviewed migration.

## Records

`ISP Branch` and `ISP Gateway` require an existing development-gateway mapping UUID at creation. Those keys cannot change. `ISP Branch Access` grants an existing login access to a branch; global role alone does not grant a scoped operator/finance/viewer access. Owners and System Managers manage the organization. Native Customer, Sales Invoice and Payment Entry reads and lists also apply the ISP branch fence. Native financial writes require ISP Finance/Owner/System Manager in addition to the applicable native permissions. Unassigned ordinary Customer, Sales Invoice and Payment Entry records require an Owner/System Manager or a genuine non-ISP native role granting the requested right. ISP-only branch roles cannot list, read or create unassigned records. Native owner-only grants retain their owner condition, and the framework still enforces native User Permissions. Tagged ISP records remain branch-scoped even when the user also has native sales/accounting roles. No broad ERP/HR role is assigned automatically.

`ISP Plan` links an enabled non-stock native Item. Its native editor uses **Monthly price (PHP)**; exact centavos remain hidden internal storage. Saving a catalog price changes future onboarding terms only. Migration fills the display price for existing plans without changing stored cents, subscriber snapshots or posted invoices. Onboarding snapshots its rate, Item, access protocol, and speeds in `ISP Subscription` and creates a native Customer with an immutable external UUID. A changed catalog rate cannot rewrite an existing subscription. Credentials stay in Frappe Password fields. Dashboard/status RPC responses explicitly exclude Password fields, encryption material, and private outbox payloads. An explicit installation-operator action may reveal the PPPoE account as described below; it never exposes bridge keys.

## Workflow and RPCs

All RPCs are under `kingslink_isp.api`, use the existing authenticated Frappe session, and disallow guests.

- `dashboard(branch=None)` returns permitted branches, selected branch, plans/gateways, bounded subscription summaries, counts, and enabled/disabled bridge state.
- `onboard(request_id, branch, plan, gateway, customer_name, billing_mode="Prepaid", billing_start=None, username=None, password=None, mac_address=None, phone=None, address=None, account_mode="auto", ip_address=None)` returns `{subscription, customer, replayed}`. The UUID request is bound to actor and exact normalized terms. Changed retries conflict. Auto PPPoE credentials are generated on the server; IPoE requires a MAC. This action creates no invoice or paid entitlement.
- `complete_installation(subscription, expected_modified=None, evidence=None, request_id=None, expected_configuration_revision=None)` records operator evidence and starts billing no earlier than installation. Its first save checks the configuration revision, or the modification timestamp for a legacy caller. A UUID request records its actor, exact evidence and original expected token. An identical completed request returns its stored initial invoice and current public status without reconciliation or any new effect, even after later contact/hold changes; changed retries conflict. Legacy calls without a request UUID retain same-evidence replay compatibility. Returns the subscription name, initial/current native invoice or null for future billing, public status, and `replayed`.
- `subscription_status(subscription)` returns saved desired state separately from cached observed state.
- POST-only `pppoe_credentials(subscription)` returns `{username, password}` only to an Owner/System Manager or an assigned-branch ISP Operator for a non-closed PPPoE subscription with an available identity. It decrypts the native Password field only for that request, sets native HTTP `Cache-Control: no-store, private, max-age=0`, and records only the viewer/event in an Info comment. It does not return credentials in dashboard/status, audit comments, or bridge configuration. The caller must clear the reveal dialog on close and must not persist or log its response.
- `set_hold(subscription, expected_modified=None, held=1, reason=None, expected_configuration_revision=None)` is an owner action; records the reason and reconciles the desired state. It does not erase financial evidence.
- `network_read(branch, kind)` is an allowlisted read from the private development bridge. Unavailable observations return `available:false`; the app does not invent a live observation or expose an arbitrary proxy.

Installation creates one submitted native Sales Invoice for the due period. `ISP Billing Period.period_key` uniquely binds a subscription and calendar period. Dates retain the original day anchor and clamp month-end correctly. Postpaid catch-up creates at most three sequential missing periods per transaction; access is denied until catch-up is complete, and earlier overdue debt still fences eligibility. Prepaid does not invent unpaid historical terms.

Prepaid access requires a submitted invoice with positive total, zero native outstanding amount, and sufficient allocations from submitted native **Receive Payment Entries** for that customer/company. Partial receipts, a credit note/write-off alone, or a checkout/browser claim do not activate service. Payment and invoice cancellation enqueue reconciliation after commit. Native invoice amendments retain the existing period mapping and do not create another term.

Postpaid service has an explicit finite deadline through the invoice due date plus grace. An older unpaid overdue invoice blocks later eligibility. Holds and closed services deny eligibility. Native ERPNext performs all invoice, Payment Entry, and general-ledger posting; this app contains no substitute ledger.

Outbox payloads are encrypted with the site's Frappe encryption key. Preserve the original key in a complete site backup. Retries retain the same operation/request UUID/payload and use a new nonce, timestamp and HMAC. Rows are ordered per subscription; ownership upsert must finish before entitlements. New entitlement revisions supersede obsolete pending grants. Before delivery the worker rechecks current financial/hold facts, so a delayed paid event cannot override a later cancellation. Errors store bounded categories, never headers, credentials, request bodies, provider stack traces or raw network responses.

Gateway confirmation requires current `observed_sequence == desired_sequence`, `observed_fresh`, a fresh timestamp, and applied state. It is gateway application evidence, not proof of an individual ONU or Internet session. Public timestamps are UTC ISO strings. Native Frappe DateTime fields use the site's Manila convention.

The scheduler checkpoints at most 100 installed subscriptions per job, commits each account independently, and queues a deduplicated continuation after commit until its creation/name snapshot is exhausted. A session mutex admits one sweep without waiting; account lock waits are capped at three seconds. A cron resumes a stranded cursor, and failed accounts do not starve later records. New snapshots retry failures. The dispatcher processes 10 outbox deliveries per batch; payment/cancellation events also enqueue reconciliation and delivery after commit. These bounds are not a hardware throughput guarantee; production capacity and queue saturation still require measurement.

## Verification

Framework-free calendar, money and signing tests:

```sh
python -m unittest kingslink_isp.tests.test_logic -v
```

Native integration tests require a disposable marked site, initialized Kingslink/PHP company and native cash/accounting defaults. They must never run against live ERP records:

```sh
bench --site <qa-site> set-config allow_tests 1
bench --site <qa-site> set-config kingslink_isp_test_site 1
bench --site <qa-site> run-tests --app kingslink_isp --module kingslink_isp.tests.test_flow
bench --site <qa-site> run-tests --app kingslink_isp --module kingslink_isp.tests.test_sweep
```

The native suite uses real submitted ERPNext invoices/payment entries within Frappe integration-test transactions, and mocks only queue delivery/network responses. It covers onboarding/install replay, encrypted payloads, partial/full receipts and cancellation, postpaid overdue/hold, native branch permissions, immutable ownership, exact signed transport, scoped operator-only credential reveal without audit/read-model leakage, and configured-company rename/replacement rules. It makes no payment-provider or hardware requests. The helper tests are executable without Frappe; native tests require the actual installed app and are a separate release gate.

The sweep regression supplies 205 fictional workload items while exercising actual MariaDB session locks, durable checkpoint commits, and continuation decisions; reconciliation and enqueue delivery are mocked. It restores the exact previous scheduler metadata in cleanup and creates no subscriber or financial documents. It verifies 100/100/5 bounded progress, cron resume, stale-job rejection, failure fairness, next-sweep retry, a real second-session mutex, and the disabled gate. It is an orchestration correctness check, not a 5,000-customer hardware benchmark.

Framework patterns follow the official [Frappe hooks documentation](https://docs.frappe.io/framework/user/en/python-api/hooks), [v16 after-commit background jobs implementation](https://github.com/frappe/frappe/blob/version-16/frappe/utils/background_jobs.py), and [native Payment Entry documentation](https://docs.frappe.io/erpnext/payment-entry). These are implementation references, not a claim of regulatory or telecommunications conformance.

Configuration edits have an independent monotonic `configuration_revision`. Installation/hold actions prefer `expected_configuration_revision` under a row lock; legacy callers may retain timestamp CAS. Contact/configuration changes increment it, while billing reconciliation and cached observations do not. Native Form saves still use Frappe timestamp checking. Client-supplied revisions cannot advance or reset it.
