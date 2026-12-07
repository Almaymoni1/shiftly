import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  can, canGrant, scopeFilter, SYSTEM_ROLES, PERMISSIONS, type Subject,
  normalizeDigits, foldArabic, normalizeSaudiMobile, normalizeEmail, isValidSaudiId,
  normalizeSaudiIban, mask, toArabicDigits,
  sanitizeForExport, sanitizeOnImport, sniffSpreadsheet,
  proposeMapping, headerSignature,
  validateEmployeeRow, parseDate, findInFileDuplicates,
  checkPassword,
} from '../src/index.ts';

const T = 'tenant-a';
const subject = (over: Partial<Subject>): Subject => ({
  tenantId: T, userId: 'u1', permissions: [], scope: 'self', branchIds: [], departmentIds: [], ...over,
});

// ---------------- permissions ----------------
test('owner can do everything inside its tenant, nothing outside', () => {
  const owner = subject({ permissions: ['*'], scope: 'tenant' });
  assert.equal(can(owner, 'employee.sensitive.read', { tenantId: T }), true);
  assert.equal(can(owner, 'employee.read', { tenantId: 'tenant-b' }), false);
});

test('branch manager sees only employees of its branches, and itself', () => {
  const bm = subject({ ...SYSTEM_ROLES.branch_manager, branchIds: ['b1'], employeeId: 'e-bm' });
  assert.equal(can(bm, 'employee.read', { tenantId: T, branchIds: ['b1', 'b9'] }), true);
  assert.equal(can(bm, 'employee.read', { tenantId: T, branchIds: ['b2'] }), false);
  assert.equal(can(bm, 'employee.read', { tenantId: T, branchIds: ['b2'], employeeId: 'e-bm' }), true);
  assert.equal(can(bm, 'employee.sensitive.read', { tenantId: T, branchIds: ['b1'] }), false, 'no salary access by default');
  assert.deepEqual(scopeFilter(bm, 'employee.read'), { kind: 'branches', branchIds: ['b1'], orEmployeeId: 'e-bm' });
});

test('employee sees only itself', () => {
  const e = subject({ ...SYSTEM_ROLES.employee, employeeId: 'e1' });
  assert.equal(can(e, 'employee.read', { tenantId: T, employeeId: 'e1' }), true);
  assert.equal(can(e, 'employee.read', { tenantId: T, employeeId: 'e2' }), false);
  assert.equal(can(e, 'employee.export'), false);
  assert.deepEqual(scopeFilter(e, 'employee.export'), { kind: 'none' });
});

test('nobody can grant more than they hold', () => {
  const hr = subject({ ...SYSTEM_ROLES.hr_manager, permissions: [...SYSTEM_ROLES.hr_manager.permissions, 'role.write'] });
  assert.equal(canGrant(hr, ['employee.read']), true);
  assert.equal(canGrant(hr, ['billing.manage']), false);
  assert.equal(canGrant(hr, ['*']), false);
});

