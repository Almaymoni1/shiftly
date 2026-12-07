#!/usr/bin/env bash
# Applies db/migrations/*.sql in order, once each, inside a transaction per file.
# Records a SHA-256 per file and refuses to continue if an applied migration was edited.
# Usage: DATABASE_URL_MIGRATOR=postgres://... bash db/migrate.sh
set -euo pipefail
cd "$(dirname "$0")"
URL="${DATABASE_URL_MIGRATOR:?set DATABASE_URL_MIGRATOR}"
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
PSQL=(psql "$URL" -v ON_ERROR_STOP=1 -q -X)

"${PSQL[@]}" -c "CREATE TABLE IF NOT EXISTS public.schema_migrations (
  file text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())"

for f in migrations/*.sql; do
  name="$(basename "$f")"
  sum="$(sha256sum "$f" | cut -d' ' -f1)"
  applied="$("${PSQL[@]}" -tA -c "SELECT sha256 FROM public.schema_migrations WHERE file = '$name'")"
  if [[ -n "$applied" ]]; then
    if [[ "$applied" != "$sum" ]]; then
      echo "ERROR: $name was changed after it was applied. Add a new migration instead." >&2
      exit 1
    fi
    continue
  fi
  echo "applying $name"
  "${PSQL[@]}" --single-transaction -f "$f" \
    -c "INSERT INTO public.schema_migrations (file, sha256) VALUES ('$name', '$sum')"
done
echo "migrations up to date"
