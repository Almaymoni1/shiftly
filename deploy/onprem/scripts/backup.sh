#!/usr/bin/env bash
# Daily encrypted backup (database + uploaded files + Vault storage) into BACKUP_DIR.
# Schedule it: Linux → `crontab -e`: 30 2 * * * /path/to/deploy/onprem/scripts/backup.sh
#              Windows → see windows/register-tasks.ps1 (runs it inside WSL every night)
# Put BACKUP_DIR on a different disk or a NAS — a backup on the same disk dies with the disk.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
docker compose run --rm backup
