// Runs the REAL API services (apps/api/src) against the REAL PostgreSQL test database, with
// stand-ins only for libraries that can't be installed here (NestJS decorators, pg driver,
// Redis, BullMQ, argon2). Business logic, SQL, RLS, encryption and validation are all real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { Subject } from '@shiftly/shared';
import { loadConfig } from '../shiftly/apps/api/src/config.ts';
import { DbService } from '../shiftly/apps/api/src/db/db.service.ts';
import { KeyService } from '../shiftly/apps/api/src/security/key.service.ts';
import { TokenSigner } from '../shiftly/apps/api/src/security/tokens.ts';
import { hotp, base32Decode } from '../shiftly/apps/api/src/security/totp.ts';
import { AuthService, type DeviceInfo } from '../shiftly/apps/api/src/auth/auth.service.ts';
import { MfaTickets } from '../shiftly/apps/api/src/auth/mfa-tickets.ts';
import { AuthGuard } from '../shiftly/apps/api/src/common/auth.guard.ts';
import { AuthController } from '../shiftly/apps/api/src/auth/auth.controller.ts';
import { TenantsController } from '../shiftly/apps/api/src/tenants/tenants.controller.ts';
import { EmployeesController } from '../shiftly/apps/api/src/employees/employees.controller.ts';
import { BranchesController } from '../shiftly/apps/api/src/branches/branches.controller.ts';
import { EmployeesService } from '../shiftly/apps/api/src/employees/employees.service.ts';
import { ImportsService, type ImportJob } from '../shiftly/apps/api/src/imports/imports.service.ts';
import { ImportProcessor } from '../shiftly/apps/api/src/imports/import.processor.ts';
import { MalwareScanner } from '../shiftly/apps/api/src/imports/malware-scanner.ts';
import { StorageService } from '../shiftly/apps/api/src/storage/storage.service.ts';
import { AuditController } from '../shiftly/apps/api/src/audit/audit.controller.ts';
import { Reflector } from '@nestjs/core';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';

const PG = ['-h', '/tmp/pg', '-p', '55432', '-U', 'owner', '-d', 'shiftly_test', '-tAX', '-c'];
const sql = (q: string) => execFileSync('psql', [...PG, q], { encoding: 'utf8' }).trim();

mkdirSync('/tmp/harness-run', { recursive: true });
process.chdir('/tmp/harness-run');
const config = loadConfig({
  NODE_ENV: 'test', DATABASE_URL_APP: 'postgresql://app_user@localhost/shiftly_test?host=/tmp/pg&port=55432',
  REDIS_URL: 'redis://localhost:6379', WEB_ORIGIN: 'http://localhost:3000', JWT_ISSUER: 'shiftly-test',
  DEV_KEK_BASE64: randomBytes(32).toString('base64'),
});
const db = new DbService(config);
const keys = new KeyService(config);
const signer = TokenSigner.ephemeral('shiftly-test');
const tickets = new MfaTickets(new Redis() as never);
const auth = new AuthService(db, signer, keys, tickets);
const reflector = new Reflector();
const guard = new AuthGuard(reflector as never, db, signer, config);
const employees = new EmployeesService(db, keys);
const queue = new Queue('imports') as unknown as { jobs: Array<{ data: ImportJob }> };
const storage = new StorageService(config);
const imports = new ImportsService(db, storage, new MalwareScanner(config), queue as never);
const processor = new ImportProcessor(db, storage, keys, imports);
const device: DeviceInfo = { ip: '10.1.2.3', userAgent: 'integration-test', requestId: 'it-1' };

/** Runs the real guard the way Nest would, for a given controller method. */
async function through(token: string, cls: Function, method: string) {
  const req: Record<string, unknown> = { headers: { authorization: `Bearer ${token}` }, ip: '10.1.2.3' };
  const ctx = { getHandler: () => (cls.prototype as Record<string, Function>)[method], getClass: () => cls, switchToHttp: () => ({ getRequest: () => req }) };
  await guard.canActivate(ctx as never);
  return req.shiftly as { subject: Subject | null; userId: string; sessionId: string; mfa: boolean };
}
const status = async (p: Promise<unknown>) => { try { await p; return 200; } catch (e) { return (e as { status?: number }).status ?? (console.error(e), 500); } };
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return ((e as { response?: { code?: string } }).response?.code) ?? (e as Error).message; } };

