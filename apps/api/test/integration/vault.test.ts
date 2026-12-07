import 'reflect-metadata'; // the real NestJS decorators need it before any controller loads
// On-premises key management against a REAL HashiCorp Vault (Transit engine). CI starts Vault in
// dev mode and prepares it with deploy/onprem/scripts/vault-setup.sh — the same script operators
// run on the server. Skipped when VAULT_ADDR is not set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql, DATABASE_URL_APP, REDIS_URL } from './_env.ts';
import { loadConfig } from '../../src/config.ts';
import { DbService } from '../../src/db/db.service.ts';
import { KeyService } from '../../src/security/key.service.ts';
import { VaultKeyManager } from '../../src/security/vault-kms.ts';
import { newDataKey } from '../../src/security/field-crypto.ts';

const addr = process.env.VAULT_ADDR;
const skip = !addr && 'VAULT_ADDR not set';
const rootToken = process.env.VAULT_DEV_ROOT_TOKEN ?? 'dev-root';
const app = { roleId: process.env.TEST_VAULT_ROLE_ID, secretId: process.env.TEST_VAULT_SECRET_ID };

async function vault(path: string, body?: unknown) {
  const r = await fetch(`${addr}${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-vault-token': rootToken, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok && r.status !== 204) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? {} : (await r.json() as { data: Record<string, unknown> }).data;
}

let db: DbService | undefined;
after(async () => { await db?.onModuleDestroy(); });

test('AppRole login, wrap and unwrap a data key; the KEK never leaves Vault', { skip }, async () => {
  const km = new VaultKeyManager({ addr: addr!, transitKey: 'shiftly', roleId: app.roleId, secretId: app.secretId });
  const dek = newDataKey();
  const wrapped = await km.wrap(dek);
  assert.match(wrapped.toString(), /^vault:v\d+:/);
  assert.ok(!wrapped.includes(dek), 'plaintext key not in the stored value');
  assert.deepEqual(await km.unwrap(wrapped, km.kekId), dek);
  await assert.rejects(km.unwrap(wrapped, 'dev-local-v1'), /unknown KEK/);
});

test('the app role can encrypt/decrypt but cannot read, export or delete the key', { skip }, async () => {
  const login = await fetch(`${addr}/v1/auth/approle/login`, { method: 'POST', body: JSON.stringify({ role_id: app.roleId, secret_id: app.secretId }) });
  const token = (await login.json() as { auth: { client_token: string } }).auth.client_token;
  for (const [method, path] of [['GET', '/v1/transit/export/encryption-key/shiftly'], ['DELETE', '/v1/transit/keys/shiftly'], ['POST', '/v1/transit/keys/shiftly/rotate'], ['GET', '/v1/sys/policies/acl']] as const) {
    const r = await fetch(`${addr}${path}`, { method, headers: { 'x-vault-token': token } });
    assert.equal(r.status, 403, `${method} ${path} should be forbidden, got ${r.status}`);
  }
});

test('key rotation: data wrapped with the old version still opens; new keys use the new version', { skip }, async () => {
  const km = new VaultKeyManager({ addr: addr!, transitKey: 'shiftly', roleId: app.roleId, secretId: app.secretId });
  const dek = newDataKey();
  const before = await km.wrap(dek);
  await vault('/v1/transit/keys/shiftly/rotate', {});
  const afterRotate = await km.wrap(newDataKey());
  assert.notEqual(before.toString().split(':')[1], afterRotate.toString().split(':')[1]);
  assert.deepEqual(await km.unwrap(before, km.kekId), dek);
});

test('KeyService on Vault: tenant keys are created wrapped by Vault, TOTP key unwrapped at startup', { skip }, async () => {
  const platform = (await vault('/v1/transit/encrypt/shiftly', { plaintext: newDataKey().toString('base64') })).ciphertext as string;
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL_APP, REDIS_URL, WEB_ORIGIN: 'http://localhost:3000', JWT_ISSUER: 'test-issuer',
    KMS_PROVIDER: 'vault', VAULT_ADDR: addr, VAULT_ROLE_ID: app.roleId, VAULT_SECRET_ID: app.secretId, PLATFORM_DEK_WRAPPED: platform,
  });
  const keys = new KeyService(config);
  assert.throws(() => keys.forUser('u'), /not initialised/);
  await keys.onModuleInit();
  const c = keys.forUser('00000000-0000-7000-8000-0000000000a1');
  assert.equal(c.decrypt('totp_secret', c.encrypt('totp_secret', 'JBSWY3DPEHPK3PXP')), 'JBSWY3DPEHPK3PXP');

  db = new DbService(config);
  const B = '00000000-0000-7000-8000-00000000000b';
  sql(`DELETE FROM tenant_keys WHERE tenant_id = '${B}'`);
  const cipher = await db.withTenant({ tenantId: B, userId: '00000000-0000-7000-8000-0000000000b1' }, (tx) => keys.forTenant(tx, B));
  assert.equal(cipher.decrypt('national_id', cipher.encrypt('national_id', '1087654321')), '1087654321');
  assert.equal(sql(`SELECT kek_id FROM tenant_keys WHERE tenant_id = '${B}'`), 'vault:transit/shiftly');
  assert.match(sql(`SELECT convert_from(wrapped_dek, 'UTF8') FROM tenant_keys WHERE tenant_id = '${B}'`), /^vault:v\d+:/);
});

test('config refuses a static Vault token in production and a missing platform key', () => {
  const base = { DATABASE_URL_APP: 'postgresql://a@b/c', REDIS_URL: 'redis://x', WEB_ORIGIN: 'https://x.sa', JWT_ISSUER: 'iss', JWT_PRIVATE_KEY_PEM: 'x', KMS_PROVIDER: 'vault', VAULT_ADDR: 'https://vault:8200', STORAGE_DIR: '/data/files' };
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', VAULT_TOKEN: 'root', PLATFORM_DEK_WRAPPED: 'vault:v1:x' }), /VAULT_TOKEN/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', VAULT_ROLE_ID: 'r', VAULT_SECRET_ID: 's' }), /PLATFORM_DEK_WRAPPED/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', VAULT_ROLE_ID: 'r', VAULT_SECRET_ID: 's', PLATFORM_DEK_WRAPPED: 'vault:v1:x', STORAGE_DIR: 'relative' }), /STORAGE_DIR/);
  assert.ok(loadConfig({ ...base, NODE_ENV: 'production', VAULT_ROLE_ID: 'r', VAULT_SECRET_ID: 's', PLATFORM_DEK_WRAPPED: 'vault:v1:x' }));
});
