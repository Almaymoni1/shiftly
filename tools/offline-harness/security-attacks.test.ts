// Adversarial tests: each one attempts a concrete attack against the real services/database.
// A passing test means the attack is blocked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import type { Subject } from '@shiftly/shared';
import { loadConfig } from '../shiftly/apps/api/src/config.ts';
import { DbService } from '../shiftly/apps/api/src/db/db.service.ts';
import { KeyService } from '../shiftly/apps/api/src/security/key.service.ts';
import { TokenSigner } from '../shiftly/apps/api/src/security/tokens.ts';
import { hotp, base32Decode } from '../shiftly/apps/api/src/security/totp.ts';
import { AuthService, type DeviceInfo } from '../shiftly/apps/api/src/auth/auth.service.ts';
import { MfaTickets } from '../shiftly/apps/api/src/auth/mfa-tickets.ts';
import { EmployeesService } from '../shiftly/apps/api/src/employees/employees.service.ts';
import { ImportsService, type ImportJob } from '../shiftly/apps/api/src/imports/imports.service.ts';
import { ImportProcessor } from '../shiftly/apps/api/src/imports/import.processor.ts';
import { MalwareScanner } from '../shiftly/apps/api/src/imports/malware-scanner.ts';
import { StorageService } from '../shiftly/apps/api/src/storage/storage.service.ts';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';

const sql = (q: string) => execFileSync('psql', ['-h', '/tmp/pg', '-p', '55432', '-U', 'owner', '-d', 'shiftly_test', '-tAX', '-c', q], { encoding: 'utf8' }).trim();
const asApp = (q: string) => execFileSync('psql', ['-h', '/tmp/pg', '-p', '55432', '-U', 'app_user', '-d', 'shiftly_test', '-tAX', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const env = {
  NODE_ENV: 'test', DATABASE_URL_APP: 'postgresql://app_user@localhost/shiftly_test?host=/tmp/pg&port=55432',
  REDIS_URL: 'redis://localhost:6379', WEB_ORIGIN: 'http://localhost:3000', JWT_ISSUER: 'shiftly-test',
  DEV_KEK_BASE64: randomBytes(32).toString('base64'),
};
mkdirSync('/tmp/harness-run', { recursive: true });
process.chdir('/tmp/harness-run');
const config = loadConfig(env);
const db = new DbService(config), keys = new KeyService(config), signer = TokenSigner.ephemeral('shiftly-test');
const auth = new AuthService(db, signer, keys, new MfaTickets(new Redis() as never));
const employees = new EmployeesService(db, keys);
const queue = new Queue('imports') as unknown as { jobs: Array<{ data: ImportJob }> };
const storage = new StorageService(config);
const imports = new ImportsService(db, storage, new MalwareScanner(config), queue as never);
const processor = new ImportProcessor(db, storage, keys, imports);
const device: DeviceInfo = { ip: '10.9.9.9', userAgent: 'attacker', requestId: 'atk' };
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { response?: { code?: string } }).response?.code ?? (e as Error).message; } };
const work = async () => { while (queue.jobs.length) await processor.handle(queue.jobs.shift()!.data); };

const TA = '00000000-0000-7000-8000-00000000000a', OWNER_A = '00000000-0000-7000-8000-0000000000a1';
const OLAYA = '00000000-0000-7000-8000-0000000a0b01', JEDDAH = '00000000-0000-7000-8000-0000000a0b02';
const hr: Subject = { tenantId: TA, userId: OWNER_A, permissions: ['*'], scope: 'tenant', branchIds: [], departmentIds: [] };
let secret: Buffer;

before(async () => {
  sql("DELETE FROM users WHERE email LIKE '%@atk.test'");
  // remove fake one-byte key / salary left by db/tests in this throwaway database
  sql(`DELETE FROM tenant_keys WHERE tenant_id = '${TA}'`);
  sql(`UPDATE employees SET salary_enc = NULL WHERE tenant_id = '${TA}'`);
  // victim with password + confirmed TOTP
  const r = await auth.register({ email: 'victim@atk.test', password: 'blue camel desert sunrise 2026' }, device);
  const uid = sql("SELECT id FROM users WHERE email = 'victim@atk.test'");
  const claims = signer.verify(r.accessToken);
  const setup = await auth.startTotpSetup(uid, 'victim', false);
  secret = base32Decode(setup.secret);
  await auth.confirmTotpSetup(uid, claims.sid, hotp(secret, Math.floor(Date.now() / 30_000)), device);
});
after(() => db.onModuleDestroy());

