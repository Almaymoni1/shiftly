-- Fake development data only. Names, IDs and phone numbers are invented.
-- Two companies (A, B) and one person who works for both, to exercise isolation
-- and the unified multi-job view. Fixed UUIDs keep tests readable.

\set tA '00000000-0000-7000-8000-00000000000a'
\set tB '00000000-0000-7000-8000-00000000000b'
\set uOwnerA '00000000-0000-7000-8000-0000000000a1'
\set uOwnerB '00000000-0000-7000-8000-0000000000b1'
\set uShared '00000000-0000-7000-8000-0000000000c1'

-- password_hash is a non-working placeholder: these fake users cannot log in until you run
-- `pnpm --filter @shiftly/api dev:set-password owner.a@example.test` (see README).
INSERT INTO users (id, email, phone, password_hash, locale) VALUES
  (:'uOwnerA', 'owner.a@example.test', '+966500000001', '$argon2id$v=19$m=19456,t=2,p=1$ZGV2LW9ubHktc2FsdA$placeholderplaceholderplaceholder00', 'ar'),
  (:'uOwnerB', 'owner.b@example.test', '+966500000002', '$argon2id$v=19$m=19456,t=2,p=1$ZGV2LW9ubHktc2FsdA$placeholderplaceholderplaceholder00', 'en'),
  (:'uShared', 'shared@example.test',  '+966500000003', '$argon2id$v=19$m=19456,t=2,p=1$ZGV2LW9ubHktc2FsdA$placeholderplaceholderplaceholder00', 'ar');

INSERT INTO tenants (id, name, cr_number, plan) VALUES
  (:'tA', 'مطاعم الواحة التجريبية', '1010000001', 'pro'),
  (:'tB', 'Test Retail Co.', '1010000002', 'basic');

SELECT app.seed_system_roles(:'tA'), app.seed_system_roles(:'tB');

INSERT INTO memberships (tenant_id, user_id, role_id)
SELECT :'tA', :'uOwnerA', id FROM roles WHERE tenant_id = :'tA' AND key = 'owner';
INSERT INTO memberships (tenant_id, user_id, role_id)
SELECT :'tB', :'uOwnerB', id FROM roles WHERE tenant_id = :'tB' AND key = 'owner';
INSERT INTO memberships (tenant_id, user_id, role_id)
SELECT t, :'uShared', id FROM roles, unnest(ARRAY[:'tA', :'tB']::uuid[]) t
WHERE tenant_id = t AND key = 'employee';

INSERT INTO branches (id, tenant_id, name_ar, name_en, code, geo_lat, geo_lng, geo_radius_m) VALUES
  ('00000000-0000-7000-8000-0000000a0b01', :'tA', 'فرع العليا', 'Olaya', 'RUH-01', 24.6950, 46.6850, 150),
  ('00000000-0000-7000-8000-0000000a0b02', :'tA', 'فرع جدة',   'Jeddah', 'JED-01', 21.5433, 39.1728, 150),
  ('00000000-0000-7000-8000-0000000b0b01', :'tB', 'الفرع الرئيسي', 'Main', 'MAIN', 26.4207, 50.0888, 200);

INSERT INTO positions (id, tenant_id, name_ar, name_en, color) VALUES
  ('00000000-0000-7000-8000-0000000a0c01', :'tA', 'كاشير', 'Cashier', '#2563EB'),
  ('00000000-0000-7000-8000-0000000a0c02', :'tA', 'طاهٍ', 'Cook', '#16A34A'),
  ('00000000-0000-7000-8000-0000000b0c01', :'tB', 'مندوب مبيعات', 'Sales associate', '#9333EA');

INSERT INTO employees (id, tenant_id, membership_id, employee_no, full_name_ar, full_name_en, email, phone, hire_date)
VALUES
  ('00000000-0000-7000-8000-0000000a0e01', :'tA', NULL, 'A-001', 'سارة التجريبية', 'Sara Test', 'sara@example.test', '+966500000101', '2025-01-15'),
  ('00000000-0000-7000-8000-0000000a0e02', :'tA', NULL, 'A-002', 'خالد المثال', 'Khalid Sample', 'khalid@example.test', '+966500000102', '2025-03-01'),
  ('00000000-0000-7000-8000-0000000b0e01', :'tB', NULL, 'B-001', 'ليلى الوهمية', 'Layla Fake', 'layla@example.test', '+966500000201', '2024-11-10');

-- The shared person is an employee in both companies, with two jobs at company A.
INSERT INTO employees (id, tenant_id, membership_id, employee_no, full_name_ar, email)
SELECT '00000000-0000-7000-8000-0000000a0e03', :'tA', m.id, 'A-003', 'نورة المشتركة', 'shared@example.test'
FROM memberships m WHERE m.tenant_id = :'tA' AND m.user_id = :'uShared';
INSERT INTO employees (id, tenant_id, membership_id, employee_no, full_name_ar, email)
SELECT '00000000-0000-7000-8000-0000000b0e03', :'tB', m.id, 'B-003', 'نورة المشتركة', 'shared@example.test'
FROM memberships m WHERE m.tenant_id = :'tB' AND m.user_id = :'uShared';

INSERT INTO employee_assignments (tenant_id, employee_id, branch_id, position_id, is_primary) VALUES
  (:'tA', '00000000-0000-7000-8000-0000000a0e01', '00000000-0000-7000-8000-0000000a0b01', '00000000-0000-7000-8000-0000000a0c01', true),
  (:'tA', '00000000-0000-7000-8000-0000000a0e03', '00000000-0000-7000-8000-0000000a0b01', '00000000-0000-7000-8000-0000000a0c01', true),
  (:'tA', '00000000-0000-7000-8000-0000000a0e03', '00000000-0000-7000-8000-0000000a0b02', '00000000-0000-7000-8000-0000000a0c02', false),
  (:'tB', '00000000-0000-7000-8000-0000000b0e03', '00000000-0000-7000-8000-0000000b0b01', '00000000-0000-7000-8000-0000000b0c01', true);
