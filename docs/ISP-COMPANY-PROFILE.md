# Shared company details

**Settings → Company details** edits one company profile shared by all branches. Branch names and areas remain separate. An owner can save company metadata on the central controller. Administrators and other users with access to the selected branch can read the profile. Edge controllers expose it without write access.

The profile includes display name, legal name, address, contact phone, email, website and an optional existing local logo. It contains no tax rates, tax registration identifier, currency, billing rules or payroll calculations. Company metadata changes do not modify the customer portal branding settings.

## Defaults and revision control

Before the first save, `configured:false` and `profile.revision:0` describe an unpersisted draft. Display name comes from existing branding, then effective tax registration metadata, then the main or earliest branch. Legal name and address use the effective tax registration metadata where available; address can fall back to the main branch area. Unknown contacts remain blank. Reading defaults creates no record.

The first save uses `expected_revision:0` and creates revision 1. Later saves require the exact current revision. A shared transaction lock prevents two branches from overwriting each other's company edits. A conflicting save returns HTTP 409 and requires a fresh read. The owner supplies a UUID `request_id`; retrying the exact request returns its stored result with `replayed:true`. Reusing it for different data is rejected. Saves append `erp.company_profile.saved` to the existing audit log.

## API

`GET /api/admin/isp/company-profile?branch=<uuid>` returns:

```json
{
  "scope": "company",
  "configured": true,
  "profile": {
    "display_name": "Display name",
    "legal_name": "Registered legal name",
    "address": "Company address",
    "phone": "+63 917 123 4567",
    "email": "office@example.test",
    "website": "https://example.test",
    "logo_url": "",
    "revision": 1,
    "updated_by": "owner",
    "updated_at": "2026-12-14T00:00:00.000Z"
  },
  "logo_options": [],
  "permissions": { "manage": true }
}
```

`POST /api/admin/isp/company-profile-save?branch=<uuid>` accepts `request_id`, `expected_revision` and all seven metadata fields. Its response has the same shape plus `replayed`. Responses are `Cache-Control: no-store`.

Display name is required and limited to 160 characters; legal name to 200, address to 500, phone to 60, email to 254, website and logo URL to 300. Address accepts line breaks. Contacts must use valid phone/email forms, and websites must be absolute HTTP(S) URLs without credentials. Unknown fields and control characters are rejected on the server.

The logo must be empty or an exact member of `logo_options`. Options contain existing bundled logos and, when present, the current local branding logo. Files must resolve inside the public assets directory or the configured data directory's `portal-assets` directory, be nonempty image files of at most 2 MiB, and use an allowed image extension. Remote URLs, data URLs, traversal and arbitrary uploaded files are rejected. This module creates no uploads and makes no outbound requests.

## Document headers

Invoice, statement, report and payslip read DTOs include `company` with current display metadata. The print renderer escapes names and contacts, uses an allowed local logo path and prints the current display name in the footer. `VendoPrint.setCompany(profile)` supplies the same current metadata for reports assembled in the UI; `setCompany(null)` clears it on logout. An explicit document `company` field takes precedence. The embedded Billing workspace reads the same profile and passes it to its shared print renderer; its existing company-name consumers escape dynamic text.

This is current header metadata. Issued invoice records, immutable tax snapshots, posted accounting entries, approved payroll runs and frozen employee details keep their original values. Tax registration data shown with an issued invoice still comes from that invoice's tax snapshot. Changing the profile cannot change its tax, total, payment history or recipient.

## Verification

`node --test test/isp-company-profile.test.js test/isp-documents.test.js test/isp-erp-payroll.test.js` covers strict metadata and local asset validation, escaped headers, derived defaults without writes, owner-only saves, branch access, stable retries, concurrent revision conflicts, edge write rejection and actual PostgreSQL document/payslip reads. Native cases require `TEST_DATABASE_URL` and use isolated random schemas. The company suite compares complete invoice, tax, payroll and accounting records before and after a profile change.
