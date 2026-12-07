import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DevKeyManager, TenantCipher, newDataKey, KeyVersionMismatch } from '../src/security/field-crypto.ts';
import { hotp, verifyTotp, base32Encode, base32Decode, otpauthUri, newRecoveryCodes } from '../src/security/totp.ts';
import { TokenSigner, TokenError, newRefreshToken, hashRefreshToken } from '../src/security/tokens.ts';

// ---------------- envelope encryption ----------------
test('DEK wraps and unwraps under the KEK; tampering is detected', async () => {
  const km = new DevKeyManager(randomBytes(32).toString('base64'), 'test');
  const dek = newDataKey();
  const wrapped = await km.wrap(dek);
  assert.deepEqual(await km.unwrap(wrapped, km.kekId), dek);
  wrapped[wrapped.length - 1]! ^= 1;
  await assert.rejects(km.unwrap(wrapped, km.kekId));
});

test('dev key manager refuses production', () => {
  assert.throws(() => new DevKeyManager(randomBytes(32).toString('base64'), 'production'));
});

test('field encryption round-trips and is randomised', () => {
  const c = new TenantCipher('tenant-a', 1, newDataKey());
  const a = c.encrypt('iban', 'SA0380000000608010167519');
  const b = c.encrypt('iban', 'SA0380000000608010167519');
  assert.notDeepEqual(a, b, 'same plaintext must not give same ciphertext');
  assert.equal(c.decrypt('iban', a), 'SA0380000000608010167519');
  assert.ok(!a.toString('latin1').includes('SA038'), 'no plaintext in ciphertext');
});

test('ciphertext moved to another tenant or column cannot be read', () => {
  const dek = newDataKey();
  const a = new TenantCipher('tenant-a', 1, dek);
  const sameKeyOtherTenant = new TenantCipher('tenant-b', 1, dek);
  const ct = a.encrypt('salary', '12000');
  assert.throws(() => sameKeyOtherTenant.decrypt('salary', ct), 'tenant binding');
  assert.throws(() => a.decrypt('iban', ct), 'column binding');
});

test('old key versions are reported for rotation', () => {
  const dek = newDataKey();
  const ct = new TenantCipher('t', 1, dek).encrypt('salary', '1');
  assert.throws(() => new TenantCipher('t', 2, newDataKey()).decrypt('salary', ct), KeyVersionMismatch);
});

test('blind index is stable per tenant and different across tenants', () => {
  const a = new TenantCipher('tenant-a', 1, newDataKey());
  const b = new TenantCipher('tenant-b', 1, newDataKey());
  assert.deepEqual(a.blindIndex('national_id', '1087654321'), a.blindIndex('national_id', '1087654321'));
  assert.notDeepEqual(a.blindIndex('national_id', '1087654321'), b.blindIndex('national_id', '1087654321'));
});

// ---------------- TOTP ----------------
test('RFC 6238 / RFC 4226 reference vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  assert.equal(hotp(secret, 0), '755224');            // RFC 4226 Appendix D
  assert.equal(hotp(secret, 1), '287082');
  assert.equal(hotp(secret, 1, 8), '94287082');      // RFC 6238 Appendix B, T=59s
  assert.equal(verifyTotp(secret, '287082', { now: 59_000 }).ok, true);
});

test('TOTP accepts ±1 step drift, rejects replay and garbage', () => {
  const secret = Buffer.from('12345678901234567890');
  const now = 1_700_000_000_000;
  const step = Math.floor(now / 30_000);
  assert.equal(verifyTotp(secret, hotp(secret, step - 1), { now }).ok, true);
  assert.equal(verifyTotp(secret, hotp(secret, step + 2), { now }).ok, false);
  const r = verifyTotp(secret, hotp(secret, step), { now });
  assert.equal(r.ok, true);
  assert.equal(verifyTotp(secret, hotp(secret, step), { now, lastUsedStep: r.step }).ok, false, 'replay');
  assert.equal(verifyTotp(secret, 'abcdef', { now }).ok, false);
});

test('base32 and otpauth URI', () => {
  const s = randomBytes(20);
  assert.deepEqual(base32Decode(base32Encode(s)), s);
  assert.equal(base32Encode(Buffer.from('12345678901234567890')), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.match(otpauthUri(s, 'owner@example.test'), /^otpauth:\/\/totp\/Shiftly%3Aowner%40example\.test\?secret=[A-Z2-7]+&issuer=Shiftly/);
  const codes = newRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  assert.match(codes[0]!, /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
});

// ---------------- tokens ----------------
test('access token round-trip and expiry', () => {
  const s = TokenSigner.ephemeral();
  const t = s.issue({ sub: 'u1', tid: 't1', sid: 's1', mfa: true }, 1000);
  const c = s.verify(t, 1001);
  assert.equal(c.sub, 'u1');
  assert.equal(c.tid, 't1');
  assert.throws(() => s.verify(t, 1000 + 601), (e: unknown) => e instanceof TokenError && e.reason === 'expired');
});

test('forged, re-signed and alg:none tokens are rejected', () => {
  const s = TokenSigner.ephemeral();
  const attacker = TokenSigner.ephemeral();
  const t = s.issue({ sub: 'u1', tid: 't1', sid: 's1', mfa: false });
  const [h, p, sig] = t.split('.') as [string, string, string];
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  const elevated = Buffer.from(JSON.stringify({ ...claims, tid: 'other-tenant', mfa: true })).toString('base64url');
  assert.throws(() => s.verify(`${h}.${elevated}.${sig}`), /bad_signature/);
  assert.throws(() => s.verify(attacker.issue({ sub: 'u1', tid: 't1', sid: 's1', mfa: true })), /bad_signature/);
  const none = Buffer.from(JSON.stringify({ alg: 'none', kid: 'dev' })).toString('base64url');
  assert.throws(() => s.verify(`${none}.${p}.`), /bad_alg/);
});

test('refresh tokens are random and only their hash is kept', () => {
  const a = newRefreshToken(), b = newRefreshToken();
  assert.notEqual(a.token, b.token);
  assert.equal(a.token.length, 43);
  assert.deepEqual(hashRefreshToken(a.token), a.hash);
});

test('truncated or garbage ciphertext gives a clear error, never a crash in Buffer code', () => {
  const c = new TenantCipher('t', 1, newDataKey());
  for (const bad of [Buffer.from([1]), Buffer.from([1, 2]), Buffer.alloc(20, 1)]) {
    assert.throws(() => c.decrypt('salary', bad), /ciphertext too short/);
  }
});
