# Actual customer and billing GUI rehearsal

`test/isp-customer-billing-live.browser.cjs` runs only against explicitly marked disposable fixtures on loopback ports 13089/3089. It validates the actual synthetic owner's identity before preparing anything. It never accepts the production origin.

At 390 and 1600 pixels, the test creates its own branch and an unenrolled gateway using owner APIs. All plans, clients, account preparation, installation work and receipts then use the actual visible GUI. It does not change the shared Main branch, existing plans, gateways, clients or billing defaults.

Verified paths:

- Billing → Policy & settings → own prepaid/postpaid plans.
- Add client with generated and manual PPPoE account preparation.
- Start installation, record explicitly fictional checklist evidence and complete it.
- Prepaid: automatic unpaid PHP500 invoice; confirmed PHP100 partial receipt retains ineligibility; confirmed PHP400 balance establishes finite central entitlement and a pending enabled gateway command.
- Postpaid: initial agreed service term is centrally eligible without an upfront invoice; the next invoice follows the service term. The test does not advance the clock or claim the next monthly cycle was executed.
- Customer statement and payment-receipts report render and invoke the print path.
- Shared owner session remains valid afterward; no logout occurs.

Evidence scope is central accounting and pending activation only. The gateway is deliberately unenrolled. The test rejects an applied/confirmed gateway claim and performs no gateway ACK, subscriber network enforcement, provider charge, ONU operation or Internet connectivity test.

Latest local run: four mode/viewport combinations passed. Screenshots and sanitized summary are under `D:/CodexQA/isp-ux-refinement/customer-billing-live/`. Separate actual read-only technical composition screenshots cover 14 Network/Operations views at 390/1600 under `D:/CodexQA/isp-ux-refinement/technical-live-after/`.

After the final customer layout change, the actual write-flow also asserts the first service card appears within the 1,000px viewport: measured 827–833px at 390px width and 551px at 1600px. Activation remains pending, and the test still verifies both print paths and owner-session continuity.
