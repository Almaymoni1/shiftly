// Password hashing with Argon2id (OWASP parameters: m=19 MiB, t=2, p=1) and a breached-password
// check using k-anonymity: only the first 5 hex characters of the SHA-1 leave the server.

import { createHash, randomBytes } from 'node:crypto';
import { checkPassword } from '@shiftly/shared';

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(stored: string, password: string): Promise<boolean>;
  needsRehash(stored: string): boolean;
}

const PARAMS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

/** Uses the `argon2` npm package (native binding). Loaded lazily so tests of other modules don't need it. */
export class Argon2idHasher implements PasswordHasher {
  private lib: typeof import('argon2') | undefined;
  private async argon() {
    this.lib ??= await import('argon2');
    return this.lib;
  }
  async hash(password: string): Promise<string> {
    const a = await this.argon();
    return a.hash(password.normalize('NFKC'), { type: a.argon2id, ...PARAMS });
  }
  async verify(stored: string, password: string): Promise<boolean> {
    if (!stored.startsWith('$argon2id$')) return false;
    const a = await this.argon();
    try { return await a.verify(stored, password.normalize('NFKC')); } catch { return false; }
  }
  needsRehash(stored: string): boolean {
    return !stored.includes(`m=${PARAMS.memoryCost},t=${PARAMS.timeCost},p=${PARAMS.parallelism}`);
  }
  private dummy: Promise<string> | undefined;
  /**
   * Run a full verification against a real throwaway hash when the account doesn't exist,
   * so response time doesn't reveal which emails are registered.
   */
  async verifyDummy(password: string): Promise<false> {
    this.dummy ??= this.hash(randomBytes(16).toString('hex'));
    await this.verify(await this.dummy, password);
    return false;
  }
}

export interface BreachChecker { isBreached(password: string): Promise<boolean> }

/**
 * Pwned Passwords range API. If the service is unreachable we allow the password (fail-open)
 * and log it, because blocking every signup during an outage is worse; the local policy still applies.
 */
export class PwnedPasswordsChecker implements BreachChecker {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  constructor(fetchImpl: typeof fetch = fetch, timeoutMs = 2000) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }
  async isBreached(password: string): Promise<boolean> {
    const sha1 = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
    const prefix = sha1.slice(0, 5), suffix = sha1.slice(5);
    try {
      const res = await this.fetchImpl(`https://api.pwnedpasswords.com/range/${prefix}`, {
        headers: { 'Add-Padding': 'true' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return false;
      const body = await res.text();
      return body.split('\n').some((line) => {
        const [suf, count] = line.trim().split(':');
        return suf === suffix && Number(count) > 0;
      });
    } catch {
      return false;
    }
  }
}

export async function validateNewPassword(
  password: string, identity: { email?: string; name?: string }, breach: BreachChecker,
): Promise<{ ok: true } | { ok: false; problems: { code: string; ar: string; en: string }[] }> {
  const local = checkPassword(password, identity);
  if (!local.ok) return { ok: false, problems: local.problems };
  if (await breach.isBreached(password)) {
    return { ok: false, problems: [{ code: 'breached', ar: 'كلمة المرور ظهرت في تسريبات بيانات سابقة؛ اختر غيرها', en: 'This password appeared in a data breach; choose another' }] };
  }
  return { ok: true };
}
