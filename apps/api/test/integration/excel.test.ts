import 'reflect-metadata'; // the real NestJS decorators need it before any controller loads
// Real .xlsx files through the real ExcelJS / SheetJS code paths: import, error report, template,
// export formatting, formula-injection safety and the password-protected (AES-256 ZIP) export.
// The offline harness could only cover CSV; this suite closes that gap in CI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql, DATABASE_URL_APP, REDIS_URL, RecordingQueue, scratch, FIXTURES } from './_env.ts';
import { randomBytes, pbkdf2Sync, createCipheriv, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import type { Subject } from '@shiftly/shared';
import { loadConfig } from '../../src/config.ts';
import { DbService } from '../../src/db/db.service.ts';
import { KeyService } from '../../src/security/key.service.ts';
import { ImportsService, type ImportJob } from '../../src/imports/imports.service.ts';
import { ImportProcessor } from '../../src/imports/import.processor.ts';
import { MalwareScanner } from '../../src/imports/malware-scanner.ts';
import { StorageService } from '../../src/storage/storage.service.ts';
import { ExcelExporter } from '../../src/excel/exporter.ts';

scratch('excel');
const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL_APP, REDIS_URL, WEB_ORIGIN: 'http://localhost:3000',
  JWT_ISSUER: 'test-issuer', DEV_KEK_BASE64: randomBytes(32).toString('base64') });
const db = new DbService(config), keys = new KeyService(config), storage = new StorageService(config);
const queue = new RecordingQueue<ImportJob>();
const imports = new ImportsService(db, storage, new MalwareScanner(config), queue as never);
const processor = new ImportProcessor(db, storage, keys, imports);
const work = async () => { while (queue.jobs.length) await processor.handle(queue.jobs.shift()!.data); };
const TA = '00000000-0000-7000-8000-00000000000a';
const hr: Subject = { tenantId: TA, userId: '00000000-0000-7000-8000-0000000000a1', permissions: ['*'], scope: 'tenant', branchIds: [], departmentIds: [] };

async function load(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as never);
  return wb;
}
const texts = (ws: ExcelJS.Worksheet) => {
  const out: string[] = [];
  ws.eachRow((r) => r.eachCell((c) => out.push(String(c.text ?? ''))));
  return out;
};

before(() => { sql(`DELETE FROM tenant_keys WHERE tenant_id = '${TA}'`); sql(`UPDATE employees SET salary_enc = NULL WHERE tenant_id = '${TA}'`); });
after(() => db.onModuleDestroy());

let batchId = '';
test('a real .xlsx with Arabic headers is read, mapped and validated', async () => {
  const up = await imports.upload(hr, { buffer: readFileSync(`${FIXTURES}good.xlsx`), filename: 'staff.xlsx' }, {});
  batchId = up.id;
  await work();
  const v = await imports.get(hr, up.id, { offset: 0, limit: 10 });
  const b = v.batch as Record<string, unknown>;
  assert.equal(b.status, 'ready', JSON.stringify(b));
  assert.equal(b.row_count, 2);
  const byRow = Object.fromEntries((v.rows as Array<Record<string, any>>).map((r) => [r.row_no, r]));
  assert.equal(byRow[2].status, 'ok', JSON.stringify(byRow[2]));
  assert.equal(byRow[2].value.full_name_ar, 'سارة التجريبية');
  assert.equal(byRow[2].value.phone, '+966551234567');
  assert.equal(byRow[3].status, 'error');
  const codes = byRow[3].issues.map((i: { code: string }) => i.code);
  assert.ok(codes.includes('formula_stripped'), codes.join());
  assert.equal(byRow[3].value.phone, '+966551234568', 'Arabic-Indic digits normalised');
});

test('the error report is a real workbook with reasons and no live formulas', async () => {
  const wb = await load(await imports.errorFile(hr, batchId, 'ar'));
  const ws = wb.worksheets[0]!;
  const all = texts(ws).join(' | ');
  assert.ok(all.includes('102'), all);
  let formulas = 0;
  ws.eachRow((r) => r.eachCell((c) => { if (c.formula || c.type === ExcelJS.ValueType.Formula) formulas++; }));
  assert.equal(formulas, 0, 'no cell may contain a formula');
  assert.ok(!texts(ws).some((t) => /^[=+\-@]/.test(t) && !t.startsWith("'")), 'dangerous leading characters are neutralised');
});

test('the import template has Arabic headers and a branch dropdown from this company only', async () => {
  const wb = await load(await imports.template(hr, 'ar'));
  const ws = wb.worksheets[0]!;
  const header = (ws.getRow(1).values as unknown[]).map(String).join(' ');
  assert.ok(header.includes('الرقم الوظيفي'), header);
  const lists = wb.worksheets.flatMap((w) => texts(w));
  assert.ok(lists.includes('RUH-01'), 'own branch code offered');
  const otherCompany = sql(`SELECT string_agg(code, ',') FROM branches WHERE tenant_id <> '${TA}' AND code IS NOT NULL`).split(',').filter(Boolean);
  for (const c of otherCompany) if (!sql(`SELECT 1 FROM branches WHERE tenant_id = '${TA}' AND code = '${c}'`)) assert.ok(!lists.includes(c), `leaked ${c}`);
});

