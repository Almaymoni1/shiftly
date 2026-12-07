#!/usr/bin/env bash
# Runs inside the `backup` service. One encrypted archive per run:
#   db.dump (pg_dump custom format) + files.tar (uploads) + vault.tar (Vault's encrypted storage)
# encrypted with GPG (AES-256) using the backup passphrase, then old archives are pruned.
# Without Vault's data AND its unseal keys, encrypted fields (national ID, IBAN, salary, MFA) can't
# be restored — keep the unseal keys offline, separately from these backups.
set -euo pipefail
ts=$(date -u +%Y%m%dT%H%M%SZ)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
export PGPASSWORD="$(cat /run/secrets/postgres_password)"
pg_dump -Fc -f "$work/db.dump"
pg_restore --list "$work/db.dump" > /dev/null          # the dump is readable
tar -C /data/files -cf "$work/files.tar" .
tar -C /data/vault -cf "$work/vault.tar" .
tar -C "$work" -cf "$work/bundle.tar" db.dump files.tar vault.tar
out="/backups/shiftly-$ts.tar.gpg"
gpg --batch --yes --quiet --symmetric --cipher-algo AES256 --s2k-digest-algo SHA512 \
    --passphrase-file /run/secrets/backup_passphrase -o "$out" "$work/bundle.tar"
(cd /backups && sha256sum "$(basename "$out")" > "$(basename "$out").sha256")
# readable only by the owner of the backup folder on the host (so they can copy it off-site)
chown "$(stat -c %u:%g /backups)" "$out" "$out.sha256"
chmod 600 "$out" "$out.sha256"
find /backups -name 'shiftly-*.tar.gpg*' -mtime +"${KEEP_DAYS:-14}" -delete
echo "backup written: $(basename "$out") ($(du -h "$out" | cut -f1))"
