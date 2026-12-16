# ISP/ERP retirement

Version 0.46.0 removes active embedded ISP/ERP code, the imported billing project and the separate ERPNext development source from VendoOS. Historical releases remain in Git.

## Preserved services and records

Coin sessions, customer paid time, stations, sales, vouchers, normal voucher PayMongo checkout, sellers/collectors, backups and gateway networking remain. Manual local PPPoE/IPoE accounts and the generic TR-069 management network remain. No ISP table, invoice, payment, payroll record or encryption key is dropped or regenerated. Legacy identity reservations and restore validation still prevent accidental reuse or unreadable recovery.

## Deployment

Before updating, make a PostgreSQL dump and retain the original environment/configuration keys and application source in a root-only backup outside the application directory. ERPNext requires its separate MariaDB, site files and original site encryption key; the preview recovery snapshot also captures its isolated gateway PostgreSQL and matching images. Stop the retired ERPNext project and set every project container restart policy to no. Keep volumes.

Only the explicit relative files in deploy/debian/retired-isp-files.json are removed from an installed application, after source backup. Runtime data, uploads, firmware, configuration and backup directories are excluded. Billing RADIUS services may be retired only when the local subscriber server does not use RADIUS and there are no enabled RADIUS-only accounts. No VLAN, addressing or subscriber account edits are required.

## Recovery

Preserved data is an inactive archive; this release does not expose an ERP recovery button. To restore retired applications for record review, use the matching source/images and original encrypted configuration in an isolated environment. Never run old billing workers against the active Vendo database without an explicit migration review. All old ISP/ERP APIs and portals return HTTP 410 before reading request bodies or opening database contexts.

The independent original external mikrotik-billing application is outside this VendoOS release. Its imported copy is removed here.
