#!/usr/bin/env sh
# Prepares Vault for Shiftly (idempotent). Needs an admin token in VAULT_TOKEN and VAULT_ADDR.
#   - Transit engine + key "shiftly" (AES-256-GCM, not exportable, cannot be deleted)
#   - Policy "shiftly-app": encrypt/decrypt with that key, nothing else
#   - AppRole "shiftly-app" with that policy
#   - Writes VAULT_ROLE_ID, VAULT_SECRET_ID and PLATFORM_DEK_WRAPPED into the secrets file given as
#     $1 — ONLY the ones missing from it. Never regenerate PLATFORM_DEK_WRAPPED once users have
#     set up MFA: their authenticator secrets are encrypted with it.
# Usage: VAULT_ADDR=… VAULT_TOKEN=<admin> vault-setup.sh /path/to/secrets.env
set -eu
: "${VAULT_ADDR:?}" "${VAULT_TOKEN:?}"
OUT=${1:?usage: vault-setup.sh <secrets.env>}
touch "$OUT"; chmod 600 "$OUT"
missing() { ! grep -q "^$1=" "$OUT"; }
V() { method=$1; path=$2; shift 2
  curl -fsS ${VAULT_CACERT:+--cacert "$VAULT_CACERT"} -X "$method" -H "X-Vault-Token: $VAULT_TOKEN" \
       -H 'content-type: application/json' "$VAULT_ADDR/v1/$path" "$@"; }
has() { V GET "$1" >/dev/null 2>&1; }

has sys/mounts/transit || V POST sys/mounts/transit -d '{"type":"transit"}' >/dev/null
has transit/keys/shiftly || V POST transit/keys/shiftly -d '{"type":"aes256-gcm96","exportable":false,"allow_plaintext_backup":false}' >/dev/null
V POST transit/keys/shiftly/config -d '{"deletion_allowed":false}' >/dev/null

V PUT sys/policies/acl/shiftly-app -d '{"policy":"path \"transit/encrypt/shiftly\" { capabilities = [\"update\"] }\npath \"transit/decrypt/shiftly\" { capabilities = [\"update\"] }"}' >/dev/null

has sys/auth/approle || V POST sys/auth/approle -d '{"type":"approle"}' >/dev/null
V POST auth/approle/role/shiftly-app -d '{"token_policies":["shiftly-app"],"token_ttl":"1h","token_max_ttl":"4h","secret_id_ttl":"0","bind_secret_id":true}' >/dev/null

if missing VAULT_ROLE_ID; then
  echo "VAULT_ROLE_ID=$(V GET auth/approle/role/shiftly-app/role-id | sed -n 's/.*"role_id":"\([^"]*\)".*/\1/p')" >> "$OUT"
fi
if missing VAULT_SECRET_ID; then
  echo "VAULT_SECRET_ID=$(V POST auth/approle/role/shiftly-app/secret-id -d '{}' | sed -n 's/.*"secret_id":"\([^"]*\)".*/\1/p')" >> "$OUT"
fi
if missing PLATFORM_DEK_WRAPPED; then
  plain=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
  echo "PLATFORM_DEK_WRAPPED=$(V POST transit/encrypt/shiftly -d "{\"plaintext\":\"$plain\"}" | sed -n 's/.*"ciphertext":"\([^"]*\)".*/\1/p')" >> "$OUT"
  unset plain
fi
echo "vault-setup: done ($OUT)"
