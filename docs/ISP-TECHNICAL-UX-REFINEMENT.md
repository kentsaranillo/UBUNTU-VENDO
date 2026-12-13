# ISP technical workspace refinement

The Network, Operations and technical Settings screens keep their existing routes, APIs and permission boundaries. The revision applies the task hierarchy, reusable patterns and iterative visual testing described in [The Skins Factory UI/UX guide](https://www.theskinsfactory.com/definitive-ui-ux-design-guide#ux-design-process), together with the existing ISP shell tokens.

- Technical headings use concise task descriptions and a distinct first action. Secondary action buttons remain labelled and available.
- Device monitoring uses a vendor-neutral title. Cached timestamps, stale/unknown status, blocked provisioning and uncertain task review remain visible.
- Embedded OLT/TR-069 views use the shell's existing device destinations instead of a second identical navigation row. Standalone admin retains its own controls.
- Work completion, stock custody and incident acknowledgment explanations remain accessible through closed, labelled help disclosures. Their underlying text and operational restrictions are retained.
- Tables use readable proportional inherited type, restrained spacing and unbroken status labels. Mobile toolbars wrap and controls retain 44px targets. Wide technical data stays inside its table scroller.

## Verification

Existing standalone ISP and actual parent/components browser suites passed at 320, 390, 768 and 1440px, including branch/session fences, late responses, read-only roles, uncertainty review, firmware qualification warnings, financial request contracts and responsive layout checks. The dashboard test now checks the visible shell navigation owner.

`test/isp-technical-ux.browser.cjs` additionally reads eleven populated technical routes at 390 and 1600px. It checks no navigation writes, no document overflow, single device navigation ownership and accessible help disclosures, and captures 22 screenshots. These use deliberately fictional API DTOs with actual application components; they are not live equipment tests.

Evidence: `D:/CodexQA/isp-ux-refinement/technical-after/technical-summary.json`. Production Ubuntu remains off and was not contacted.

## Final composition checks

The TR-069 management card keeps Enabled/Disabled, observed DHCP/isolation, timestamps, application warnings and confirmation/rollback controls visible. Secondary addressing, VLAN, pool, ACS and lease facts are inside Network details. Configured networks start collapsed; a missing trunk exposes the setup hint and details. `test/isp-tr069-card.browser.cjs` covers configured, failed/pending and missing-setup states at four widths without writes.

Actual read-only native fixture screenshots now cover fourteen technical screens at 390/1600px under `technical-live-after`. The mobile TR-069 device task moved from roughly 890px to 744px while health evidence remains visible. No production equipment was involved.
