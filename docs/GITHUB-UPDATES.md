# GitHub application updates

Open **System → Updates** using an Owner or Admin account. Click **Check for updates**, review the pinned commit, then **Update from GitHub**. Checking does not install anything. GitHub checks share a 60-second cache; ordinary status polling does not contact GitHub.

Updates use only `kentsaranillo/UBUNTU-VENDO`, branch `main`. The worker independently verifies that the requested SHA still matches main, downloads that exact commit, rejects unsafe archives, checks syntax and installs production dependencies before maintenance. There is no user-selectable repository or shell command.

Active coin insertion prevents maintenance. Once preparation finishes, the worker pauses writes, stops the four application/synchronizer services, checks coin activity again, takes a PostgreSQL custom-format dump, installs source, restarts services and verifies health. Network addressing, secrets, uploaded images, application data and installed station firmware are preserved. Updating the controller does not flash ESP hardware.

Progress and a durable recovery journal survive controller restarts. Interrupted jobs resume or roll back after reboot. Failed startup restores the application, dependencies and service definitions; PostgreSQL is not automatically rewound because that could erase customer transactions. A future incompatible database migration may require an administrator to restore the retained dump. Review release compatibility before installation.

Backups are stored under `/var/backups/debian-vendoos`: `github-<job>.dump` is listed in Admin Backups, and `github-<job>/` contains the previous source and unit files. These copies contain private runtime firmware and dependencies; the source directory is root-only. Use the backup module's retention controls for dumps; source rollback directories require administrator cleanup after verification.

The updater is a root oneshot service activated by `vendo-update.path`. The web account can submit a small validated request, but cannot modify the worker or persistent status. Owner/Admin permissions are checked by the API; Viewers can read status, while Technicians, Sellers and Collectors cannot install updates. Requests are audited as `system.update_requested`. GitHub access and the npm registry need working server internet access; private repositories are not supported.

For an existing installation, the feature requires installing the new source, `vendo-update.service`, `vendo-update.path`, the update tmpfiles configuration and the revised controller service. Enable the path after creating the tmpfiles directories and reloading systemd. The fresh installer performs this automatically. Do not run the fresh installer over an existing server.

Validation includes Node helper tests, sandbox Python worker rehearsals (success, failed health rollback, interrupted installation recovery, coin guard, offline download and unsafe archive rejection), PostgreSQL integration tests and desktop/mobile browser checks. The Python fixtures mock system commands and use temporary paths; they never stop real services.
