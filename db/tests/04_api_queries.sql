-- The statements the API issues, run as app_user with the same context the API sets.
-- Catches grant/RLS mistakes that unit tests can't see. Keep in sync with apps/api/src.
\set ON_ERROR_STOP 1
\set tA '00000000-0000-7000-8000-00000000000a'
\set uA '00000000-0000-7000-8000-0000000000a1'
\set uS '00000000-0000-7000-8000-0000000000c1'

-- ---- auth: register → login lookup → session create → rotate → reuse detection ----------
SELECT set_config('app.tenant_id', '', false), set_config('app.user_id', '', false);
DO $$
DECLARE uid uuid; r record;
BEGIN
  uid := app.auth_register_user('new.person@example.test', NULL, '$argon2id$v=19$m=19456,t=2,p=1$x$y', 'ar');
  SELECT * INTO r FROM app.auth_find_user('NEW.PERSON@example.test');   -- citext: case-insensitive
  ASSERT r.id = uid AND r.password_hash LIKE '$argon2id$%', 'login lookup failed';
  PERFORM app.auth_record_login(uid, false);
  PERFORM app.auth_record_login(uid, false); PERFORM app.auth_record_login(uid, false);
  PERFORM app.auth_record_login(uid, false); PERFORM app.auth_record_login(uid, false);
  SELECT * INTO r FROM app.auth_find_user('new.person@example.test');
  ASSERT r.failed_logins = 5 AND r.locked_until > now(), 'lockout after 5 failures missing';
  PERFORM app.auth_record_login(uid, true);
  SELECT * INTO r FROM app.auth_find_user('new.person@example.test');
  ASSERT r.failed_logins = 0 AND r.locked_until IS NULL, 'successful login did not reset lockout';
  PERFORM set_config('test.new_user', uid::text, false);
END $$;

-- AuthService.createSession / revokeSession / refresh, as the owner of company A.
SELECT set_config('app.user_id', :'uA', false);
DO $$
DECLARE sid uuid; fam uuid := gen_random_uuid(); r record; n int;
BEGIN
  sid := app.auth_create_session('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-00000000000a',
           '\x01'::bytea, fam, NULL, 'iPhone', 'dev-1', '10.0.0.1'::inet, 'test-agent', '30 days'::interval);
  -- revokeSession() exactly as written in auth.service.ts
  UPDATE sessions SET revoked_at = now(), revoked_reason = 'rotated' WHERE id = sid AND revoked_at IS NULL
  RETURNING tenant_id, family_id, mfa_at INTO r;
  ASSERT r.family_id = fam, 'family_id not returned';
  SELECT * INTO r FROM app.auth_find_session('\x01'::bytea);
  ASSERT r.revoked_at IS NOT NULL, 'rotated session should be revoked';
  PERFORM app.auth_create_session('00000000-0000-7000-8000-0000000000a1', NULL, '\x02'::bytea, fam, NULL, NULL, NULL, NULL, 'ua', '30 days');
  PERFORM app.auth_revoke_family(fam, 'refresh_reuse');   -- reuse of \x01 detected
  SELECT count(*) INTO n FROM sessions WHERE family_id = fam AND revoked_at IS NULL;
  ASSERT n = 0, 'family not fully revoked';
  BEGIN   -- creating a session for a company you don't belong to is refused
    PERFORM app.auth_create_session('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-00000000000b',
              '\x03'::bytea, gen_random_uuid(), NULL, NULL, NULL, NULL, 'ua', '1 day');
    RAISE EXCEPTION 'session for foreign tenant created';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN   -- the refresh hash is never readable through the table
    PERFORM refresh_hash FROM sessions LIMIT 1;
    RAISE EXCEPTION 'refresh_hash readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- MFA factor storage (per-user RLS).
DO $$ BEGIN
  INSERT INTO mfa_factors (user_id, type, secret_enc, label) VALUES (app.current_user_id(), 'totp', '\x00', 'Authenticator');
  UPDATE mfa_factors SET confirmed_at = now(), last_used_at = to_timestamp(56666666 * 30) WHERE user_id = app.current_user_id();
  ASSERT (SELECT count(*) FROM mfa_factors) = 1, 'own factor not visible';
END $$;
SELECT set_config('app.user_id', :'uS', false);
DO $$ BEGIN ASSERT (SELECT count(*) FROM mfa_factors) = 0, 'another user''s MFA factor is visible'; END $$;

-- ---- AuthGuard membership load (tenant A, owner) ------------------------------------------
SELECT set_config('app.tenant_id', :'tA', false), set_config('app.user_id', :'uA', false);
DO $$
DECLARE r record;
BEGIN
  SELECT rl.key AS role_key, rl.permissions, rl.scope, e.id AS employee_id, m.id AS membership_id INTO r
    FROM memberships m JOIN roles rl ON rl.id = m.role_id
    LEFT JOIN employees e ON e.membership_id = m.id AND e.status <> 'terminated'
   WHERE m.user_id = '00000000-0000-7000-8000-0000000000a1' AND m.status = 'active';
  ASSERT r.role_key = 'owner' AND r.permissions = ARRAY['*'], 'guard membership query wrong';
END $$;

-- KeyService: first use creates the tenant data key; it can be read back but not deleted.
DO $$ BEGIN
  INSERT INTO tenant_keys (tenant_id, version, kek_id, wrapped_dek) VALUES (app.current_tenant(), 1, 'dev-local-v1', '\x00')
  ON CONFLICT (tenant_id, version) DO NOTHING;
  ASSERT (SELECT count(*) FROM tenant_keys) = 1, 'tenant key not readable';
  BEGIN DELETE FROM tenant_keys; RAISE EXCEPTION 'tenant key deletable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

