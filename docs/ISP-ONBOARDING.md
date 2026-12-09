# Private branch onboarding and recovery

The customer portal stays HTTP. Gateway synchronization uses a separate private
HTTPS endpoint; no database port or administrator page is exposed on it.

## Controller

1. Open **ISP platform → Gateway setup** as an owner or administrator.
2. Select an assigned private VPN address, enable the listener and save. The
   default port is 3443. DHCP WAN interfaces are excluded. Permit that TCP port
   only through the private branch network.
3. Wait for **Applied**. A failed address change retains the working listener;
   desired and actual addresses are shown separately.
4. Select the branch and use **NMS → Enroll gateway**. Download or copy the
   one-time JSON bundle. Treat it as a credential. Rotation replaces its token
   while preserving the gateway UUID and receipt ownership.

The bundle includes the destination, gateway/controller UUIDs and SHA-256 TLS
certificate fingerprint. The branch verifies the certificate before sending
its credential, then verifies the authenticated identities before transferring
financial events. Redirects are refused. The generated private TLS identity is
persistent; enabling the listener does not replace an existing identity.

## Branch gateway

1. Install this release on an independent gateway with its own PostgreSQL data.
2. Open **ISP platform → Gateway setup**, paste the bundle and save.
3. Wait for the background verification to show **Applied**. A failed candidate
   leaves the previous working configuration active; correct it or retry.
4. Inspect last success, queued receipts/accounting, and failed apply commands.

A controller with local ISP services, invoices or active downstream enrollments
cannot become an edge through this form. Verified branch ownership cannot be
changed here. An explicit data migration is required for reassignment.

Pause preserves branch ownership, encrypted credentials and queued records.
Resume verifies the connection before synchronization restarts. Local coin
sales and paid access keep operating during an outage. Existing bounded RADIUS
offline grants retain their configured expiry; the queue does not extend them.
Central billing and OLT monitoring are not duplicated by an enrolled edge.

## Legacy configuration

Root-only `ISP_CENTRAL_URL`, `ISP_GATEWAY_TOKEN`, `ISP_GATEWAY_PIN` and optional
expected `ISP_GATEWAY_ID` / `ISP_CENTRAL_ID` remain supported until managed setup
is saved. HTTPS without a pin uses normal CA and hostname validation. HTTP is
accepted only for loopback tests. A persisted branch binding remains an edge if
environment credentials disappear, keeping pending records out of local ingest.

## Backup and restore

Retain the PostgreSQL backup, subscriber encryption key, and controller data
directory `isp-sync-tls` containing `certificate.pem` and `private-key.pem`.
Keep keys in a protected backup. Database-only restoration cannot reconstruct
these identities. Restore validation checks the recorded fingerprint even when
the listener is disabled and refuses a mismatched certificate/key pair.

Do not bypass a fingerprint mismatch by replacing the pin blindly. Restore the
original controller TLS files or conduct a planned re-enrollment using the same
gateway identity after verifying the replacement server.