test('ATTACK: brute-forcing the 6-digit MFA code with a stolen password is stopped', async () => {
  // Each login gives a fresh ticket with 5 tries; a correct password must not reset the MFA failure count.
  let blockedAt = -1;
  for (let i = 0; i < 40 && blockedAt < 0; i++) {
    const r = await code(auth.login({ login: 'victim@atk.test', password: 'blue camel desert sunrise 2026' }, device)
      .then(async (x) => { if (!('ticket' in x)) throw new Error('no ticket'); for (let k = 0; k < 5; k++) await code(auth.verifyMfa(x.ticket, String(100000 + i * 5 + k), device)); }));
    if (r === 'locked') blockedAt = i;
  }
  assert.ok(blockedAt >= 0 && blockedAt <= 2, `attacker got ${blockedAt < 0 ? '40 logins × 5 guesses = 200' : blockedAt * 5} MFA guesses before being stopped`);
  sql("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE email = 'victim@atk.test'");
});

test('ATTACK: long lockout history must not overflow and break login (DoS)', async () => {
  sql("UPDATE users SET failed_logins = 80, locked_until = NULL WHERE email = 'victim@atk.test'");
  const r = await code(auth.login({ login: 'victim@atk.test', password: 'wrong' }, device));
  assert.equal(r, 'invalid_credentials', `login failed with: ${r}`);
  const until = sql("SELECT locked_until - now() < interval '61 minutes' FROM users WHERE email = 'victim@atk.test'");
  assert.equal(until, 't', 'lock capped at one hour');
  sql("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE email = 'victim@atk.test'");
});

test('ATTACK: switching into a company you do not belong to gives 403, not a 500', async () => {
  const r = await auth.register({ email: 'outsider@atk.test', password: 'green palm oasis evening' }, device);
  const c = signer.verify(r.accessToken);
  const res = await auth.switchTenant(c.sub, c.sid, TA, device).then(() => 'ok', (e) => (e as { status?: number }).status ?? 500);
  assert.equal(res, 403);
});

test('ATTACK: importer without "sensitive write" permission sets salaries / IBANs through Excel', async () => {
  const importer: Subject = { ...hr, permissions: ['tenant.read', 'employee.read', 'employee.write', 'employee.import'] };
  const csv = 'الرقم الوظيفي,الاسم,الراتب,الآيبان\nA-001,سارة التجريبية,99999,SA0380000000608010167519\n';
  const up = await imports.upload(importer, { buffer: Buffer.from(csv), filename: 'x.csv' }, {});
  await work();
  const r = await code(imports.commit(importer, up.id, { matchKey: 'employee_no', duplicateMode: 'update' }, {}));
  await work();
  const salarySet = sql("SELECT salary_enc IS NOT NULL AND length(salary_enc) > 3 FROM employees WHERE tenant_id = '" + TA + "' AND employee_no = 'A-001'");
  assert.equal(r, 'sensitive_write_forbidden', `commit returned ${r}; salary written: ${salarySet}`);
});

test('ATTACK: rejected-rows report leaks national IDs to someone who may not see them', async () => {
  const importer: Subject = { ...hr, permissions: ['tenant.read', 'employee.read', 'employee.import'] };
  const csv = 'الرقم الوظيفي,الاسم,رقم الهوية\n,بلا رقم,1087654321\n';
  const up = await imports.upload(importer, { buffer: Buffer.from(csv), filename: 'leak.csv' }, {});
  await work();
  // errorFile needs ExcelJS; inspect what it would write by calling the row loader it uses.
  const rows = await (imports as unknown as { errorRows(s: Subject, id: string): Promise<Array<{ cells: unknown[] }>> }).errorRows?.(importer, up.id);
  assert.ok(rows, 'errorRows() not exposed (cannot inspect report contents)');
  assert.ok(!JSON.stringify(rows).includes('1087654321'), 'full national ID in the report: ' + JSON.stringify(rows));
});

test('ATTACK: branch manager moves an employee into a branch they do not manage', async () => {
  const bm: Subject = { ...hr, permissions: ['tenant.read', 'branch.read', 'employee.read', 'employee.write'], scope: 'branch', branchIds: [OLAYA] };
  const sara = '00000000-0000-7000-8000-0000000a0e01';   // works in Olaya
  const r = await code(employees.update(bm, sara, { assignments: [{ branchId: JEDDAH }] }, {}));
  assert.equal(r, 'branch_out_of_scope');
  assert.equal(sql(`SELECT count(*) FROM employee_assignments WHERE employee_id = '${sara}' AND branch_id = '${OLAYA}'`), '1');
});

