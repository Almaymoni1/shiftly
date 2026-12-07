// Import edge cases and scale, on the real services and database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { Subject } from '@shiftly/shared';
import { loadConfig } from '../shiftly/apps/api/src/config.ts';
import { DbService } from '../shiftly/apps/api/src/db/db.service.ts';
import { KeyService } from '../shiftly/apps/api/src/security/key.service.ts';
import { ImportsService, type ImportJob } from '../shiftly/apps/api/src/imports/imports.service.ts';
import { ImportProcessor } from '../shiftly/apps/api/src/imports/import.processor.ts';
import { MalwareScanner } from '../shiftly/apps/api/src/imports/malware-scanner.ts';
import { StorageService } from '../shiftly/apps/api/src/storage/storage.service.ts';
import { Queue } from 'bullmq';

const sql = (q: string) => execFileSync('psql', ['-h', '/tmp/pg', '-p', '55432', '-U', 'owner', '-d', 'shiftly_test', '-tAX', '-c', q], { encoding: 'utf8' }).trim();
mkdirSync('/tmp/harness-run', { recursive: true }); process.chdir('/tmp/harness-run');
const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL_APP: 'postgresql://app_user@localhost/shiftly_test?host=/tmp/pg&port=55432',
  REDIS_URL: 'redis://x', WEB_ORIGIN: 'http://localhost:3000', JWT_ISSUER: 'test-issuer', DEV_KEK_BASE64: randomBytes(32).toString('base64') });
process.env.DB_STATEMENT_TIMEOUT_MS = '600000';
const db = new DbService(config), keys = new KeyService(config), storage = new StorageService(config);
const queue = new Queue('imports') as unknown as { jobs: Array<{ data: ImportJob }> };
const imports = new ImportsService(db, storage, new MalwareScanner(config), queue as never);
const processor = new ImportProcessor(db, storage, keys, imports);
const work = async () => { while (queue.jobs.length) await processor.handle(queue.jobs.shift()!.data); };
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { response?: { code?: string } }).response?.code ?? (e as Error).message; } };
const TA = '00000000-0000-7000-8000-00000000000a';
const hr: Subject = { tenantId: TA, userId: '00000000-0000-7000-8000-0000000000a1', permissions: ['*'], scope: 'tenant', branchIds: [], departmentIds: [] };
const batch = (id: string) => imports.get(hr, id, { offset: 0, limit: 5 }).then((v) => v.batch as Record<string, unknown>);

before(() => { sql(`DELETE FROM tenant_keys WHERE tenant_id = '${TA}'`); sql(`UPDATE employees SET salary_enc = NULL WHERE tenant_id = '${TA}'`); });
after(() => db.onModuleDestroy());

test('empty file gets a clear "empty file" message', async () => {
  assert.equal(await code(imports.upload(hr, { buffer: Buffer.alloc(0), filename: 'empty.csv' }, {})), 'file_empty');
});

test('header-only file: preview with 0 rows, and nothing to save', async () => {
  const up = await imports.upload(hr, { buffer: Buffer.from('الرقم الوظيفي,الاسم\n'), filename: 'h.csv' }, {});
  await work();
  const b = await batch(up.id);
  assert.equal(b.status, 'ready'); assert.equal(b.row_count, 0);
  assert.equal(await code(imports.commit(hr, up.id, { matchKey: 'employee_no', duplicateMode: 'update' }, {})), 'nothing_to_import');
});

test('a file over 50,000 rows is refused with a message, not silently cut', async () => {
  const lines = ['الرقم الوظيفي,الاسم'];
  for (let i = 0; i < 50_005; i++) lines.push(`X${i},موظف ${i}`);
  const up = await imports.upload(hr, { buffer: Buffer.from(lines.join('\n')), filename: 'big.csv' }, {});
  const r = await code(work());
  const b = await batch(up.id);
  assert.ok(b.status === 'failed' && String(b.failure_reason ?? '').includes('too_many_rows'), `status=${b.status} rows=${b.row_count} reason=${b.failure_reason} (${r})`);
});

test('mapping two columns to the same field is refused', async () => {
  const up = await imports.upload(hr, { buffer: Buffer.from('a,b\n1,سارة\n'), filename: 'm.csv' }, {});
  await work();
  assert.equal(await code(imports.setMapping(hr, up.id, { 0: 'employee_no', 1: 'employee_no' })), 'duplicate_mapping');
});

test('a failed validation tells the user why (not just "failed")', async () => {
  const up = await imports.upload(hr, { buffer: Buffer.from('a\n1\n'), filename: 'f.csv' }, {});
  sql(`UPDATE import_batches SET file_key = 'missing/object' WHERE id = '${up.id}'`);
  await code(work());
  const b = await batch(up.id);
  assert.equal(b.status, 'failed');
  assert.ok(b.failure_reason, 'no reason stored for the user');
});

test('SCALE: 10,000 rows validate and commit in reasonable time', async () => {
  const lines = ['الرقم الوظيفي,اسم الموظف,رقم الجوال,البريد الإلكتروني,الفرع'];
  for (let i = 0; i < 10_000; i++) lines.push(`S-${String(i).padStart(5, '0')},موظف تجريبي ${i},05${String(60000000 + i)},s${i}@scale.test,RUH-01`);
  let t = Date.now();
  const up = await imports.upload(hr, { buffer: Buffer.from(lines.join('\n')), filename: 'scale.csv' }, {});
  await work();
  const validateMs = Date.now() - t;
  const b = await batch(up.id);
  assert.equal(b.ok_count, 10_000, JSON.stringify(b));
  t = Date.now();
  await imports.commit(hr, up.id, { matchKey: 'employee_no', duplicateMode: 'update' }, {});
  await work();
  const commitMs = Date.now() - t;
  t = Date.now();
  const rb = await imports.rollback(hr, up.id, false, {}) as Record<string, number>;
  const rollbackMs = Date.now() - t;
  console.log(`  10,000 rows → validate ${validateMs} ms, commit ${commitMs} ms, rollback ${rollbackMs} ms; ×5 for 50,000`);
  assert.equal(rb.deleted, 10_000);
  assert.ok(commitMs * 5 < 10 * 60_000, 'a 50,000-row commit would exceed the 10-minute worker timeout');
});
