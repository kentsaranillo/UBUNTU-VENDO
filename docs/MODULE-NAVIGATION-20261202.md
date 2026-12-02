# Settings and module navigation repair — December 2, 2026

Version 0.5.8 fixes repeated or misplaced settings content without removing settings or copying forms.

Confirmed causes:

- Advertising and PayMongo panels were not assigned to any System subsection. They therefore remained visible under Team access, Portal editor, Power controls, Backups and Firmware OTA.
- Overview grouping did not include the new WAN panel or the moved sales/station grid. Those blocks remained visible under Recent transactions.
- Network navigation referenced the VLAN creation and managed-network panels while the actual HTML lived under Stations. Changing Network subsections could hide or expose content in another module.
- The submenu builder appended another menu whenever setup ran again. Staff-assignment imports also had no DOM-level guard against multiple concurrent initializations.

Changes:

- System now has one dedicated section each for Team access, Portal editor, Advertising, Payments, Power controls, Backups and Firmware OTA. Only that section's panels are visible.
- Customer VLAN creation and managed networks have one home under Network → Customer VLANs. Stations has a shortcut to that section; the form IDs and submit handlers are retained.
- Overview content is grouped explicitly, and switching to Recent transactions hides its telemetry and other dashboard blocks.
- Submenu setup replaces its previous navigation, retains the selected key, ignores empty/repeated group elements, and refuses to control another tab's elements.
- Hidden role-specific tabs are skipped by keyboard navigation. A hidden selection falls back to an allowed section. Technicians retain Firmware OTA access, and Viewer accounts cannot select Team access.
- Staff assignments create one panel, including when imports finish concurrently. Advertising/payment reads run only while those settings sections are active, and overlapping loads are suppressed.

Verification:

- Four standalone regression tests cover repeat setup, selected-section retention, unique ownership, foreign-module protection, role-hidden keyboard navigation and cleanup of redundant menus.
- Browser checks at 1440px and 390px visited every System section and verified the exact visible panel set. They rebuilt the submenus twice, checked one menu/seven System tabs, preserved Payments selection, imported staff assignments concurrently, opened the VLAN form through the Stations shortcut, checked Recent transactions isolation, and exercised Viewer/Technician restrictions. There were no duplicate DOM IDs or horizontal page overflow in the fixture checks.
- Existing financial and network APIs were not changed. The standard PostgreSQL test suite is run on isolated test schemas before publishing; production checks do not create credits or submit configuration changes.

The update replaces JavaScript assets before its HTML entry point, keeps source and database backups, and does not require a controller or WAN restart. Browser checks used mocked data; production endpoint checks and the deployment result are recorded separately below.

Deployment verification: source and database backups are retained at `/var/backups/debian-vendoos/module-navigation-20261202T123143Z/`. The controller PID stayed 276752 before and after the atomic update. A real browser loaded the production Admin HTML/JavaScript and confirmed one System menu, seven unique section keys, the VLAN form owned by Network, the new script revision, and no browser script errors. Authenticated reads of Settings, PayMongo status, Advertising and Staff assignments all returned HTTP 200. All four services stayed active.

The PostgreSQL suite completed 59 tests with no failures: 57 passed and the two root-only installer rehearsals were skipped under the postgres account. The final navigation scroll adjustment also passed the four focused tests and the desktop/mobile browser suite; active tabs remain horizontally visible without scrolling the full page. No production settings were saved and no test payments or coin credits were submitted.
