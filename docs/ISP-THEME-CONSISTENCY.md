# One theme for the ISP workspace

The native `/isp` workspace adapts the supplied [Fernwise finance dashboard](https://github.com/ummydev/ui-templates/tree/8967d2aa054ecae3061df0227e3d261b65b2ea25/shadcn/finance-dashboard). Its sage background, forest primary actions, mint selection states, rounded cards and pill navigation now span the operational screens. Branch selection, user name, refresh and sign out belong to the left navigation. The phone Menu reveals the same controls.

`public/isp-theme.css` is the final ERP-scoped design layer. It defines the shared ink, muted, paper, surface, border, primary, positive and radius tokens. Buttons, table labels, fields, review dialogs and focus states use the same hierarchy across Customers, Billing, Network, Operations, Reports, Settings and Business. Warning and error colors retain their meaning and visible text.

## Components

- `erp/tools.css` adapts mounted OLT, TR-069, fiber, monitoring, support and inventory tools. Existing compact layouts, task labels and warnings remain visible. Technical table regions are labelled and keyboard focusable, with scroll kept inside the table.
- `public/isp-business.css` bridges purchasing, expenses, accounting, staff and payroll to the shell palette. Existing permissions, financial review steps and request retry semantics remain authoritative.
- `public/isp-workspace-components.css` applies ERP-scoped styles to body-attached Workforce, branch payments, sales tax, reminders, RouterOS, device operations, ONU enrollment, company reports, dispatcher, fiber drums and setup dialogs. The legacy VendoOS console does not receive the new ERP theme.
- The read-only imported billing frame receives the same local theme through its same-origin parent, preserving its source controls, content policy and financial read-only boundary.
- Geist variable Latin and Latin-ext fonts are served locally. Latin-ext includes the peso character. Font display uses swap, with system font fallbacks. No font CDN, React bundle or chart library is required by the operational ERP theme.

The source template remains a separate local `my-app` design preview. Its original fixed 1440px canvas, fictional personal-finance data and static controls are not the ERP implementation. The working system retains responsive grids, accessible Menu, real customer actions and the existing application APIs.

The reference is MIT licensed; attribution is retained in [the design license](design/finance-dashboard-LICENSE.txt). Geist's SIL Open Font License is distributed with the fonts in `public/fonts/Geist-OFL.txt`.

## Verification

Evidence is kept outside the checkout at `D:/CodexQA/isp-theme-consistency`:

- Actual mounted screens and dialogs at 390px and 1600px, with independent scoped accessibility, font loading, overflow and script checks.
- Keyboard Menu/branch/account controls, Escape focus restoration, and arrow-key scrolling in technical table regions.
- Existing customer, billing, Business, printing, branch fencing and subscriber-network browser journeys at their normal phone, tablet and desktop widths.
- The standalone upstream template builds successfully; its desktop/mobile captures document why the operational ERP keeps its own responsive layout and handlers.

Automated browser viewports are engineering checks, not physical-device usability studies. UI verification uses fictional local fixtures; live navigation checks are read-only apart from normal authentication.
