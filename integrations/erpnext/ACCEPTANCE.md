# ISP ERP development acceptance

ERPNext is the main ISP ERP. Vendo is a separate application. One development
server may host both, with separate runtimes, logins, databases and data volumes.
No legacy financial data migration or hardware provisioning is part of this preview.

| Gate | Check | Required evidence |
| --- | --- | --- |
| Native applications | Install/migrate pinned ERPNext, HRMS, Nexus and Kingslink ISP | Installed apps and successful migrations |
| Theme | Actual Nexus `github-light`, Compact; normal native Desk | Rendered desktop/mobile screenshots and selected Theme Settings |
| Direct GUI | ISP, Customers, Billing, Network, Operations, Business links; Add subscriber, native Edit/Pay/Print | Actual button/navigation tests, no old Vendo interface or horizontal page overflow |
| Onboarding | Prepaid/Postpaid, automatic/manual PPPoE, IPoE MAC | Native Customer and ISP Subscription; no invoice or full access before installation |
| Native billing | Installation creates one submitted Sales Invoice; cycle retries remain unique | Native integration tests, balanced GL, immutable period link |
| Settlement | Partial payment stays blocked for prepaid; full submitted payment enables; cancellation revokes | Native Payment Entry tests and isolated signed gateway integration |
| Overdue | Postpaid unpaid due/grace expires, payment restores eligibility, hold still wins | Native lifecycle and gateway finite-term tests |
| Gateway truth | Saved/pending/applied/failed are distinct; no false internet confirmation | Native worker ACK evidence; simulated network witness explicitly labelled |
| Authorization | Roles and branch scope on custom/native documents, lists and APIs | Cross-branch denial tests including omitted custom fields |
| Transport | TLS verification, exact signed body, skew/nonce/idempotency, private keys | Real HTTP/PG tests and Frappe-to-development-gateway request |
| Business apps | Native purchasing, stock, accounting and HR/payroll routes remain in same Desk | Route/form checks; no claim of migrated payroll or live financial transactions |
| Isolation | Existing Vendo and unrelated local SMS app remain running | Before/after service checks; no live database/coin/router edits |
| Reproducibility | Private generated env, pinned versions, bounded source build, restorable site+keys | Compose validation and documented setup/backup procedure |

Extra failure scenarios: changed payload with reused request UUID, stale enabled
grant after revoke, cross-branch native invoice/payment with missing custom tags,
worker failure or unavailable gateway, and disabled bridge. API/UI errors must
remain safe and actionable, without exposing credentials.

Passing software checks does not qualify physical ONU internet access, merchant
settlement, arbitrary OLT model support or a production financial data cutover.
