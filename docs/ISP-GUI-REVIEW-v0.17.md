# v0.17 GUI structure verification

## Intent and scope

Responds to difficulty understanding navigation and daily billing/network/field
work. One sidebar switches between the authorized Vendo and ISP workspaces.
ISP primary destinations are Today, Customers, Billing, Network and Operations;
Setup holds service plans, branch access, gateway enrollment and RADIUS.

A customer is a dedicated page with five contextual sections and an explicit
All customers return action. Invoice payment shortcuts carry the invoice and
remaining balance into the existing manual receipt form. Customer selection,
branch isolation, quote revisions and all server authorization remain in force.

The design uses TM Forum eTOM as a business-process reference, documented with
primary sources in ISP-NAVIGATION-AND-PROCESSES.md. This is an application mapping,
not a standards conformance certification. No database schema, billing worker,
equipment adapter, access policy or accounting rule changed in this release.

## Validation

- ISP workflow browser suite: passed at 320,390,768,1440 pixels. Includes all
  sections, exact contextual menus, customer page tabs and return navigation,
  role/branch controls, invoice prefill, explicit payment amounts, installation,
  stock custody, support, configuration and no mutation on navigation.
- Workspace-shell browser suite: passed at the same four widths. Includes one
  sidebar, mobile active-menu visibility, initial and same-hash entry, brand
  navigation, Vendo/ISP switching, role exclusion, session changes and logout.
- Six existing module-navigation/presentation tests passed, with zero failures.
- Native PostgreSQL HTTP integration test passed in an isolated staging schema.
  It checks real server asset delivery plus existing authenticated onboarding,
  customer sessions, support and signed payment fixtures. No merchant charge or
  production customer record was created.
- JavaScript syntax and whitespace checks passed. Integrated screenshots were
  inspected for desktop overview and mobile customer Services as well as the
  isolated workspace shell. Browser fixture data is not production data.

The existing v0.16 native backend suite was not rerun in full for this GUI-only
change. Live OLT qualification, merchant setup and existing collection limits
retain their prior operational requirements.


## Live mobile correction (v0.17.1)

The first live v0.17.0 pass reached every ISP section but discovered that the old
Vendo Overview compact grid overlapped the workspace selector after switching to
Vendo. The corrected CSS explicitly places brand/logout, workspace selector and
navigation in separate mobile grid rows; it preserves normal pointer hit targets
and the original menu. No overlay, z-index mask or forced click is used.

The strengthened regression reproduces the original failure with the actual
Overview stylesheet and modern-ui.js SVG icons, and passes with the correction
at 320/390/768/1440 pixels. A second rehearsal uses the actual server and its
normal security policy with only the local corrected stylesheet substituted as
a same-origin browser test response. All four widths pass every section and
both workspace switches with no page exceptions, page overflow or POSTs.