test('ATTACK: forging entries in another company\'s audit chain with no tenant context', () => {
  let out: string;
  try { out = asApp(`SELECT app.audit_write('${TA}', 'export', 'employees', NULL, NULL, NULL, '{"forged":true}')`); out = 'written'; }
  catch { out = 'refused'; }
  assert.equal(out, 'refused', 'app_user wrote into company A audit chain without being in company A');
});

test('ATTACK: path traversal in dev storage reaches a sibling folder', async () => {
  const s = storage as unknown as { put(k: string, b: Buffer, t: string): Promise<void> };
  const r = await code(s.put('../.local-storage-evil/x', Buffer.from('x'), 'text/plain'));
  assert.equal(r, 'unsafe storage key');
  assert.ok(!existsSync('/tmp/harness-run/.local-storage-evil/x'));
});

test('CONFIG: MFA_REQUIRED_FOR_MANAGERS="false" is read as false (not silently true)', () => {
  assert.equal(loadConfig({ ...env, MFA_REQUIRED_FOR_MANAGERS: 'false' }).MFA_REQUIRED_FOR_MANAGERS, false);
  assert.equal(loadConfig({ ...env, MFA_REQUIRED_FOR_MANAGERS: 'true' }).MFA_REQUIRED_FOR_MANAGERS, true);
  assert.throws(() => loadConfig({ ...env, MFA_REQUIRED_FOR_MANAGERS: 'yes please' }));
});

test('CONFIG: client IP is not taken from a spoofable X-Forwarded-For unless a proxy count is configured', () => {
  const c = loadConfig(env) as Record<string, unknown>;
  assert.ok('TRUST_PROXY_HOPS' in c, 'no TRUST_PROXY_HOPS setting: main.ts trusts every proxy header (rate-limit bypass, fake IPs in audit log)');
  assert.equal(c.TRUST_PROXY_HOPS, 0);
});

test('ATTACK: invalid time zone on a branch is rejected (would break every schedule view)', async () => {
  const { BranchesController } = await import('../shiftly/apps/api/src/branches/branches.controller.ts');
  const schema = (BranchesController as unknown as { schema?: { safeParse(v: unknown): { success: boolean } } }).schema;
  assert.ok(schema, 'branch schema not exposed for testing');
  assert.equal(schema!.safeParse({ nameAr: 'فرع', timezone: 'Mars/Olympus' }).success, false);
  assert.equal(schema!.safeParse({ nameAr: 'فرع', timezone: 'Asia/Riyadh' }).success, true);
});

test('SESSION: an idle web session cannot be refreshed after 30 minutes', async () => {
  const r = await auth.register({ email: 'idle@atk.test', password: 'quiet library morning tea' }, device);
  sql("UPDATE sessions SET created_at = now() - interval '31 minutes', last_seen_at = now() - interval '31 minutes' WHERE user_id = (SELECT id FROM users WHERE email = 'idle@atk.test')");
  assert.equal(await code(auth.refresh(r.refreshToken, device)), 'idle_timeout');
  const mobile = await auth.register({ email: 'idle2@atk.test', password: 'quiet library morning tea' }, { ...device, deviceId: 'phone-1' });
  sql("UPDATE sessions SET created_at = now() - interval '31 minutes', last_seen_at = now() - interval '31 minutes' WHERE user_id = (SELECT id FROM users WHERE email = 'idle2@atk.test')");
  assert.equal(await code(auth.refresh(mobile.refreshToken, { ...device, deviceId: 'phone-1' })), 'ok', 'mobile app sessions use device biometrics instead');
});

// ---------------- round 2: races, injection, lifecycle ----------------
import { AuthGuard } from '../shiftly/apps/api/src/common/auth.guard.ts';
import { EmployeesController } from '../shiftly/apps/api/src/employees/employees.controller.ts';
import { Reflector } from '@nestjs/core';

test('RACE: the same refresh token used twice at the same moment yields at most one session', async () => {
  const r = await auth.register({ email: 'race@atk.test', password: 'sunset over the red sea' }, { ...device, deviceId: 'p1' });
  const results = await Promise.allSettled([auth.refresh(r.refreshToken, device), auth.refresh(r.refreshToken, device)]);
  const won = results.filter((x) => x.status === 'fulfilled').length;
  assert.ok(won <= 1, `${won} sessions minted from one refresh token`);
  const live = sql("SELECT count(*) FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'race@atk.test' AND revoked_at IS NULL");
  assert.ok(Number(live) <= 1, `${live} live sessions`);
});