const S: Record<string, string> = {};
/** Simulates the next 30-second window: forget the last used step, return the current code. */
function freshCode() {
  sql("UPDATE mfa_factors SET last_used_at = now() - interval '5 minutes' WHERE user_id = (SELECT id FROM users WHERE email = 'amal@it.test')");
  return hotp(base32Decode(S.secret!), Math.floor(Date.now() / 30_000));
}
before(() => { sql("DELETE FROM users WHERE email LIKE '%@it.test'"); });
after(() => db.onModuleDestroy());

test('sign-up rejects a weak password and accepts a passphrase', async () => {
  assert.equal(await code(auth.register({ email: 'amal@it.test', password: 'password1234' }, device)), 'weak_password');
  const r = await auth.register({ email: 'Amal@IT.test', password: 'قهوة الصباح مع التمر', locale: 'ar' }, device);
  assert.ok(r.accessToken && r.refreshToken);
  assert.equal(r.tenantId, null, 'no company yet');
  assert.equal(await code(auth.register({ email: 'amal@it.test', password: 'another long passphrase' }, device)), 'account_exists');
  const stored = sql("SELECT password_hash FROM users WHERE email = 'amal@it.test'");
  assert.match(stored, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.ok(!stored.includes('قهوة'));
  S.access = r.accessToken; S.refresh = r.refreshToken;
});

test('onboarding: create a company, switch into it, owner gets 5 system roles', async () => {
  const ctx = await through(S.access!, TenantsController, 'create');
  const tc = new TenantsController(db);
  const { id } = await tc.create(ctx as never, { name: 'مقهى التجربة' });
  S.tenant = id;
  const companies = await tc.companies(ctx as never);
  assert.equal(companies.length, 1);
  assert.equal(companies[0].role_key, 'owner');
  const sw = await auth.switchTenant(ctx.userId, ctx.sessionId, id, device);
  assert.equal(sw.tenantId, id);
  S.access = sw.accessToken; S.refresh = sw.refreshToken;
  assert.equal(sql(`SELECT count(*) FROM roles WHERE tenant_id = '${id}' AND is_system`), '5');
});

test('a manager without MFA is stopped at company routes, but can reach MFA setup', async () => {
  assert.equal(await code(through(S.access!, EmployeesController, 'list')), 'mfa_required');
  const ctx = await through(S.access!, AuthController, 'setupTotp');
  assert.equal(ctx.mfa, false);
});

test('TOTP enrolment upgrades the session; replayed code is refused', async () => {
  const ctx = await through(S.access!, AuthController, 'setupTotp');
  const setup = await auth.startTotpSetup(ctx.userId, 'amal@it.test', ctx.mfa);
  const secret = base32Decode(setup.secret);
  S.secret = setup.secret;
  assert.equal(await code(auth.confirmTotpSetup(ctx.userId, ctx.sessionId, '000000', device)), 'mfa_invalid');
  const step = Math.floor(Date.now() / 30_000);
  const up = await auth.confirmTotpSetup(ctx.userId, ctx.sessionId, hotp(secret, step), device);
  assert.equal(up.mfa, true);
  assert.equal(up.tenantId, S.tenant, 'company kept after MFA upgrade');
  S.access = up.accessToken; S.refresh = up.refreshToken;
  const ok = await through(S.access, EmployeesController, 'list');
  assert.equal(ok.subject?.permissions[0], '*');
  // TOTP secret is stored encrypted
  assert.ok(!sql("SELECT encode(secret_enc, 'escape') FROM mfa_factors f JOIN users u ON u.id = f.user_id WHERE u.email = 'amal@it.test'").includes(setup.secret));
  // with an MFA factor, enrolling another one needs an MFA session (the fix from the review)
  const noMfa = await auth.login({ login: 'amal@it.test', password: 'قهوة الصباح مع التمر' }, device);
  assert.ok('mfaRequired' in noMfa && noMfa.mfaRequired, 'password alone no longer signs in');
});

test('sign-in with MFA: wrong code, replay of the enrolment code, then the next code', async () => {
  const r = await auth.login({ login: 'AMAL@it.test', password: 'قهوة الصباح مع التمر' }, device);
  assert.ok('ticket' in r);
  const secret = base32Decode(S.secret!);
  const step = Math.floor(Date.now() / 30_000);
  assert.equal(await code(auth.verifyMfa(r.ticket, '123456', device)), 'mfa_invalid');
  assert.equal(await code(auth.verifyMfa(r.ticket, hotp(secret, step), device)), 'mfa_invalid', 'enrolment code replayed');
  const pair = await auth.verifyMfa(r.ticket, hotp(secret, step + 1), device);
  assert.equal(pair.tenantId, S.tenant, 'single company is chosen automatically');
  assert.equal(pair.mfa, true);
  S.access = pair.accessToken; S.refresh = pair.refreshToken;
});

test('wrong password 5 times locks the account; the right password is then refused too', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await code(auth.login({ login: 'amal@it.test', password: 'wrong-' + i }, device)), 'invalid_credentials');
  assert.equal(await code(auth.login({ login: 'amal@it.test', password: 'قهوة الصباح مع التمر' }, device)), 'locked');
  assert.equal(await code(auth.login({ login: 'nobody@it.test', password: 'x' }, device)), 'invalid_credentials', 'unknown user: same answer');
  sql("UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE email = 'amal@it.test'");
});

