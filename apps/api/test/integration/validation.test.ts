import 'reflect-metadata'; // the real NestJS decorators need it before any controller loads
// The API's request schemas, run with the real zod library through the real ZodPipe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZodPipe } from '../../src/common/zod.pipe.ts';
import { EmployeeBody, ListQuery } from '../../src/employees/employees.controller.ts';
import { LoginBody, RegisterBody } from '../../src/auth/auth.controller.ts';
import { CreateCompany } from '../../src/tenants/tenants.controller.ts';
import { BranchesController } from '../../src/branches/branches.controller.ts';
import { EditRowBody, MappingBody } from '../../src/imports/imports.controller.ts';

const pipe = <T>(s: unknown) => new ZodPipe(s as never) as unknown as ZodPipe<T>;
const ok = (s: unknown, v: unknown) => pipe<Record<string, unknown>>(s).transform(v);
const issues = (s: unknown, v: unknown): string[] => {
  try { pipe(s).transform(v); return []; }
  catch (e) { return ((e as { response: { issues: Array<{ path: string; message: string }> } }).response.issues).map((i) => `${i.path}:${i.message}`); }
};

test('employee form: Saudi formats normalised exactly like the Excel import', () => {
  const v = ok(EmployeeBody, {
    employeeNo: ' 101 ', fullNameAr: 'سارة', phone: '٠٥٥١٢٣٤٥٦٧', email: ' Sara@Example.COM ',
    nationalId: '1087654321', iban: 'sa03 8000 0000 6080 1016 7519', hireDate: '2025-01-15', salary: 5500,
  });
  assert.equal(v.employeeNo, '101');
  assert.equal(v.phone, '+966551234567');
  assert.equal(v.email, 'sara@example.com');
  assert.equal(v.iban, 'SA0380000000608010167519');
});

test('employee form: invalid values are refused with a field path', () => {
  const r = issues(EmployeeBody, { employeeNo: '1', fullNameAr: 'س', phone: '123', email: 'x', nationalId: '1111111111', iban: 'SA00', hireDate: '2025-02-30', salary: -1 });
  for (const f of ['fullNameAr', 'phone', 'email', 'nationalId', 'iban', 'hireDate', 'salary']) {
    assert.ok(r.some((x) => x.startsWith(f + ':')), `${f} not rejected; got ${r.join(', ')}`);
  }
});

test('mass assignment: tenant, status, role and ids in the body are dropped', () => {
  const v = ok(EmployeeBody, { employeeNo: '1', fullNameAr: 'سارة', tenantId: 'evil', tenant_id: 'evil', status: 'terminated', role: 'owner', id: 'x', permissions: ['*'] });
  assert.deepEqual(Object.keys(v).sort(), ['employeeNo', 'fullNameAr']);
});

test('employee form: clearing optional fields with null is allowed', () => {
  const v = ok(EmployeeBody.partial(), { email: null, phone: null, fullNameEn: null });
  assert.equal(v.email, null);
  assert.equal(v.phone, null);
});

test('list query: limits enforced, text coerced', () => {
  assert.equal(ok(ListQuery, { limit: '50' }).limit, 50);
  assert.equal(ok(ListQuery, {}).limit, 50);
  assert.ok(issues(ListQuery, { limit: '100000' }).length > 0, 'unbounded page size');
  assert.ok(issues(ListQuery, { status: 'deleted' }).length > 0);
  assert.ok(issues(ListQuery, { q: 'x'.repeat(500) }).length > 0, 'unbounded search text');
});

test('sign-in and sign-up bodies', () => {
  assert.ok(issues(LoginBody, { login: 'a@b.co', password: '' }).length > 0);
  assert.ok(issues(LoginBody, { login: 'a@b.co', password: 'x'.repeat(5000) }).length > 0, 'huge password reaches Argon2 (CPU DoS)');
  assert.ok(issues(LoginBody, { login: 'a@b.co', password: 'p', tenantId: 'not-a-uuid' }).length > 0);
  assert.deepEqual(Object.keys(ok(RegisterBody, { email: 'a@b.co', password: 'p', isAdmin: true })).sort(), ['email', 'password']);
});

test('company: Saudi CR (10 digits) and VAT (15 digits, 3…3)', () => {
  assert.ok(ok(CreateCompany, { name: 'شركة', crNumber: '1010123456', vatNumber: '300000000000003' }));
  assert.ok(issues(CreateCompany, { name: 'شركة', crNumber: '12345' }).length > 0);
  assert.ok(issues(CreateCompany, { name: 'شركة', vatNumber: '100000000000003' }).length > 0);
  assert.ok(issues(CreateCompany, { name: ' ' }).length > 0, 'blank company name');
});

test('branch: geofence radius bounds and code format', () => {
  const s = BranchesController.schema;
  assert.ok(issues(s, { nameAr: 'فرع', geo: { lat: 24, lng: 46, radiusM: 5 } }).length > 0, 'radius below 20 m accepted');
  assert.ok(issues(s, { nameAr: 'فرع', code: 'RUH 01; DROP' }).length > 0);
  assert.ok(issues(s, { nameAr: 'فرع', geo: { lat: 124, lng: 46, radiusM: 100 } }).length > 0);
  assert.equal(ok(s, { nameAr: 'فرع' }).timezone, 'Asia/Riyadh');
});

test('import preview: an inline fix sends one field; unknown fields and oversize values are refused', () => {
  assert.deepEqual(ok(EditRowBody, { email: 'fixed@example.test' }), { email: 'fixed@example.test' });
  assert.deepEqual(ok(EditRowBody, { branch_code: 'RUH-01', salary: null }), { branch_code: 'RUH-01', salary: null });
  assert.ok(issues(EditRowBody, { tenant_id: 'x' }).length > 0, 'unknown field accepted');
  assert.ok(issues(EditRowBody, { full_name_ar: 'x'.repeat(301) }).length > 0, 'oversize value accepted');
  assert.deepEqual(ok(MappingBody, { 0: 'employee_no', 1: null }), { 0: 'employee_no', 1: null });
  assert.ok(issues(MappingBody, { 0: 'password_hash' }).length > 0);
});
