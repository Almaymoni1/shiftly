// TOTP (RFC 6238) for manager MFA with any authenticator app. No external dependency.
// Replay protection: a code's time step is remembered and cannot be used twice.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function newTotpSecret(): Buffer {
  return randomBytes(20);   // 160 bits, as RFC 4226 recommends
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const offset = h[h.length - 1]! & 0x0f;
  const bin = ((h[offset]! & 0x7f) << 24) | (h[offset + 1]! << 16) | (h[offset + 2]! << 8) | h[offset + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export interface TotpVerifyResult { ok: boolean; step?: number }

/**
 * Accepts the current 30-second step and one step either side (clock drift).
 * Pass lastUsedStep from mfa_factors.last_used_at to reject replays.
 */
export function verifyTotp(secret: Buffer, code: string, opts: { now?: number; lastUsedStep?: number | null; window?: number } = {}): TotpVerifyResult {
  const clean = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return { ok: false };
  const step = Math.floor((opts.now ?? Date.now()) / 30_000);
  const w = opts.window ?? 1;
  for (let i = -w; i <= w; i++) {
    const s = step + i;
    if (opts.lastUsedStep != null && s <= opts.lastUsedStep) continue;
    const expected = Buffer.from(hotp(secret, s));
    if (timingSafeEqual(expected, Buffer.from(clean))) return { ok: true, step: s };
  }
  return { ok: false };
}

export function otpauthUri(secret: Buffer, account: string, issuer = 'Shiftly'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/** One-time recovery codes, shown once; only their hashes are stored. */
export function newRecoveryCodes(n = 10): string[] {
  return Array.from({ length: n }, () => {
    const s = base32Encode(randomBytes(6)).slice(0, 10);
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}
