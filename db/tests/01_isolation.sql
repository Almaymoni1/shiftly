-- Runs as app_user (the API's role). Each DO block raises on failure; run.sh stops at the first one.
\set ON_ERROR_STOP 1
\set tA '00000000-0000-7000-8000-00000000000a'
\set tB '00000000-0000-7000-8000-00000000000b'

-- 1. Guard for the future: every table that has tenant_id must have RLS enabled AND forced.
DO $$
DECLARE missing text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO missing
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
    AND NOT (c.relrowsecurity AND c.relforcerowsecurity);
  ASSERT missing IS NULL, 'tables with tenant_id but without forced RLS: ' || missing;
END $$;

-- 2. No context => nothing visible (default deny).
SELECT set_config('app.tenant_id', '', false), set_config('app.user_id', '', false);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM employees) = 0, 'employees visible without tenant context';
  ASSERT (SELECT count(*) FROM branches) = 0, 'branches visible without tenant context';
  ASSERT (SELECT count(*) FROM tenants) = 0, 'tenants visible without tenant context';
END $$;

-- 3. Company A sees only its own rows.
SELECT set_config('app.tenant_id', :'tA', false),
       set_config('app.user_id', '00000000-0000-7000-8000-0000000000a1', false);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM employees) = 3, 'A should see exactly its 3 employees';
  ASSERT (SELECT count(*) FROM employees WHERE tenant_id <> app.current_tenant()) = 0, 'A sees foreign employees';
  ASSERT (SELECT count(*) FROM tenants) = 1, 'A should see only its own tenant row';
  ASSERT (SELECT count(*) FROM employee_assignments) = 3, 'A should see 3 assignments';
END $$;

-- 4. Direct access to B's row by id returns nothing, and writes affect nothing.
DO $$
DECLARE n int;
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM employees WHERE id = '00000000-0000-7000-8000-0000000b0e01'),
    'IDOR: A can read B employee by id';
  UPDATE employees SET full_name_ar = 'hacked' WHERE id = '00000000-0000-7000-8000-0000000b0e01';
  GET DIAGNOSTICS n = ROW_COUNT; ASSERT n = 0, 'A updated a B employee';
  DELETE FROM branches WHERE id = '00000000-0000-7000-8000-0000000b0b01';
  GET DIAGNOSTICS n = ROW_COUNT; ASSERT n = 0, 'A deleted a B branch';
END $$;

-- 5. A cannot insert a row labelled as B (WITH CHECK).
DO $$ BEGIN
  BEGIN
    INSERT INTO branches (tenant_id, name_ar) VALUES ('00000000-0000-7000-8000-00000000000b', 'x');
    RAISE EXCEPTION 'insert into B succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;  -- 42501 row-level security violation
  END;
END $$;

-- 6. A cannot move its own row into B.
DO $$ BEGIN
  BEGIN
    UPDATE branches SET tenant_id = '00000000-0000-7000-8000-00000000000b'
     WHERE id = '00000000-0000-7000-8000-0000000a0b01';
    RAISE EXCEPTION 'moved a row to B';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- 7. Composite foreign keys: an A assignment cannot point at a B branch, even with a known id.
DO $$ BEGIN
  BEGIN
    INSERT INTO employee_assignments (tenant_id, employee_id, branch_id)
    VALUES (app.current_tenant(), '00000000-0000-7000-8000-0000000a0e01', '00000000-0000-7000-8000-0000000b0b01');
    RAISE EXCEPTION 'cross-tenant assignment accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END $$;

-- 8. Password hashes are not readable by the API role, even for itself.
DO $$ BEGIN
  BEGIN
    PERFORM password_hash FROM users LIMIT 1;
    RAISE EXCEPTION 'password_hash readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- 9. Users: A sees its members (owner + shared person), never B's owner.
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM users) = 2, 'A should see 2 users, saw ' || (SELECT count(*) FROM users);
  ASSERT NOT EXISTS (SELECT 1 FROM users WHERE email = 'owner.b@example.test'), 'A sees B owner';
END $$;

-- 10. Company B, same queries, mirror result.
SELECT set_config('app.tenant_id', :'tB', false),
       set_config('app.user_id', '00000000-0000-7000-8000-0000000000b1', false);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM employees) = 2, 'B should see exactly its 2 employees';
  ASSERT NOT EXISTS (SELECT 1 FROM employees WHERE full_name_ar = 'hacked'), 'A write leaked into B';
  ASSERT (SELECT count(*) FROM branches) = 1, 'B should see 1 branch (A delete must not have removed it)';
END $$;

-- 11. The person in both companies sees both in the tenant switcher, and nothing else.
SELECT set_config('app.user_id', '00000000-0000-7000-8000-0000000000c1', false);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM app.my_memberships()) = 2, 'shared user should see 2 companies';
END $$;

-- 12. Creating a company for someone else is refused.
DO $$ BEGIN
  BEGIN
    PERFORM app.create_tenant_with_owner('Evil Co', '00000000-0000-7000-8000-0000000000a1', NULL, NULL);
    RAISE EXCEPTION 'created tenant for another user';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

\echo '01_isolation: all checks passed'