test('RACE: one TOTP code submitted on two logins at the same moment works only once', async () => {
  sql("UPDATE mfa_factors SET last_used_at = now() - interval '5 minutes' WHERE user_id = (SELECT id FROM users WHERE email = 'victim@atk.test')");
  sql("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE email = 'victim@atk.test'");
  const a = await auth.login({ login: 'victim@atk.test', password: 'blue camel desert sunrise 2026' }, device);
  const b = await auth.login({ login: 'victim@atk.test', password: 'blue camel desert sunrise 2026' }, device);
  const c = hotp(secret, Math.floor(Date.now() / 30_000));
  const res = await Promise.allSettled([auth.verifyMfa((a as { ticket: string }).ticket, c, device), auth.verifyMfa((b as { ticket: string }).ticket, c, device)]);
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1, 'same code accepted twice');
});

test('RACE: committing the same import twice at once imports it once', async () => {
  const up = await imports.upload(hr, { buffer: Buffer.from('الرقم الوظيفي,الاسم\nR-1,سباق\n'), filename: 'r.csv' }, {});
  await work();
  const res = await Promise.allSettled([
    imports.commit(hr, up.id, { matchKey: 'employee_no', duplicateMode: 'update' }, {}),
    imports.commit(hr, up.id, { matchKey: 'employee_no', duplicateMode: 'update' }, {})]);
  await work();
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(sql(`SELECT count(*) FROM employees WHERE tenant_id = '${TA}' AND employee_no = 'R-1'`), '1');
});

test('INJECTION: search text is data, never SQL or a wildcard', async () => {
  for (const q of ["'; DROP TABLE employees; --", "' OR '1'='1", '%', '_', '\\']) {
    const r = await employees.list(hr, { q, limit: 200 });
    assert.equal(r.items.length, 0, `query ${JSON.stringify(q)} returned ${r.items.length} rows`);
  }
  assert.ok(Number(sql(`SELECT count(*) FROM employees WHERE tenant_id = '${TA}'`)) > 0, 'table intact');
});

test('LIFECYCLE: an employee marked as terminated loses access immediately', async () => {
  const guard = new AuthGuard(new Reflector() as never, db, signer, { ...config, MFA_REQUIRED_FOR_MANAGERS: false });
  const r = await auth.register({ email: 'leaver@atk.test', password: 'golden dunes at dawn 26' }, device);
  const uid = sql("SELECT id FROM users WHERE email = 'leaver@atk.test'");
  const mid = sql(`INSERT INTO memberships (tenant_id, user_id, role_id) SELECT '${TA}', '${uid}', id FROM roles WHERE tenant_id = '${TA}' AND key = 'employee' RETURNING id`).split('\n')[0];
  const emp = sql(`INSERT INTO employees (tenant_id, membership_id, employee_no, full_name_ar) VALUES ('${TA}', '${mid}', 'L-1', 'مغادر') RETURNING id`).split('\n')[0];
  const claims = signer.verify(r.accessToken);
  const pair = await auth.switchTenant(uid, claims.sid, TA, device);
  const call = async () => {
    const req: Record<string, unknown> = { headers: { authorization: `Bearer ${pair.accessToken}` }, ip: '1.1.1.1' };
    await guard.canActivate({ getHandler: () => EmployeesController.prototype.list, getClass: () => EmployeesController, switchToHttp: () => ({ getRequest: () => req }) } as never);
    return 'allowed';
  };
  assert.equal(await call(), 'allowed');
  await employees.terminate(hr, emp!, {});
  assert.equal(await code(call()), 'not_a_member', 'terminated employee still has access');
});

test('MFA setup is idempotent: asking twice returns the same key (no silently replaced secret)', async () => {
  const r = await auth.register({ email: 'enrol@atk.test', password: 'morning coffee with dates' }, device);
  const uid = sql("SELECT id FROM users WHERE email = 'enrol@atk.test'");
  const a = await auth.startTotpSetup(uid, 'x', false), b = await auth.startTotpSetup(uid, 'x', false);
  assert.equal(a.secret, b.secret);
  const c = signer.verify(r.accessToken);
  await auth.confirmTotpSetup(uid, c.sid, hotp(base32Decode(a.secret), Math.floor(Date.now() / 30_000)), device);
});

test('authenticator app shows the email, not an internal id', async () => {
  const uid = sql("SELECT id FROM users WHERE email = 'enrol@atk.test'");
  sql(`DELETE FROM mfa_factors WHERE user_id = '${uid}'`);
  const s = await auth.startTotpSetup(uid, null, true);
  assert.match(s.otpauthUri, /Shiftly%3Aenrol%40atk\.test/);
});
