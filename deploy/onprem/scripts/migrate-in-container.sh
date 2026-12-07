#!/usr/bin/env bash
# Runs inside the `migrate` service: applies migrations as the owner, then sets app_user's password
# from the secret (never on the command line, never in the image).
set -euo pipefail
export PGPASSWORD="$(cat /run/secrets/postgres_password)"
DATABASE_URL_MIGRATOR="postgresql://owner@${PGHOST}:5432/${PGDATABASE}" bash db/migrate.sh
printf "ALTER ROLE app_user PASSWORD :'pw';\n" | psql -X -q -v ON_ERROR_STOP=1 -v pw="$(cat /run/secrets/app_user_password)"
echo "app_user password set"