test('system role permissions match the SQL seed in migration 0003', () => {
  const sql = readFileSync(fileURLToPath(new URL('../../../db/migrations/0003_rls_and_grants.sql', import.meta.url)), 'utf8');
  for (const [key, role] of Object.entries(SYSTEM_ROLES)) {
    const m = new RegExp(`'${key}',[^\\n]*?ARRAY\\[([\\s\\S]*?)\\]\\)`).exec(sql);
    assert.ok(m, `role ${key} not found in SQL`);
    const sqlPerms = [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    assert.deepEqual(sqlPerms, [...role.permissions].sort(), `role ${key} differs between TS and SQL`);
    for (const p of sqlPerms) assert.ok(p === '*' || (PERMISSIONS as readonly string[]).includes(p!), `unknown permission ${p}`);
  }
});

// ---------------- text ----------------
test('Arabic digits and folding', () => {
  assert.equal(normalizeDigits('٠٥٥١٢٣٤٥٦٧'), '0551234567');
  assert.equal(normalizeDigits('۱۲۳٫۵'), '123.5');
  assert.equal(toArabicDigits('2026'), '٢٠٢٦');
  assert.equal(foldArabic('الرَّقمُ الوظيفيّ'), 'الرقم الوظيفي');
  assert.equal(foldArabic('تاريخ_المباشرة'), foldArabic('تاريخ المباشره'));
  assert.equal(foldArabic('إدارة'), foldArabic('اداره'));
});

test('Saudi mobile numbers in every common form', () => {
  for (const v of ['0551234567', '551234567', '966551234567', '+966 55 123 4567', '00966551234567', '٠٥٥١٢٣٤٥٦٧']) {
    assert.equal(normalizeSaudiMobile(v), '+966551234567', v);
  }
  assert.equal(normalizeSaudiMobile('0112345678'), null, 'landline is not a mobile');
  assert.equal(normalizeSaudiMobile('05512345'), null);
});

test('email, national ID, IBAN, masking', () => {
  assert.equal(normalizeEmail(' Sara@Example.TEST '), 'sara@example.test');
  assert.equal(normalizeEmail('not-an-email'), null);
  assert.equal(isValidSaudiId('1087654321'), true);
  assert.equal(isValidSaudiId('2123456788'), true);
  assert.equal(isValidSaudiId('1087654322'), false, 'bad check digit');
  assert.equal(isValidSaudiId('3087654321'), false, 'must start with 1 or 2');
  assert.equal(normalizeSaudiIban('sa03 8000 0000 6080 1016 7519'), 'SA0380000000608010167519');
  assert.equal(normalizeSaudiIban('SA0480000000608010167519'), null, 'bad check digits');
  assert.equal(mask('SA0380000000608010167519'), '••••••••••••••••••••7519');
});

// ---------------- Excel safety ----------------
test('formula injection is neutralised on export and import', () => {
  for (const v of ['=HYPERLINK("http://x")', '+cmd|calc', '-2+3', '@SUM(A1)', '\t=1']) {
    assert.equal(String(sanitizeForExport(v)).startsWith("'"), true, v);
  }
  assert.equal(sanitizeForExport(-5), -5, 'real numbers stay numbers');
  assert.equal(sanitizeForExport('Sara'), 'Sara');
  assert.deepEqual(sanitizeOnImport('=1+1'), { value: '1+1', flagged: true });
  assert.deepEqual(sanitizeOnImport('+966551234567'), { value: '+966551234567', flagged: false }, 'phones are fine');
  assert.deepEqual(sanitizeOnImport('-150'), { value: '-150', flagged: false });
});

test('files are identified by content, not extension', () => {
  assert.equal(sniffSpreadsheet(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1])), 'xlsx');
  assert.equal(sniffSpreadsheet(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])), 'xls');
  assert.equal(sniffSpreadsheet(new TextEncoder().encode('الاسم,الجوال\nسارة,055')), 'csv');
  assert.equal(sniffSpreadsheet(new Uint8Array([0x4d, 0x5a, 0x00, 0x00])), null, 'an .exe renamed to .csv is refused');
});

// ---------------- column mapping ----------------
test('maps Arabic, English and misspelled headers', () => {
  const headers = ['الرقم الوظيفي', 'اسم الموظف', 'رقم الجوال', 'Email', 'تاريخ المباشره', 'Branch', 'رقم الهويه', 'ملاحظات'];
  const m = proposeMapping(headers).map((p) => p.field);
  assert.deepEqual(m, ['employee_no', 'full_name_ar', 'phone', 'email', 'hire_date', 'branch_code', 'national_id', null]);
});

test('typos still map, unrelated headers do not', () => {
  const m = proposeMapping(['Emplyee Number', 'Moblie', 'Favourite colour']);
  assert.equal(m[0]!.field, 'employee_no');
  assert.equal(m[1]!.field, 'phone');
  assert.equal(m[2]!.field, null);
});

test('header signature ignores order and spelling noise', () => {
  assert.equal(headerSignature(['الجوال', 'الاسم']), headerSignature(['الاسم ', 'الجوّال']));
});

// ---------------- row validation ----------------
const today = new Date('2026-12-07T00:00:00Z');

