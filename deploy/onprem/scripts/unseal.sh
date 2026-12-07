#!/usr/bin/env bash
# Opens Vault after a restart (Vault starts sealed: the API waits until it is unsealed).
# Asks for 2 of the 3 unseal keys. If secrets/vault-init.json is still on this machine (first
# install, or a test machine) it is used instead — move it offline for real data.
set -euo pipefail
cd "$(dirname "$0")/.."
st() { docker compose exec -T vault vault status -format=json 2>/dev/null || true; }
if st | grep -q '"sealed": false'; then echo "Vault is already unsealed"; exit 0; fi
if [ -s secrets/vault-init.json ]; then
  mapfile -t keys < <(sed -n '/"unseal_keys_b64"/,/]/p' secrets/vault-init.json | grep -o '"[A-Za-z0-9+/=]\{20,\}"' | tr -d '"' | head -2)
else
  read -rsp "Unseal key 1: " k1; echo; read -rsp "Unseal key 2: " k2; echo; keys=("$k1" "$k2")
fi
for k in "${keys[@]}"; do docker compose exec -T vault vault operator unseal "$k" >/dev/null; done
st | grep -q '"sealed": false' && echo "Vault unsealed" || { echo "Vault is still sealed"; exit 1; }
docker compose restart api worker >/dev/null 2>&1 || true