test('refresh rotates; reusing the old refresh token revokes the whole family', async () => {
  const old = S.refresh!;
  const next = await auth.refresh(old, device);
  assert.notEqual(next.refreshToken, old);
  assert.equal(next.mfa, true, 'MFA survives rotation');
  assert.equal(await code(auth.refresh(old, device)), 'refresh_reused');
  assert.equal(await code(auth.refresh(next.refreshToken, device)), 'refresh_reused', 'the thief\'s copy and ours both die');
  assert.equal(await code(through(next.accessToken, EmployeesController, 'list')), 'session_revoked');
});

test('logout takes effect immediately, also on company-independent routes', async () => {
  const r = await auth.login({ login: 'amal@it.test', password: 'قهوة الصباح مع التمر' }, device);
  const pair = await auth.verifyMfa((r as { ticket: string }).ticket, freshCode(), device);
  const ctx = await through(pair.accessToken, AuthController, 'sessions');
  await auth.logout(ctx.userId, ctx.sessionId);
  assert.equal(await code(through(pair.accessToken, AuthController, 'sessions')), 'session_revoked');
  assert.equal(await code(through(pair.accessToken, EmployeesController, 'list')), 'session_revoked');
  const r2 = await auth.login({ login: 'amal@it.test', password: 'قهوة الصباح مع التمر' }, device);
  S.access = (await auth.verifyMfa((r2 as { ticket: string }).ticket, freshCode(), device)).accessToken;
});

test('forged token for another company is refused', async () => {
  const attacker = TokenSigner.ephemeral('shiftly-test');
  const forged = attacker.issue({ sub: 'x', tid: '00000000-0000-7000-8000-00000000000a', sid: 'x', mfa: true });
  assert.equal(await code(through(forged, EmployeesController, 'list')), 'bad_signature');
});

test('employees: sensitive fields are encrypted at rest, decrypted only for permitted roles', async () => {
  const ctx = await through(S.access!, EmployeesController, 'create');
  const s = ctx.subject!;
  const bc = new BranchesController(db);
  const branch = await bc.create(ctx as never, { nameAr: 'فرع الملقا', code: 'RUH-02', timezone: 'Asia/Riyadh', geo: { lat: 24.8, lng: 46.6, radiusM: 150 } });
  S.branch = branch.id;
  const e = await employees.create(s, {
    employeeNo: '1001', fullNameAr: 'ريم التجريبية', phone: '+966551110000', hireDate: '2025-01-15',
    nationalId: '1087654321', iban: 'SA0380000000608010167519', salary: 7500, assignments: [{ branchId: branch.id, isPrimary: true }],
  }, {}) as Record<string, unknown>;
  S.emp = String(e.id);
  assert.equal(e.national_id, '1087654321');
  assert.equal(e.salary, 7500);
  assert.equal(e.hire_date, '2025-01-15', 'date is not shifted by the server time zone');
  const raw = sql(`SELECT encode(national_id_enc, 'hex') || encode(iban_enc, 'hex') || encode(salary_enc, 'hex') FROM employees WHERE id = '${e.id}'`);
  for (const plain of ['1087654321', 'SA0380000000608010167519', '7500']) assert.ok(!raw.includes(Buffer.from(plain).toString('hex')), `${plain} stored in clear`);

  const branchManager: Subject = { ...s, permissions: ['tenant.read', 'branch.read', 'employee.read', 'employee.write'], scope: 'branch', branchIds: [branch.id], employeeId: undefined };
  const seen = await employees.get(branchManager, S.emp) as Record<string, unknown>;
  assert.equal(seen.national_id, '••••••4321', 'masked without employee.sensitive.read');
  assert.equal(seen.iban, '••••••••••••••••••••7519');
  assert.equal(seen.salary, null);
  assert.equal(await status(employees.update(branchManager, S.emp, { salary: 99999 }, {})), 403);
  const otherBranch: Subject = { ...branchManager, branchIds: ['00000000-0000-7000-8000-000000000999'] };
  assert.equal(await status(employees.get(otherBranch, S.emp)), 404, 'outside scope looks like not found');
  assert.equal((await employees.list(otherBranch, { limit: 50 })).items.length, 0);
});

