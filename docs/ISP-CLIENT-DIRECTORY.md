# Simple client directory and billing

Open **ISP → Customers**. Select the branch, then use **Add client**.

1. Enter the client and installation address.
2. Select the plan and gateway. Choose **Prepaid** (pay before service) or **Postpaid** (bill after the service month).
3. Use **Every month · plan policy**, or choose custom payment and grace days. Generate the PPPoE account or enter it manually, then press **Done**.

Installation completion starts that saved monthly agreement automatically. Future invoices, overdue cutoff and confirmed-payment reconnection run in the background. Existing clients keep their saved agreements. Administrator holds and closed services remain in force.

## Read the directory

The directory includes every client in the selected branch, with search and pages of 25, 50 or 100 records. It does not stop at the old 1,000-client limit.

Use the **Connection** filter for Online, Offline or Suspended. Use **Billing** for Due, Overdue or Non-payment. Both filters combine with search: **Offline + Overdue** shows clients matching both. Counts and pages cover every matching client in the branch, including records beyond the current page. **Clear filters** resets the two status selections while keeping your search. Changing branch resets both filters. Unknown and Suspending remain visible under All connections. Removed clients keep the billing filter; their connection selector is disabled.

**Connection** and **Billing** are separate columns:

| Label | Meaning |
| --- | --- |
| Online | A fresh active PPPoE session, or fresh RADIUS accounting with a valid lease and current gateway report |
| Offline | A current PPPoE gateway report has no active session, or installation/billing has not started |
| Suspended | The service is blocked by its billing policy, an administrator hold, disabled billing or a closed service |
| Suspending | Access is blocked, but a fresh session is still being terminated |
| Unknown | The gateway/session evidence is stale, absent, or insufficient; a DHCP lease alone is not proof of reachability |
| Due | An unpaid invoice has not passed its due date |
| Overdue | An unpaid invoice has passed its due date, including subscription invoices still within allowed grace |
| Non-payment | An unpaid recurring subscription is overdue and its allowed access has expired |
| Paid / Current | No outstanding invoice; postpaid clients may be current before the first invoice |
| Not started | No billing agreement or invoice yet |

Due dates use Asia/Manila calendar days. The whole due date is available for payment. A manual invoice does not by itself authorize cutting off an otherwise eligible subscription.

## Client actions

- **Pay** opens the oldest unpaid invoice with its exact balance. Record the amount received and verify the funds. Partial payments reduce debt; access requires the saved subscription rules to be satisfied.
- **Reconnect** rechecks eligibility and queues an access update if needed. It cannot bypass unpaid terms, administrator holds or closed services. Only fresh gateway/session evidence produces Online.
- **SOA** shows opening balance, invoices, receipts, running balances and closing balance for a selected period. The current outstanding amount is shown separately. Print SOA uses the displayed period; shorten very large periods rather than silently truncating transactions.
- **Edit** updates contact details with a revision check.
- **Remove** archives the client, stops future recurring billing, disables portal login and queues access suspension. Invoices and receipts remain available in **Removed clients**.
- **Restore** restores the client record. Billing and service access remain disabled until reviewed.

Only administrators can edit, remove, restore or request reconnection. Read-only staff can view their assigned branches and statements.
