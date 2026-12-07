#!/usr/bin/env bash
# Runs the integration suites with the REAL libraries (NestJS, pg, ioredis, argon2, ExcelJS).
# Each suite starts from a freshly migrated database with fake seed data.
# Needs: PostgreSQL (PGHOST/PGPORT/PGUSER/PGPASSWORD for the superuser) and Redis (REDIS_URL).
# Usage (from the repo root): bash apps/api/test/integration/run.sh [suite ...]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
SUITES=("${@:-validation api-integration security-attacks import-edge excel vault perf}")
read -r -a SUITES <<< "${SUITES[*]}"
fail=0
for s in "${SUITES[@]}"; do
  echo "::group::$s"
  bash "$ROOT/db/tests/run.sh" > /dev/null
  if (cd "$ROOT/apps/api" && node --import tsx --test --test-reporter=spec "test/integration/$s.test.ts"); then
    echo "::endgroup::"; echo "PASS $s"
  else
    echo "::endgroup::"; echo "FAIL $s"; fail=1
  fi
done
exit $fail
