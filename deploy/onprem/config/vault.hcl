# Vault for Shiftly's encryption keys. Listens only on the internal Docker network (no published
# port). Data on the vault-data volume is encrypted; it opens only with the unseal keys that
# scripts/install.sh hands to you once — keep them offline, apart from the backups.
storage "file" {
  path = "/vault/file"
}
listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true   # internal network only; see README §security for enabling TLS
}
api_addr      = "http://vault:8200"
ui            = false
disable_mlock = false
