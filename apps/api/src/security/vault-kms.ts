// KeyManager backed by HashiCorp Vault's Transit engine, for on-premises hosting.
// The key-encryption key lives only inside Vault: we send a data key in, get "vault:vN:…" back,
// and store that. Vault logs every use, and `vault write -f transit/keys/<name>/rotate` rotates
// the KEK without re-encrypting stored data (old versions still decrypt; rewrap is optional).
//
// Authentication: AppRole (role_id + secret_id) in production; a static token only for dev/CI.
import { readFileSync } from 'node:fs';
import type { KeyManager } from './field-crypto.ts';

export interface VaultSettings {
  addr: string;                 // e.g. https://vault:8200
  transitKey: string;           // e.g. shiftly
  mount?: string;               // default "transit"
  roleId?: string | undefined;
  secretId?: string | undefined;
  token?: string | undefined;   // dev/CI only
  caFile?: string | undefined;  // internal CA for Vault's TLS certificate
}

export class VaultKeyManager implements KeyManager {
  readonly kekId: string;
  private token: string | undefined;
  private tokenUntil = 0;
  private readonly mount: string;

  constructor(private readonly s: VaultSettings) {
    if (!s.token && !(s.roleId && s.secretId)) throw new Error('Vault: set VAULT_ROLE_ID + VAULT_SECRET_ID (or VAULT_TOKEN in dev/CI)');
    this.mount = s.mount ?? 'transit';
    this.kekId = `vault:${this.mount}/${s.transitKey}`;
    if (s.caFile) process.env.NODE_EXTRA_CA_CERTS ??= s.caFile;   // read by Node at startup; documented in deploy/onprem
  }

  async wrap(dek: Buffer): Promise<Buffer> {
    const r = await this.call(`/v1/${this.mount}/encrypt/${this.s.transitKey}`, { plaintext: dek.toString('base64') });
    return Buffer.from(String(r.ciphertext), 'utf8');
  }

  async unwrap(wrapped: Buffer, kekId: string): Promise<Buffer> {
    if (kekId !== this.kekId) throw new Error(`unknown KEK ${kekId}`);
    const r = await this.call(`/v1/${this.mount}/decrypt/${this.s.transitKey}`, { ciphertext: wrapped.toString('utf8') });
    const dek = Buffer.from(String(r.plaintext), 'base64');
    if (dek.length !== 32) throw new Error('Vault returned a key of the wrong length');
    return dek;
  }

  private async login(): Promise<string> {
    if (this.s.token) return this.s.token;
    if (this.token && Date.now() < this.tokenUntil) return this.token;
    const res = await fetch(`${this.s.addr}/v1/auth/approle/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role_id: this.s.roleId, secret_id: this.s.secretId }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Vault login failed (${res.status})`);   // never echo the body: it may hold secrets
    const auth = (await res.json() as { auth: { client_token: string; lease_duration: number } }).auth;
    this.token = auth.client_token;
    this.tokenUntil = Date.now() + Math.max(30, auth.lease_duration - 60) * 1000;   // renew a minute early
    return this.token;
  }

  private async call(path: string, body: unknown, retry = true): Promise<Record<string, unknown>> {
    const token = await this.login();
    const res = await fetch(`${this.s.addr}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-vault-token': token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    if (res.status === 403 && retry && !this.s.token) { this.token = undefined; return this.call(path, body, false); }
    if (!res.ok) throw new Error(`Vault ${path.split('/')[3]} failed (${res.status})`);
    return (await res.json() as { data: Record<string, unknown> }).data;
  }
}

/** Reads a secret from the validated config: NAME, or the file named in NAME_FILE (Docker secrets). */
export function secretFrom(config: object, name: string): string | undefined {
  const c = config as Record<string, unknown>;
  if (typeof c[name] === 'string' && c[name]) return c[name] as string;
  const f = c[`${name}_FILE`];
  if (typeof f !== 'string') return undefined;
  return readFileSync(f, 'utf8').trim();
}
