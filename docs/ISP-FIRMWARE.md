# Controlled ONU firmware updates

Firmware is optional. No vendor image is included, no device model is automatically qualified, and discovery or enrollment never queues an update.

## Operator flow

1. Obtain an image and release instructions from the manufacturer for the exact manufacturer, model, OUI, product class, hardware revision and installed firmware version. Record the source reference and target version. Do not use an image merely because the enclosure looks similar.
2. Register the image metadata and upload its binary contents. The server accepts up to 40 MiB and checks both the registered length and SHA-256. Metadata and bytes cannot be replaced after approval or revocation.
3. Review the exact identity and image provenance, record a reason, and explicitly approve. Approval records an immutable package revision. Revocation blocks future dispatch and download authorization; a device that already fetched an image may continue applying it.
4. Preview a branch-scoped rollout. Every selected ONU must have complete matching identity, a current customer-service assignment, recent ACS contact, and no conflicting or unreviewed uncertain task. Choose a maintenance window, one to ten canaries and a bounded batch size.
5. Save the plan, then start it separately. Only the canaries are admitted first. The system requires an actual later device Inform reporting the target firmware version; disappearance of an ACS task is insufficient.
6. Review the real canary result, including subscriber service, before explicitly expanding. Additional tasks are bounded by the batch size and the maintenance window. Faults, uncertainty, missing evidence, changed identity and timeouts pause further admission.

Pause prevents later dispatch; cancellation cancels only unsent work. Submitted tasks remain visible and their results continue to be tracked. There is no automatic retry of an ambiguous submission or automatic firmware downgrade. Review an uncertain device physically or through its manufacturer-supported management path before creating another plan.

## Storage and private delivery

Images use SHA-256 filenames under `DATA_DIR/isp-firmware`, private directory permissions and immutable file permissions. Registration is request-idempotent, uploads are streamed, and an existing image can only be accepted again if its registered digest matches. Unsafe symlinks, unexpected ownership, write permissions and checksum changes block use.

The queue encrypts the Download task containing a random per-job capability filename. PostgreSQL stores only its token hash outside that encrypted task. Admin metadata and audit events contain neither the filename/token nor filesystem paths. A grant requires the exact approved package revision, current device assignment, admitted job, active maintenance window and unexpired authorization.

The existing private HTTPS ingress accepts only an exact opaque `/firmware/<capability>.bin` GET or HEAD request and forwards it to the fixed loopback application route. It does not forward browser authorization, cookies or identity headers. The internal route separately rejects non-loopback callers. Byte ranges are bounded to the image size.

## Local ACS reconciliation

The root reconciliation worker invokes `deploy/debian/sync-genieacs-firmware.py` with a bounded JSON stdin request containing only `address` and `port`. The address must already belong to the server and match the existing private ACS ingress and certificate. The helper uses the existing ACS installer lock, makes protected backups, and installs the deployed proxy source only when changed. It configures `GENIEACS_FS_URL_PREFIX` on `vendo-acs-cwmp`, verifies the active process environment and trusted HTTPS route, and rolls back failed or interrupted changes.

The non-secret readiness file is `/run/debian-vendoos/acs-firmware-status.json`, root-owned mode 0644 in a protected root-owned directory. Admission expires readiness after 120 seconds; the root worker must refresh it regularly. A ready delivery route proves transport readiness, not compatibility with any ONU model.

The optional systemd writable paths must exist before enabling the hardened reconciliation service: `/opt/vendo-acs-ingress`, `/etc/systemd/system/vendo-acs-cwmp.service.d`, `/etc/vendo-acs/firmware-migrations`, and the existing protected runtime directories. This helper installs no packages and opens no listener.

## Verification

`test/isp-firmware.test.js` includes pure validation checks and a native PostgreSQL test using a random disposable schema and explicitly fake bytes. The native test covers concurrent registration, upload/review, exact identity, canary evidence, expansion, bounded admission, uncertainty, cancellation, private delivery, revocation and edge fencing. POSIX storage tests require Linux.

`test/isp-firmware-delivery.test.cjs` uses isolated loopback HTTP/TLS servers to verify binary streaming, strict route matching and header isolation. Its Python helper rehearsal uses temporary files and mocked system commands to verify idempotency and rollback. Neither test contacts or flashes an actual ONU.