const columns = [
  { key: 'no', ar: 'الرقم الوظيفي', en: 'Employee no.' },
  { key: 'name', ar: 'الاسم', en: 'Name' },
  { key: 'hired', ar: 'تاريخ التعيين', en: 'Hire date', type: 'date' as const },
  { key: 'salary', ar: 'الراتب', en: 'Salary', type: 'sar' as const },
];
const rows = [
  { no: '101', name: 'سارة التجريبية', hired: '2025-01-15', salary: '8500' },
  { no: '102', name: '=HYPERLINK("http://evil.test","x")', hired: '2025-02-01', salary: '' },
  { no: '103', name: '@SUM(1+1)', hired: null, salary: '12000.5' },
];

test('export: RTL sheet, frozen header, typed dates and SAR, injection neutralised', async () => {
  const f = await new ExcelExporter().workbook({ sheetName: 'الموظفون', lang: 'ar', columns, rows });
  assert.equal(f.ext, 'xlsx');
  const ws = (await load(f.body)).getWorksheet('الموظفون')!;
  const view = ws.views[0] as { rightToLeft?: boolean; state?: string; ySplit?: number };
  assert.equal(view.rightToLeft, true);
  assert.equal(view.state, 'frozen'); assert.equal(view.ySplit, 1);
  assert.equal(ws.getCell('A1').value, 'الرقم الوظيفي');
  assert.ok(ws.getCell('C2').value instanceof Date, 'date written as a date');
  assert.equal(ws.getCell('D2').value, 8500); assert.match(String(ws.getCell('D2').numFmt), /ر\.س/);
  assert.equal(ws.getCell('B3').value, `'=HYPERLINK("http://evil.test","x")`);
  assert.equal(ws.getCell('B4').value, `'@SUM(1+1)`);
  assert.equal(ws.getCell('B3').formula, undefined);
});

/** Independent WinZip AE-2 decoder (from the spec), so the test does not trust the encoder. */
function openAe2(zip: Buffer, password: string): { name: string; data: Buffer } | null {
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt16LE(8), 99, 'compression method 99 = AES');
  assert.equal(zip.readUInt16LE(6) & 1, 1, 'encrypted flag');
  const csize = zip.readUInt32LE(18), nlen = zip.readUInt16LE(26), xlen = zip.readUInt16LE(28);
  const name = zip.subarray(30, 30 + nlen).toString('utf8');
  const extra = zip.subarray(30 + nlen, 30 + nlen + xlen);
  assert.equal(extra.readUInt16LE(0), 0x9901); assert.equal(extra.subarray(6, 8).toString(), 'AE'); assert.equal(extra[8], 3, 'AES-256');
  const actual = extra.readUInt16LE(9);
  const d = zip.subarray(30 + nlen + xlen, 30 + nlen + xlen + csize);
  const salt = d.subarray(0, 16), pv = d.subarray(16, 18), ct = d.subarray(18, -10), mac = d.subarray(-10);
  const k = pbkdf2Sync(password, salt, 1000, 66, 'sha1');
  if (!k.subarray(64, 66).equals(pv)) return null;
  assert.ok(createHmac('sha1', k.subarray(32, 64)).update(ct).digest().subarray(0, 10).equals(mac), 'HMAC');
  const ecb = createCipheriv('aes-256-ecb', k.subarray(0, 32), null).setAutoPadding(false);
  const out = Buffer.alloc(ct.length);
  for (let i = 0; i < ct.length; i += 16) {
    const ctr = Buffer.alloc(16); ctr.writeBigUInt64LE(BigInt(i / 16 + 1));
    const ks = ecb.update(ctr);
    for (let j = 0; j < 16 && i + j < ct.length; j++) out[i + j] = ct[i + j]! ^ ks[j]!;
  }
  return { name, data: actual !== 0 ? inflateRawSync(out) : out };
}

test('password-protected export: AES-256, wrong password refused, content intact', async () => {
  const f = await new ExcelExporter().workbook({ sheetName: 'الموظفون', lang: 'ar', columns, rows, password: 'Strong-Pass-123' });
  assert.equal(f.ext, 'zip');
  assert.ok(!f.body.includes(Buffer.from('سارة التجريبية')), 'no plaintext in the archive');
  assert.equal(openAe2(f.body, 'wrong-password'), null);
  const opened = openAe2(f.body, 'Strong-Pass-123')!;
  assert.equal(opened.name, 'الموظفون.xlsx');
  const ws = (await load(opened.data)).getWorksheet('الموظفون')!;
  assert.equal(ws.getCell('B2').value, 'سارة التجريبية');
});
