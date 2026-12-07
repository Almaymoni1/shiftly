#!/usr/bin/env bash
# Builds a throwaway database, applies every migration and the fake seed as the migrator,
# then runs each db/tests/*.sql as app_user — the same role and limits the API runs with.
# Usage: PGHOST=... PGPORT=... PGUSER=<superuser> bash db/tests/run.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${TEST_DB:-shiftly_test}"
psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"
DATABASE_URL_MIGRATOR="postgresql:///$DB?host=${PGHOST:-localhost}&port=${PGPORT:-5432}&user=${PGUSER:-owner}" bash migrate.sh
psql -X -q -v ON_ERROR_STOP=1 -d "$DB" -f dev-roles.sql -f seed/dev_seed.sql
for t in tests/*.sql; do
  # app_user has its own password (db/dev-roles.sql); needed where Postgres requires passwords (CI).
  PGPASSWORD="${APP_USER_PASSWORD:-app_dev_only}" psql -X -q -o /dev/null -v ON_ERROR_STOP=1 -d "$DB" -U app_user -f "$t"
done
echo "database tests: all passed"
