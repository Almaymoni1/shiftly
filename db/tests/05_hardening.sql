-- Regression tests for the weaknesses found in the attack round (migration 0007). Runs as app_user.
\set ON_ERROR_STOP 1
\set tA '00000000-0000-7000-8000-00000000000a'

-- Audit forgery: no tenant context must not allow writing into a company's chain.
SELECT set_config('app.tenant_id', '', false), set_config('app.user_id', '', false);
DO $$ BEGIN
  BEGIN
    PERFORM app.audit_write('00000000-0000-7000-8000-00000000000a', 'export', 'employees', NULL, NULL, NULL, '{"forged":true}');
    RAISE EXCEPTION 'forged audit entry accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Company creation still audits its own tenant row (trigger path, no context yet).
SELECT set_config('app.user_id', '00000000-0000-7000-8000-0000000000c1', false);
DO $$
DECLARE tid uuid;
BEGIN
  tid := app.create_tenant_with_owner('شركة تدقيق', app.current_user_id(), NULL, NULL);
  PERFORM set_config('app.tenant_id', tid::text, false);
  ASSERT (SELECT count(*) FROM audit_log WHERE entity = 'tenants' AND action = 'insert') = 1, 'tenant creation not audited';
  ASSERT app.audit_verify(tid) IS NULL, 'new chain broken';
END $$;

-- Lockout: a very long failure history must not overflow; the lock stays capped at 1 hour.
SELECT set_config('app.tenant_id', '', false), set_config('app.user_id', '', false);
DO $$
DECLARE uid uuid := '00000000-0000-7000-8000-0000000000b1'; i int; r record;
BEGIN
  FOR i IN 1..120 LOOP PERFORM app.auth_record_login(uid, false); END LOOP;
  SELECT * INTO r FROM app.auth_find_user('owner.b@example.test');
  ASSERT r.locked_until <= now() + interval '1 hour', 'lock longer than 1 hour';
  ASSERT app.auth_lock_state(uid) IS NOT NULL, 'lock state not reported';
  PERFORM app.auth_record_login(uid, true);
  ASSERT app.auth_lock_state(uid) IS NULL, 'success did not clear the lock';
END $$;

\echo '05_hardening: all checks passed'