test('employees: duplicates, cross-company references and partial updates', async () => {
  const s = (await through(S.access!, EmployeesController, 'create')).subject!;
  assert.equal(await code(employees.create(s, { employeeNo: '1001', fullNameAr: 'مكرر' }, {})), 'duplicate');
  assert.equal(await code(employees.create(s, { employeeNo: '1002', fullNameAr: 'هاتف مكرر', phone: '+966551110000' }, {})), 'duplicate');
  assert.equal(await status(employees.create(s, { employeeNo: '1003', fullNameAr: 'فرع غريب', assignments: [{ branchId: '00000000-0000-7000-8000-0000000a0b01' }] }, {})), 404,
    'a branch of another company can not be referenced even with its id');
  const u = await employees.update(s, S.emp!, { fullNameEn: 'Reem Test' }, {}) as Record<string, unknown>;
  assert.equal(u.full_name_en, 'Reem Test');
  assert.equal(u.national_id, '1087654321', 'untouched encrypted field kept');
  const page1 = await employees.list(s, { limit: 1, q: 'ريم' });
  assert.equal(page1.items.length, 1);
});

test('audit trail: every change above is logged with actor and IP, chain intact, ciphertext masked', async () => {
  const ctx = await through(S.access!, AuditController, 'list');
  const ac = new AuditController(db);
  const rows = await ac.list(ctx as never, { entity: 'employees', entityId: S.emp, limit: 50 }) as Array<Record<string, any>>;
  assert.ok(rows.length >= 2);
  assert.equal(rows.at(-1)!.action, 'insert');
  assert.equal(rows[0]!.after.salary_enc, '***');
  assert.equal(rows[0]!.actor_id, ctx.userId);
  assert.equal((await ac.verify(ctx as never)).firstBrokenSeq, null);
});

test('Excel/CSV import end to end: preview colours, inline fix, commit, rollback', async () => {
  const s = (await through(S.access!, EmployeesController, 'create')).subject!;
  const csv = [
    'الرقم الوظيفي,اسم الموظف,رقم الجوال,البريد الإلكتروني,الفرع,تاريخ التعيين',
    '2001,سلمان الاختبار,0551112233,salman@it.test,RUH-02,2025-03-01',
    '2002,=HYPERLINK("http://x"),٠٥٥١١١٢٢٣٤,bad-email,RUH-02,2025-13-40',
    '2003,هند المثال,0551112235,,NOPE,01/02/2025',
    '2003,مكرر في الملف,0551112236,,RUH-02,',
    '1001,ريم المحدّثة,,,RUH-02,',
  ].join('\n');
  const up = await imports.upload(s, { buffer: Buffer.from(csv, 'utf8'), filename: 'staff.csv' }, {});
  assert.equal(up.status, 'validating');
  await processor.handle(queue.jobs.at(-1)!.data);
  let v = await imports.get(s, up.id, { offset: 0, limit: 100 });
  const b = v.batch as Record<string, number | string>;
  assert.equal(b.status, 'ready');
  const byRow = Object.fromEntries((v.rows as Array<Record<string, any>>).map((r) => [r.row_no, r]));
  assert.equal(byRow[2].status, 'ok');
  assert.equal(byRow[2].value.phone, '+966551112233');
  assert.equal(byRow[3].status, 'error');
  assert.deepEqual(byRow[3].issues.map((i: { code: string }) => i.code).sort(), ['formula_stripped', 'invalid', 'invalid'].sort());
  assert.equal(byRow[3].value.phone, '+966551112234', 'Arabic digits normalised');
  assert.equal(byRow[4].status, 'error', 'unknown branch + duplicate employee number');
  assert.ok(byRow[4].issues.some((i: { code: string }) => i.code === 'duplicate_in_file'));
  assert.equal(byRow[6].match_id, S.emp, 'row matched the existing employee 1001');
  assert.equal(b.ok_count, 1);

  // inline fixes in the preview, re-validated server-side
  await imports.editRow(s, up.id, 3, { full_name_ar: 'سعد المصحّح', email: 'saad@it.test', hire_date: '2025-04-01' });
  await imports.editRow(s, up.id, 4, { branch_code: 'RUH-02' });
  await imports.editRow(s, up.id, 5, { employee_no: '2004' });
  v = await imports.get(s, up.id, { status: 'error', offset: 0, limit: 100 });
  assert.equal(v.rows.length, 0, JSON.stringify(v.rows));

  // a second user changes the phone number used by row 4 between preview and commit
  await employees.create(s, { employeeNo: '9999', fullNameAr: 'سبق الحفظ', phone: '+966551112235' }, {});

  await imports.commit(s, up.id, { matchKey: 'employee_no', duplicateMode: 'update' }, {});
  await processor.handle(queue.jobs.at(-1)!.data);
  v = await imports.get(s, up.id, { offset: 0, limit: 100 });
  assert.equal((v.batch as Record<string, string>).status, 'committed');
  const after = Object.fromEntries((v.rows as Array<Record<string, any>>).map((r) => [r.row_no, r]));
  assert.equal(after[4].status, 'error', 'conflicting row reported, not the whole batch failed');
  assert.equal(after[4].issues.at(-1).code, 'conflict');
  const names = sql(`SELECT string_agg(employee_no || ':' || full_name_ar, ',' ORDER BY employee_no) FROM employees WHERE tenant_id = '${S.tenant}'`);
  assert.equal(names, '1001:ريم المحدّثة,2001:سلمان الاختبار,2002:سعد المصحّح,2004:مكرر في الملف,9999:سبق الحفظ');
  assert.equal(sql(`SELECT count(*) FROM employee_assignments a JOIN employees e ON e.id = a.employee_id WHERE e.employee_no = '2001' AND e.tenant_id = '${S.tenant}'`), '1');

  // undo within 72 hours
  const rb = await imports.rollback(s, up.id, false, {}) as Record<string, number>;
  assert.deepEqual([rb.deleted, rb.restored, rb.conflicts], [3, 1, 0]);
  assert.equal(sql(`SELECT string_agg(employee_no || ':' || full_name_ar, ',' ORDER BY employee_no) FROM employees WHERE tenant_id = '${S.tenant}'`),
    '1001:ريم التجريبية,9999:سبق الحفظ');
});

