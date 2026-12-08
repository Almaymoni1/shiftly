#!/usr/bin/env bash
# First-time setup on the server (Linux, or Ubuntu in WSL2 on Windows). Safe to re-run: it only
# creates what is missing and never replaces an existing secret or key.
#
#   APP_HOST=app.example.sa API_HOST=api.example.sa ACME_EMAIL=it@example.sa bash scripts/install.sh
#
# What it does: generates secrets (./secrets, chmod 600) → builds images → starts Postgres, Redis,
# ClamAV, Vault → initialises and unseals Vault (first run prints the unseal keys ONCE) → prepares
# Vault's key and app role → applies database migrations → starts everything → checks HTTPS.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
command -v docker >/dev/null || { echo "Docker is not installed (see README)"; exit 1; }
docker compose version >/dev/null || { echo "docker compose v2 is required"; exit 1; }

say "settings (.env)"
if [ ! -f .env ] && [ "${FUNNEL:-}" = 1 ]; then
  # Tailscale Funnel: one name from Tailscale, web on 443 and the API on 8443.
  command -v tailscale >/dev/null || { echo "Tailscale is not installed (see README §Funnel)"; exit 1; }
  ts=$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
  [ -n "$ts" ] || { echo "run: sudo tailscale up"; exit 1; }
  APP_HOST=$ts; API_HOST=$ts:8443; ACME_EMAIL=unused@funnel.invalid
  EXTRA_ENV="COMPOSE_FILE=docker-compose.yml:docker-compose.funnel.yml"
fi
if [ ! -f .env ]; then
  : "${APP_HOST:?set APP_HOST, e.g. app.example.sa}" "${API_HOST:?set API_HOST, e.g. api.example.sa}"
  case "$APP_HOST" in
    *.localhost) ACME_EMAIL=${ACME_EMAIL:-test@localhost.invalid} ;;   # test install: Caddy's internal CA
    *) : "${ACME_EMAIL:?set ACME_EMAIL — the certificate authority sends expiry warnings there}" ;;
  esac
  cat > .env <<ENV
APP_HOST=$APP_HOST
API_HOST=$API_HOST
ACME_EMAIL=${ACME_EMAIL:-}
BACKUP_DIR=${BACKUP_DIR:-./backups}
BACKUP_KEEP_DAYS=14
${EXTRA_ENV:-}
ENV
fi
set -a; . ./.env; set +a
mkdir -p secrets "${BACKUP_DIR}"; chmod 700 secrets

say "secrets"
rnd() { head -c 32 /dev/urandom | base64 | tr -d '/+=\n' | cut -c1-40; }
for s in postgres_password app_user_password redis_password backup_passphrase; do
  [ -s "secrets/$s" ] || rnd > "secrets/$s"
done
[ -s secrets/database_url_app ] || printf 'postgres://app_user:%s@postgres:5432/shiftly' "$(cat secrets/app_user_password)" > secrets/database_url_app
[ -s secrets/redis_url ] || printf 'redis://:%s@redis:6379' "$(cat secrets/redis_password)" > secrets/redis_url
[ -s secrets/jwt_private_key.pem ] || openssl genpkey -algorithm ed25519 -out secrets/jwt_private_key.pem
touch secrets/vault_secret_id
# Docker secrets are read by uid 1000 (node) inside the containers.
chmod 644 secrets/* ; chmod 700 secrets

say "build images (first time takes a few minutes)"
# placeholders so compose can parse before Vault is set up
export VAULT_ROLE_ID="${VAULT_ROLE_ID:-pending}" PLATFORM_DEK_WRAPPED="${PLATFORM_DEK_WRAPPED:-pending}"
docker compose build

say "start data services"
docker compose up -d postgres redis clamav vault
vstatus() { docker compose exec -T vault vault status -format=json 2>/dev/null || true; }
for _ in $(seq 1 30); do vstatus | grep -q '"initialized"' && break; sleep 1; done

if vstatus | grep -q '"initialized": false'; then
  say "initialise Vault (one time)"
  docker compose exec -T vault vault operator init -key-shares=3 -key-threshold=2 -format=json > secrets/vault-init.json
  chmod 600 secrets/vault-init.json
  cat <<'MSG'

  ┌──────────────────────────────────────────────────────────────────────────────┐
  │ secrets/vault-init.json holds Vault's 3 unseal keys and the root token.       │
  │ Copy it to TWO offline places (e.g. two USB drives in a safe), then DELETE it │
  │ from this server. Any 2 of the 3 keys open Vault after a restart.             │
  │ Lose them and the encrypted fields (ID, IBAN, salary, MFA) are unrecoverable. │
  └──────────────────────────────────────────────────────────────────────────────┘
MSG
fi
bash scripts/unseal.sh

if [ ! -s secrets/vault_secret_id ] || ! grep -q '^PLATFORM_DEK_WRAPPED=vault:' .env; then
  say "prepare Vault key and app role"
  root=$(sed -n 's/.*"root_token": *"\([^"]*\)".*/\1/p' secrets/vault-init.json 2>/dev/null || true)
  [ -n "$root" ] || read -rsp "Vault root token: " root
  grep -E '^(VAULT_ROLE_ID|PLATFORM_DEK_WRAPPED)=' .env > secrets/vault.env 2>/dev/null || true
  [ -s secrets/vault_secret_id ] && echo "VAULT_SECRET_ID=$(cat secrets/vault_secret_id)" >> secrets/vault.env
  docker compose run --rm --no-deps --user root -e VAULT_ADDR=http://vault:8200 -e VAULT_TOKEN="$root" \
    -v "$PWD/secrets:/out" --entrypoint sh migrate -c \
    "sh deploy/onprem/scripts/vault-setup.sh /out/vault.env && chown $(id -u):$(id -g) /out/vault.env"
  sed -n 's/^VAULT_SECRET_ID=//p' secrets/vault.env > secrets/vault_secret_id
  sed -i '/^VAULT_ROLE_ID=/d;/^PLATFORM_DEK_WRAPPED=/d' .env
  grep -E '^(VAULT_ROLE_ID|PLATFORM_DEK_WRAPPED)=' secrets/vault.env >> .env
  rm -f secrets/vault.env; chmod 644 secrets/vault_secret_id
  unset root
fi
set -a; . ./.env; set +a

say "database migrations"
docker compose run --rm migrate

say "start Shiftly"
docker compose up -d
if grep -q '^COMPOSE_FILE=.*funnel' .env; then
  say "publish through Tailscale Funnel (HTTPS)"
  sudo tailscale funnel --bg --https=443 http://127.0.0.1:3000
  sudo tailscale funnel --bg --https=8443 http://127.0.0.1:4000
fi
for _ in $(seq 1 90); do
  curl -fsS ${CURL_INSECURE:+-k} "https://${API_HOST}/health" >/dev/null 2>&1 && break; sleep 2
done
curl -fsS ${CURL_INSECURE:+-k} "https://${API_HOST}/health" && echo
say "ready: https://${APP_HOST}  — next: schedule scripts/backup.sh daily (README)"