test('a clean row is green and normalised', () => {
  const r = validateEmployeeRow({
    employee_no: '١٠١', full_name_ar: '  سارة   التجريبية ', phone: '0551234567', email: 'Sara@Example.test',
    national_id: '1087654321', iban: 'SA03 8000 0000 6080 1016 7519', hire_date: 45658, branch_code: 'RUH-01', salary: '5,500',
  }, { branchCodes: new Set(['RUH-01']), today });
  assert.equal(r.status, 'ok', JSON.stringify(r.issues));
  assert.deepEqual(r.value, {
    employee_no: '101', full_name_ar: 'سارة التجريبية', phone: '+966551234567', email: 'sara@example.test',
    national_id: '1087654321', iban: 'SA0380000000608010167519', hire_date: '2025-01-01', branch_code: 'RUH-01', salary: 5500,
  });
});

test('errors are red with a reason in both languages', () => {
  const r = validateEmployeeRow({ full_name_ar: 'خالد', phone: '123', national_id: '1111111111', branch_code: 'X' },
    { branchCodes: new Set(['RUH-01']), today });
  assert.equal(r.status, 'error');
  const codes = r.issues.map((i) => `${i.field}:${i.code}`);
  assert.ok(codes.includes('employee_no:required'));
  assert.ok(codes.includes('phone:invalid'));
  assert.ok(codes.includes('national_id:invalid'));
  assert.ok(codes.includes('branch_code:unknown_branch'));
  for (const i of r.issues) assert.ok(i.ar && i.en);
});

test('warnings are yellow: formula stripped, ambiguous date, no contact', () => {
  const r = validateEmployeeRow({ employee_no: 'A-1', full_name_ar: '=سارة', hire_date: '03/04/2025' }, { today });
  assert.equal(r.status, 'warning');
  assert.equal(r.value.full_name_ar, 'سارة');
  assert.equal(r.value.hire_date, '2025-04-03', 'day first');
  const codes = r.issues.map((i) => i.code);
  assert.ok(codes.includes('formula_stripped') && codes.includes('ambiguous') && codes.includes('no_contact'));
});

test('Hijri dates get a specific message', () => {
  const r = validateEmployeeRow({ employee_no: '1', full_name_ar: 'نورة', phone: '0551234567', hire_date: '1446/07/01' }, { today });
  assert.equal(r.issues[0]!.code, 'hijri');
});

test('date parsing', () => {
  assert.deepEqual(parseDate('2025-02-30'), { iso: null, ambiguous: false }, 'no 30 February');
  assert.deepEqual(parseDate('٢٠٢٥/٠٢/٠١'), { iso: '2025-02-01', ambiguous: false });
  assert.deepEqual(parseDate('25/12/2025'), { iso: '2025-12-25', ambiguous: false });
});

test('duplicates inside the file are found', () => {
  const d = findInFileDuplicates([{ employee_no: '1' }, { employee_no: '2' }, { employee_no: '1' }], 'employee_no');
  assert.deepEqual([...d.entries()], [['1', [0, 2]]]);
});

// ---------------- passwords ----------------
test('password policy', () => {
  assert.equal(checkPassword('short').ok, false);
  assert.equal(checkPassword('password1234').ok, false);
  assert.equal(checkPassword('sara.qahtani-2026!', { email: 'sara.qahtani@example.test' }).ok, false);
  assert.equal(checkPassword('aaaaaaaaaaaaaa').ok, false);
  assert.equal(checkPassword('قهوة الصباح مع التمر').ok, true, 'Arabic passphrase accepted');
  assert.equal(checkPassword('correct horse battery staple').ok, true);
});

// ---------------- template round-trip ----------------
import { TEMPLATE_COLUMNS, isTemplateExampleRow } from '../src/index.ts';

test('every template header (Arabic and English, with *) maps back to its own field', () => {
  for (const lang of ['ar', 'en'] as const) {
    const headers = TEMPLATE_COLUMNS.map((c) => `${lang === 'ar' ? c.ar : c.en}${c.required ? ' *' : ''}`);
    const mapped = proposeMapping(headers).map((m) => m.field);
    assert.deepEqual(mapped, TEMPLATE_COLUMNS.map((c) => c.field), `${lang}: ${headers.join(' | ')}`);
  }
});

test('the template example row validates and is recognised as the example', () => {
  const raw = Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c.field, c.example]));
  assert.equal(isTemplateExampleRow(raw), true);
  assert.equal(validateEmployeeRow(raw, { branchCodes: new Set(['RUH-01']), today }).status, 'ok');
});
