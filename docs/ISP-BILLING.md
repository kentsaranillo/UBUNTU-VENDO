# Automatic monthly billing and activation

Automatic billing is opt-in for each ISP service. Existing coin customers,
voucher purchases and standalone subscriber accounts are not converted or
charged. The service must have a positive monthly fee and an assigned gateway.

## Policy and schedule

The policy sets the subscriber's PPPoE username/password or IPoE MAC, speed,
optional fixed IPv4 address, billing start/day, grace days, roaming and bounded
offline allowance. Passwords use the existing subscriber encryption key and
never appear in ordinary API snapshots, commands or audit records. Blank
password edits preserve the original secret. Enrolled usernames, protocols and
billing anchors cannot be renamed, preventing a policy edit from orphaning an
active account or silently rewriting past billing periods.

Billing uses **Asia/Manila civil dates**. Monthly cycles clamp the selected day
to the last day of short months and return to the original day afterward:
January 31 → February 28/29 → March 31. A term ends at midnight in Manila on
the next cycle date, exclusive. Initial billing starts at the selected date;
the next month uses the selected day. Existing posted invoice amounts do not
change when a service's monthly fee changes.

The worker runs every minute, processes at most 100 policies per pass and
creates at most 12 catchup periods per policy per pass. A manual run uses the
same worker. Each service/period has one immutable invoice reference and one
billing-period record. PostgreSQL transactions and row locks serialize workers;
retries do not duplicate invoices or their financial journal entries.

`enabled=false` stops new invoice generation and disables access. Reenabling
an existing anchored policy catches up previously unbilled periods; use a new
replacement service if the commercial subscription needs a new start date.
`suspended=true` blocks access while monthly billing continues. Closing the
service prevents future invoices and queues access removal. Operators should
choose the setting that matches the customer's commercial agreement.

## Payment and paid access

These services are **monthly prepaid**. A first term with no full payment has
no access and receives no free grace period. Partial payments reduce the
invoice balance but do not purchase a complete term. All earlier invoiced
terms must be paid before a later term extends the entitlement. Payment of an
old expired month does not shift that month into a new future term.

The entitlement is the exclusive end of contiguous fully paid terms, plus the
configured grace of 0–31 days. Grace is therefore possible only after an
already paid term. The gateway receives an absolute expiry; it does not grant
a fresh grace period whenever it reconnects. Manual suspension, disabled
policy and closed service deny access regardless of payment balance.

Recording a verified payment commits its financial transaction first. The
activation reconciler then queues the new desired policy; if that follow-up
fails, the payment remains posted and the minute worker retries reconciliation.
The UI must distinguish **payment recorded**, **activation pending**,
**applied** and **failed**. A worker never marks a service active simply
because an invoice is paid.

## Gateway commands

Every changed desired policy receives a monotonically increasing service
revision and a unique command. Repeated reconciliation with unchanged policy
does not create another command. New commands supersede older pending,
applying or failed revisions. Applied commands remain part of history.

Commands contain the access protocol, username/MAC, optional fixed address,
speeds, enable state and absolute expiry. They contain no password material;
the authenticated gateway delivery layer obtains the current encrypted secret
and transports it only on the protected gateway synchronization path. Gateway
application must acknowledge the matching revision before the central service
is shown active or suspended. Late acknowledgements cannot activate an older
revision over a newer suspension.

PPPoE roaming is enabled explicitly. IPoE MAC policies remain gateway-bound
because a static IP/MAC cannot safely be treated as a shared cross-site login.
Roaming uses this prepaid monthly entitlement; coin time is not converted to
a shared roaming wallet. Bounded offline authorization can never extend the
stored paid expiry.

## API integration

- `GET /api/admin/isp/billing-status?branch=UUID`: public policies, recent
  activation commands and branch billing-run history.
- `POST /api/admin/isp/service-policy?branch=UUID`: owner/admin enrollment or
  policy update. `service_id`, `enabled`, `download_kbps`, `upload_kbps` and
  `billing_start` are required initially; PPPoE also requires username/password.
- `POST /api/admin/isp/billing-run?branch=UUID`: owner/admin reconciliation.

The parent ISP route authenticates users and enforces branch assignments
before invoking the module. Viewer/technician users cannot modify billing.
The encryption key must be retained with database backups when moving servers.
