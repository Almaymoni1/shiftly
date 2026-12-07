// TEST STAND-IN ONLY: the real argon2 native module can't be installed here. Uses scrypt but
// produces the same PHC-style prefix and parameters string, so the surrounding logic
// (prefix check, needsRehash, timing-equaliser) runs unchanged.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
export const argon2id = 2;
export async function hash(p) { const salt = randomBytes(16); return `$argon2id$v=19$m=19456,t=2,p=1$${salt.toString('base64')}$${scryptSync(p, salt, 32).toString('base64')}`; }
export async function verify(h, p) {
  const parts = h.split('$'); if (parts.length !== 6) throw new Error('malformed hash');
  const salt = Buffer.from(parts[4], 'base64'), want = Buffer.from(parts[5], 'base64');
  if (want.length !== 32) return false;
  return timingSafeEqual(scryptSync(p, salt, 32), want);
}