test('import: "create" mode never invents an employee number', async () => {
  const s = (await through(S.access!, EmployeesController, 'create')).subject!;
  const up = await imports.upload(s, { buffer: Buffer.from('الرقم الوظيفي,الاسم\n1001,نسخة\n3001,جديد\n'), filename: 'c.csv' }, {});
  await processor.handle(queue.jobs.at(-1)!.data);
  await imports.commit(s, up.id, { matchKey: 'employee_no', duplicateMode: 'create' }, {});
  await processor.handle(queue.jobs.at(-1)!.data);
  const v = await imports.get(s, up.id, { status: 'error', offset: 0, limit: 10 });
  assert.equal((v.rows as Array<Record<string, any>>)[0]!.issues.at(-1).code, 'already_exists');
  assert.equal(sql(`SELECT count(*) FROM employees WHERE tenant_id = '${S.tenant}' AND employee_no LIKE '1001%'`), '1');
});

test('import: hostile files are refused before parsing', async () => {
  const s = (await through(S.access!, EmployeesController, 'create')).subject!;
  const { readFileSync } = await import('node:fs');
  for (const [f, c] of [['macro.xlsx', 'file_macro'], ['bomb.xlsx', 'file_zip_bomb'], ['renamed-exe.csv', 'file_unknown_type']] as const) {
    const buf = readFileSync(`/home/claude/shiftly/apps/api/test/fixtures/${f}`);
    assert.equal(await code(imports.upload(s, { buffer: buf, filename: f }, {})), c, f);
  }
});

test('another company cannot see or touch any of it', async () => {
  const other: Subject = { tenantId: '00000000-0000-7000-8000-00000000000b', userId: '00000000-0000-7000-8000-0000000000b1', permissions: ['*'], scope: 'tenant', branchIds: [], departmentIds: [] };
  assert.equal(await status(employees.get(other, S.emp!)), 404);
  assert.equal(await status(employees.update(other, S.emp!, { fullNameAr: 'x' }, {})), 404);
  const batches = Number(sql(`SELECT count(*) FROM import_batches WHERE tenant_id = '${S.tenant}'`));
  assert.ok(batches >= 2);
  const list = await employees.list(other, { limit: 200 });
  assert.ok(list.items.every((e) => !String(e.employee_no).startsWith('100')) || list.items.every((e) => e.full_name_ar !== 'ريم التجريبية'));
});
