\set ON_ERROR_STOP 1
\set tA '00000000-0000-7000-8000-00000000000a'
SELECT set_config('app.tenant_id', :'tA', false),
       set_config('app.user_id', '00000000-0000-7000-8000-0000000000a1', false),
       set_config('app.ip', '10.0.0.7', false);

-- 1. A change is logged with actor, before/after, and masked sensitive fields.
UPDATE employees SET full_name_en = 'Sara Updated', salary_enc = '\x0102'::bytea
 WHERE id = '00000000-0000-7000-8000-0000000a0e01';
DO $$
DECLARE r audit_log%ROWTYPE;
BEGIN
  SELECT * INTO r FROM audit_log WHERE entity = 'employees'
     AND entity_id = '00000000-0000-7000-8000-0000000a0e01' ORDER BY seq DESC LIMIT 1;
  ASSERT r.action = 'update', 'expected update entry';
  ASSERT r.actor_id = '00000000-0000-7000-8000-0000000000a1', 'actor not recorded';
  ASSERT r.before->>'full_name_en' = 'Sara Test' AND r.after->>'full_name_en' = 'Sara Updated', 'before/after wrong';
  ASSERT r.after->>'salary_enc' = '***', 'salary ciphertext leaked into audit log';
  ASSERT r.ip = '10.0.0.7'::inet, 'ip not recorded';
END $$;

-- 2. A no-op update does not add noise.
DO $$
DECLARE before_n bigint; after_n bigint;
BEGIN
  SELECT count(*) INTO before_n FROM audit_log;
  UPDATE employees SET full_name_en = full_name_en WHERE id = '00000000-0000-7000-8000-0000000a0e01';
  SELECT count(*) INTO after_n FROM audit_log;
  ASSERT after_n = before_n, 'no-op update was logged';
END $$;

-- 3. The API role cannot insert, edit or delete log rows.
DO $$ BEGIN
  BEGIN UPDATE audit_log SET action = 'x'; RAISE EXCEPTION 'audit update allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN DELETE FROM audit_log; RAISE EXCEPTION 'audit delete allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO audit_log (tenant_id, seq, action, entity, hash) VALUES (app.current_tenant(), 999, 'x', 'x', '\x00');
        RAISE EXCEPTION 'audit insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

-- 4. Business events go through the same chain, and the chain verifies.
SELECT app.audit_event('export', 'employees', NULL, '{"rows": 3, "format": "xlsx"}');
DO $$ BEGIN
  ASSERT app.audit_verify(app.current_tenant()) IS NULL, 'audit chain broken';
  ASSERT (SELECT count(*) FROM audit_log WHERE tenant_id <> app.current_tenant()) = 0, 'foreign audit rows visible';
END $$;

-- 5. Cannot write into another tenant's chain.
DO $$ BEGIN
  BEGIN
    PERFORM app.audit_write('00000000-0000-7000-8000-00000000000b', 'x', 'x', NULL, NULL, NULL, '{}');
    RAISE EXCEPTION 'wrote into B audit chain';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

\echo '02_audit: all checks passed'
