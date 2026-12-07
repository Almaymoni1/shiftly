#!/usr/bin/env bash
# Update to a newer version: back up → pull code → rebuild → migrate → restart.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
bash scripts/backup.sh
git -C ../.. pull --ff-only
docker compose build
docker compose run --rm migrate
docker compose up -d