-- ---- EmployeesService.list: scopeWhere('branches') for a branch manager of Olaya ----------
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM employees e
   WHERE (EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_id = e.id
                  AND a.branch_id = ANY(ARRAY['00000000-0000-7000-8000-0000000a0b01']::uuid[])));
  ASSERT n = 2, 'Olaya should have 2 employees (Sara + shared person), got ' || n;
  -- unified multi-job view: the shared person has 2 assignments in A
  SELECT count(*) INTO n FROM employee_assignments WHERE employee_id = '00000000-0000-7000-8000-0000000a0e03';
  ASSERT n = 2, 'shared person should have 2 jobs in company A';
END $$;

-- ---- Company creation from the onboarding wizard ------------------------------------------
SELECT set_config('app.tenant_id', '', false), set_config('app.user_id', current_setting('test.new_user'), false);
DO $$
DECLARE tid uuid; n int;
BEGIN
  tid := app.create_tenant_with_owner('شركة جديدة للاختبار', app.current_user_id(), '1010999999', NULL);
  SELECT count(*) INTO n FROM app.my_memberships() WHERE tenant_id = tid AND role_key = 'owner';
  ASSERT n = 1, 'new owner membership missing';
  PERFORM set_config('test.new_tenant', tid::text, false);
END $$;
-- After switch-tenant, the new owner sees the five system roles and an empty company.
SELECT set_config('app.tenant_id', current_setting('test.new_tenant'), false);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM roles WHERE is_system) = 5, 'system roles not seeded';
  ASSERT (SELECT count(*) FROM employees) = 0, 'new company is not empty';
  ASSERT (SELECT trial_ends_at::date FROM tenants) = (now() + interval '30 days')::date, '30-day trial not set';
END $$;

-- ---- Import pipeline statements (processor + service) -------------------------------------
SELECT set_config('app.tenant_id', :'tA', false), set_config('app.user_id', :'uA', false);
DO $$
DECLARE bid uuid; r record;
BEGIN
  INSERT INTO import_batches (tenant_id, kind, status, file_name, file_key, file_sha256, created_by)
  VALUES (app.current_tenant(), 'employees', 'uploaded', 'x.xlsx', 'pending', '\x00', app.current_user_id()) RETURNING id INTO bid;
  UPDATE import_batches SET file_key = 'k', status = 'validating', mapping = '{"0":"employee_no","1":"full_name_ar"}' WHERE id = bid;
  INSERT INTO column_mappings (tenant_id, kind, signature, mapping) VALUES (app.current_tenant(), 'employees', 'a|b', '{}')
  ON CONFLICT (tenant_id, kind, signature) DO UPDATE SET mapping = EXCLUDED.mapping, updated_at = now();
  INSERT INTO import_rows (tenant_id, batch_id, row_no, raw, value, status, issues, match_id) VALUES
    (app.current_tenant(), bid, 2, '{}', '{"employee_no":"A-500","full_name_ar":"جديد"}', 'ok', '[]', NULL),
    (app.current_tenant(), bid, 3, '{}', '{"employee_no":"A-001","full_name_ar":"سارة"}', 'warning', '[]', '00000000-0000-7000-8000-0000000a0e01'),
    (app.current_tenant(), bid, 4, '{}', '{}', 'error', '[]', NULL);
  -- ImportsService.recount()
  UPDATE import_batches b SET row_count = c.total, ok_count = c.ok, warning_count = c.warn, error_count = c.err
    FROM (SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'ok')::int AS ok,
                 count(*) FILTER (WHERE status = 'warning')::int AS warn, count(*) FILTER (WHERE status = 'error')::int AS err
            FROM import_rows WHERE batch_id = bid) c WHERE b.id = bid;
  SELECT row_count, ok_count, warning_count, error_count INTO r FROM import_batches WHERE id = bid;
  ASSERT (r.row_count, r.ok_count, r.warning_count, r.error_count) = (3, 1, 1, 1), 'recount wrong';

  -- Processor commit: a conflicting row is rolled back (the API uses SAVEPOINT; a plpgsql sub-block
  -- has the same semantics) and reported on its row, while the rest commits.
  UPDATE import_batches SET status = 'committing' WHERE id = bid;
  BEGIN
    INSERT INTO employees (tenant_id, employee_no, full_name_ar, email) VALUES (app.current_tenant(), 'A-501', 'x', 'sara@example.test');
    RAISE EXCEPTION 'duplicate email accepted';
  EXCEPTION WHEN unique_violation THEN
    UPDATE import_rows SET status = 'error', issues = issues || '[{"code":"conflict"}]'::jsonb WHERE batch_id = bid AND row_no = 3;
  END;
  INSERT INTO employees (tenant_id, employee_no, full_name_ar) VALUES (app.current_tenant(), 'A-500', 'جديد');
  UPDATE import_batches SET status = 'committed', committed_at = now() WHERE id = bid;
  ASSERT (SELECT status FROM import_rows WHERE batch_id = bid AND row_no = 3) = 'error', 'conflict not reported on the row';
  ASSERT EXISTS (SELECT 1 FROM employees WHERE employee_no = 'A-500'), 'good row not committed';
END $$;

-- ---- Audit endpoint queries ---------------------------------------------------------------
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM (SELECT seq, at, actor_id, action, entity, entity_id, before, after, meta, ip
                                  FROM audit_log WHERE entity = 'employees' ORDER BY seq DESC LIMIT 50) x) > 0, 'audit list empty';
  ASSERT app.audit_verify(app.current_tenant()) IS NULL, 'audit chain broken after API-style writes';
END $$;

\echo '04_api_queries: all checks passed'
