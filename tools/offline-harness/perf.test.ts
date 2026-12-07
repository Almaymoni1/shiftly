// API response times with 5,000 employees (prompt target: p95 < 300 ms), real services + DB.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { Subject } from '@shiftly/shared';
import { loadConfig } from '../shiftly/apps/api/src/config.ts';
import { DbService } from '../shiftly/apps/api/src/db/db.service.ts';
import { KeyService } from '../shiftly/apps/api/src/security/key.service.ts';
import { EmployeesService } from '../shiftly/apps/api/src/employees/employees.service.ts';

const sql = (q: string) => execFileSync('psql', ['-h', '/tmp/pg', '-p', '55432', '-U', 'owner', '-d', 'shiftly_test', '-tAX', '-c', q], { encoding: 'utf8' }).trim();
const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL_APP: 'postgresql://app_user@localhost/shiftly_test?host=/tmp/pg&port=55432',
  REDIS_URL: 'redis://x', WEB_ORIGIN: 'http://localhost:3000', JWT_ISSUER: 'test-issuer', DEV_KEK_BASE64: randomBytes(32).toString('base64') });
const db = new DbService(config), keys = new KeyService(config), employees = new EmployeesService(db, keys);
const TA = '00000000-0000-7000-8000-00000000000a', OLAYA = '00000000-0000-7000-8000-0000000a0b01';
const hr: Subject = { tenantId: TA, userId: '00000000-0000-7000-8000-0000000000a1', permissions: ['*'], scope: 'tenant', branchIds: [], departmentIds: [] };
const bm: Subject = { ...hr, permissions: ['employee.read'], scope: 'branch', branchIds: [OLAYA] };

before(async () => {
  sql(`DELETE FROM tenant_keys WHERE tenant_id = '${TA}'`); sql(`UPDATE employees SET salary_enc = NULL WHERE tenant_id = '${TA}'`);
  sql(`INSERT INTO employees (tenant_id, employee_no, full_name_ar, full_name_en, phone)
       SELECT '${TA}', 'P-' || lpad(g::text, 5, '0'), 'موظف أداء ' || g, 'Perf ' || g, '+9665' || lpad((20000000 + g)::text, 8, '0')
       FROM generate_series(1, 5000) g`);
  sql(`INSERT INTO employee_assignments (tenant_id, employee_id, branch_id)
       SELECT tenant_id, id, '${OLAYA}' FROM employees WHERE tenant_id = '${TA}' AND employee_no LIKE 'P-%' AND right(employee_no, 1) IN ('0','5')`);
  // realistic: sensitive fields present on every row
  const c = await db.withTenant({ tenantId: TA, userId: hr.userId }, (tx) => keys.forTenant(tx, TA));
  const salary = c.encrypt('salary', '6500').toString('hex'), nid = c.encrypt('national_id', '1087654321').toString('hex');
  sql(`UPDATE employees SET salary_enc = '\\x${salary}', national_id_enc = '\\x${nid}' WHERE tenant_id = '${TA}'`);
  sql('ANALYZE');
});
after(() => db.onModuleDestroy());

async function measure(name: string, fn: () => Promise<unknown>, n = 150) {
  for (let i = 0; i < 10; i++) await fn();   // warm-up
  const t: number[] = [];
  for (let i = 0; i < n; i++) { const s = performance.now(); await fn(); t.push(performance.now() - s); }
  t.sort((a, b) => a - b);
  const p50 = t[Math.floor(n * 0.5)]!, p95 = t[Math.floor(n * 0.95)]!;
  console.log(`  ${name.padEnd(42)} p50 ${p50.toFixed(1).padStart(6)} ms   p95 ${p95.toFixed(1).padStart(6)} ms`);
  return p95;
}

test('employee API stays under 300 ms p95 with 5,000 employees', async () => {
  const ids = sql(`SELECT id FROM employees WHERE tenant_id = '${TA}' ORDER BY random() LIMIT 150`).split('\n');
  let i = 0;
  const results = [
    await measure('first page (50, decrypting 3 fields each)', () => employees.list(hr, { limit: 50 })),
    await measure('deep page (keyset, after P-04000)', () => employees.list(hr, { limit: 50, cursor: 'P-04000' })),
    await measure('search by Arabic name', () => employees.list(hr, { limit: 50, q: 'أداء 42' })),
    await measure('search by phone (05… form)', () => employees.list(hr, { limit: 50, q: '0520004242' })),
    await measure('branch manager scoped list', () => employees.list(bm, { limit: 50 })),
    await measure('get one employee', () => employees.get(hr, ids[i++ % ids.length]!)),
    await measure('max page (200)', () => employees.list(hr, { limit: 200 }), 60),
  ];
  assert.ok(results.every((p) => p < 300), `p95 over 300 ms: ${results.map((x) => x.toFixed(0)).join(', ')}`);
});

test('searching by mobile in the 05… form finds the employee', async () => {
  const r = await employees.list(hr, { limit: 5, q: '0520004242' });
  assert.equal(r.items.length, 1, 'stored as +966…, searched as 05… — no match');
});

test('phone search works in every common form, and short digit strings still search names/numbers', async () => {
  for (const q of ['0520004242', '520004242', '966520004242', '+966 52 000 4242', '٠٥٢٠٠٠٤٢٤٢', '4242']) {
    const r = await employees.list(hr, { limit: 5, q });
    assert.ok(r.items.some((e) => e.employee_no === 'P-04242'), `"${q}" did not find P-04242`);
  }
});

test('INTEGRITY: an employee cannot be their own manager, directly or through a loop', async () => {
  const [a, b, c] = sql(`SELECT id FROM employees WHERE tenant_id = '${TA}' AND employee_no IN ('P-00001','P-00002','P-00003') ORDER BY employee_no`).split('\n');
  const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { response?: { code?: string } }).response?.code ?? (e as Error).message; } };
  assert.equal(await code(employees.update(hr, a!, { managerId: a }, {})), 'manager_cycle');
  assert.equal(await code(employees.update(hr, b!, { managerId: a }, {})), 'ok');
  assert.equal(await code(employees.update(hr, c!, { managerId: b }, {})), 'ok');
  assert.equal(await code(employees.update(hr, a!, { managerId: c }, {})), 'manager_cycle', 'A → C → B → A loop accepted');
});
