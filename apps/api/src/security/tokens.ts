// Session tokens.
// * Access token: short-lived (10 min) JWS signed with Ed25519. The algorithm is pinned on
//   verify, so "alg: none" and algorithm-confusion attacks are rejected.
// * Refresh token: 256 random bits, given to the client once; the server stores only SHA-256.
//   Each refresh rotates it; reusing an old one revokes the whole family (theft detection).
// * Mobile stores both in Keychain/Keystore; web keeps the refresh token in an HttpOnly,
//   Secure, SameSite=Strict cookie and the access token in memory only.

import { createHash, generateKeyPairSync, randomBytes, sign, verify, type KeyObject, createPrivateKey, createPublicKey } from 'node:crypto';

export const ACCESS_TTL_SECONDS = 10 * 60;
export const REFRESH_TTL_DAYS = 30;
export const MANAGER_IDLE_TIMEOUT_MINUTES = 30;

export interface AccessClaims {
  sub: string;            // user id
  tid: string | null;     // active tenant (null while choosing a company)
  sid: string;            // session id, so a revoked session is refused on the next refresh
  mfa: boolean;           // MFA completed in this session
  iat: number;
  exp: number;
  iss: string;
  kid: string;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class TokenSigner {
  private readonly privateKey: KeyObject;
  private readonly publicKeys: ReadonlyMap<string, KeyObject>;   // kid → key; keeps old keys during rotation
  private readonly activeKid: string;
  private readonly issuer: string;
  constructor(privateKey: KeyObject, publicKeys: ReadonlyMap<string, KeyObject>, activeKid: string, issuer: string) {
    this.privateKey = privateKey;
    this.publicKeys = publicKeys;
    this.activeKid = activeKid;
    this.issuer = issuer;
  }

  static fromPem(privatePem: string, kid: string, issuer: string, extraPublic: Record<string, string> = {}): TokenSigner {
    const priv = createPrivateKey(privatePem);
    const keys = new Map<string, KeyObject>([[kid, createPublicKey(priv)]]);
    for (const [k, pem] of Object.entries(extraPublic)) keys.set(k, createPublicKey(pem));
    return new TokenSigner(priv, keys, kid, issuer);
  }

  /** For tests and local development only. */
  static ephemeral(issuer = 'shiftly-dev'): TokenSigner {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return new TokenSigner(privateKey, new Map([['dev', publicKey]]), 'dev', issuer);
  }

  issue(c: Pick<AccessClaims, 'sub' | 'tid' | 'sid' | 'mfa'>, now = Math.floor(Date.now() / 1000)): string {
    const header = { alg: 'EdDSA', typ: 'JWT', kid: this.activeKid };
    const claims: AccessClaims = { ...c, iat: now, exp: now + ACCESS_TTL_SECONDS, iss: this.issuer, kid: this.activeKid };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
    return `${input}.${b64u(sign(null, Buffer.from(input), this.privateKey))}`;
  }

  verify(token: string, now = Math.floor(Date.now() / 1000)): AccessClaims {
    const parts = token.split('.');
    if (parts.length !== 3) throw new TokenError('malformed');
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: AccessClaims;
    try {
      header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    } catch { throw new TokenError('malformed'); }
    if (header.alg !== 'EdDSA') throw new TokenError('bad_alg');
    const key = header.kid ? this.publicKeys.get(header.kid) : undefined;
    if (!key) throw new TokenError('unknown_key');
    if (!verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))) throw new TokenError('bad_signature');
    if (claims.iss !== this.issuer) throw new TokenError('bad_issuer');
    if (typeof claims.exp !== 'number' || claims.exp <= now) throw new TokenError('expired');
    return claims;
  }
}

export class TokenError extends Error {
  readonly reason: string;
  constructor(reason: string) { super(`invalid token: ${reason}`); this.reason = reason; }
}

export function newRefreshToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashRefreshToken(token) };
}

export function hashRefreshToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}
