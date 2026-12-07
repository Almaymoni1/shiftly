// Envelope encryption for sensitive fields (national ID, IBAN, salary, hourly rate, TOTP secrets).
//
//   KMS key (KEK, never leaves the KMS/HSM)
//     └── wraps one data key (DEK) per tenant, stored in tenant_keys.wrapped_dek
//           └── encrypts each field with AES-256-GCM
//
// The ciphertext is bound to its tenant and column through GCM's additional data, so a value
// copied into another company's row or another column fails to decrypt instead of leaking.
// Exact-match search (e.g. "find by national ID") uses an HMAC "blind index" with a key
// derived from the DEK; the plaintext is never stored or logged.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

const FORMAT_V1 = 1;
const IV_LEN = 12;
const TAG_LEN = 16;

/** Wraps/unwraps data keys. Production: cloud KMS in the Saudi region. Local dev: DevKms. */
export interface KeyManager {
  readonly kekId: string;
  wrap(dek: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer, kekId: string): Promise<Buffer>;
}

/** Development-only KEK from DEV_KEK_BASE64. Refuses to start in production. */
export class DevKeyManager implements KeyManager {
  readonly kekId = 'dev-local-v1';
  private readonly kek: Buffer;
  constructor(kekBase64: string | undefined, env = process.env.NODE_ENV) {
    if (env === 'production') throw new Error('DevKeyManager must not be used in production');
    const k = Buffer.from(kekBase64 ?? '', 'base64');
    if (k.length !== 32) throw new Error('DEV_KEK_BASE64 must be 32 bytes, base64-encoded');
    this.kek = k;
  }
  async wrap(dek: Buffer): Promise<Buffer> {
    return seal(this.kek, dek, Buffer.from(`kek:${this.kekId}`));
  }
  async unwrap(wrapped: Buffer, kekId: string): Promise<Buffer> {
    if (kekId !== this.kekId) throw new Error(`unknown KEK ${kekId}`);
    return open(this.kek, wrapped, Buffer.from(`kek:${this.kekId}`));
  }
}

function seal(key: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
  c.setAAD(aad);
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

function open(key: Buffer, sealed: Buffer, aad: Buffer): Buffer {
  if (sealed.length < IV_LEN + TAG_LEN) throw new Error('ciphertext too short');
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
  d.setAAD(aad);
  d.setAuthTag(sealed.subarray(IV_LEN, IV_LEN + TAG_LEN));
  return Buffer.concat([d.update(sealed.subarray(IV_LEN + TAG_LEN)), d.final()]);
}

export type SensitiveField = 'national_id' | 'iban' | 'salary' | 'hourly_rate' | 'totp_secret';

/** One tenant's unwrapped data key, held in memory only for the length of a request/job. */
export class TenantCipher {
  private readonly tenantId: string;
  private readonly keyVersion: number;
  private readonly dek: Buffer;
  constructor(tenantId: string, keyVersion: number, dek: Buffer) {
    if (dek.length !== 32) throw new Error('DEK must be 32 bytes');
    this.tenantId = tenantId;
    this.keyVersion = keyVersion;
    this.dek = dek;
  }

  private aad(field: SensitiveField): Buffer {
    return Buffer.from(`${this.tenantId}|${field}|v${this.keyVersion}`);
  }

  /** Layout: [format:1][keyVersion:2][iv:12][tag:16][ciphertext] */
  encrypt(field: SensitiveField, plaintext: string): Buffer {
    const header = Buffer.alloc(3);
    header.writeUInt8(FORMAT_V1, 0);
    header.writeUInt16BE(this.keyVersion, 1);
    return Buffer.concat([header, seal(this.dek, Buffer.from(plaintext, 'utf8'), this.aad(field))]);
  }

  decrypt(field: SensitiveField, data: Buffer): string {
    if (data.length < 3 + IV_LEN + TAG_LEN) throw new Error('ciphertext too short');
    if (data.readUInt8(0) !== FORMAT_V1) throw new Error('unknown ciphertext format');
    const version = data.readUInt16BE(1);
    if (version !== this.keyVersion) throw new KeyVersionMismatch(version);
    return open(this.dek, data.subarray(3), this.aad(field)).toString('utf8');
  }

  /** Deterministic keyed hash for exact-match lookups and uniqueness. */
  blindIndex(field: SensitiveField, normalized: string): Buffer {
    const key = Buffer.from(hkdfSync('sha256', this.dek, Buffer.from(this.tenantId), `blind-index:${field}`, 32));
    return createHmac('sha256', key).update(normalized, 'utf8').digest();
  }
}

/** Thrown when a value was written under an older key; the caller loads that version (key rotation). */
export class KeyVersionMismatch extends Error {
  readonly version: number;
  constructor(version: number) { super(`ciphertext uses key version ${version}`); this.version = version; }
}

export function newDataKey(): Buffer {
  return randomBytes(32);
}
