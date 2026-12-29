#!/bin/sh
# Configuration is parsed as data. The worker serializes with updates/recovery,
# preserves existing archives, and retains the existing daily .dump contract.
set -eu
umask 077
exec /usr/bin/python3 /opt/debian-vendoos/tools/recovery-system.py daily-backup
