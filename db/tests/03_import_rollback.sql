\set ON_ERROR_STOP 1
\set tA '00000000-0000-7000-8000-00000000000a'
SELECT set_config('app.tenant_id', :'tA', false),
       set_config('app.user_id', '00000000-0000-7000-8000-0000000000a1', false);

-- Simulate what the import worker does on commit: one new employee, one updated employee.
DO $$
DECLARE bid uuid; new_id uuid; old_row jsonb; ts timestamptz;
BEGIN
  INSERT INTO import_batches (tenant_id, kind, status, file_name, file_key, file_sha256, match_key, duplicate_mode)
  VALUES (app.current_tenant(), 'employees', 'committing', 'staff.xlsx', 'k', '\x00', 'employee_no', 'update')
  RETURNING id INTO bid;

  INSERT INTO employees (tenant_id, employee_no, full_name_ar) VALUES (app.current_tenant(), 'A-900', 'موظف مستورد')
  RETURNING id, updated_at INTO new_id, ts;
  INSERT INTO import_changes (tenant_id, batch_id, entity, entity_id, action, after_at)
  VALUES (app.current_tenant(), bid, 'employees', new_id, 'created', ts);

  SELECT to_jsonb(e) INTO old_row FROM employees e WHERE id = '00000000-0000-7000-8000-0000000a0e02';
  UPDATE employees SET full_name_ar = 'اسم من الملف' WHERE id = '00000000-0000-7000-8000-0000000a0e02'
  RETURNING updated_at INTO ts;
  INSERT INTO import_changes (tenant_id, batch_id, entity, entity_id, action, before, after_at)
  VALUES (app.current_tenant(), bid, 'employees', '00000000-0000-7000-8000-0000000a0e02', 'updated', old_row, ts);

  UPDATE import_batches SET status = 'committed', committed_at = now() WHERE id = bid;
  PERFORM set_config('test.batch', bid::text, false);
END $$;

-- Rollback restores the old name and removes the new employee.
DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM app.import_rollback(current_setting('test.batch')::uuid);
  ASSERT r.deleted = 1 AND r.restored = 1 AND r.conflicts = 0, format('unexpected result %s', r);
  ASSERT NOT EXISTS (SELECT 1 FROM employees WHERE employee_no = 'A-900'), 'created employee not removed';
  ASSERT (SELECT full_name_ar FROM employees WHERE id = '00000000-0000-7000-8000-0000000a0e02') = 'خالد المثال',
    'updated employee not restored';
  ASSERT (SELECT status FROM import_batches WHERE id = current_setting('test.batch')::uuid) = 'rolled_back',
    'batch not marked rolled back';
END $$;

-- A second rollback is refused.
DO $$ BEGIN
  BEGIN
    PERFORM app.import_rollback(current_setting('test.batch')::uuid);
    RAISE EXCEPTION 'double rollback allowed';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
  END;
END $$;

-- Conflict protection: a row edited after the import blocks rollback unless forced.
DO $$
DECLARE bid uuid; ts timestamptz; old_row jsonb;
BEGIN
  INSERT INTO import_batches (tenant_id, kind, status, file_name, file_key, file_sha256)
  VALUES (app.current_tenant(), 'employees', 'committing', 'b.xlsx', 'k2', '\x00') RETURNING id INTO bid;
  SELECT to_jsonb(e) INTO old_row FROM employees e WHERE id = '00000000-0000-7000-8000-0000000a0e02';
  UPDATE employees SET hire_date = '2025-04-01' WHERE id = '00000000-0000-7000-8000-0000000a0e02'
  RETURNING updated_at INTO ts;
  INSERT INTO import_changes (tenant_id, batch_id, entity, entity_id, action, before, after_at)
  VALUES (app.current_tenant(), bid, 'employees', '00000000-0000-7000-8000-0000000a0e02', 'updated', old_row, ts - interval '1 second');
  UPDATE import_batches SET status = 'committed', committed_at = now() WHERE id = bid;
  BEGIN
    PERFORM app.import_rollback(bid);
    RAISE EXCEPTION 'rollback ignored a later edit';
  EXCEPTION WHEN serialization_failure THEN NULL;  -- 40001 = conflicts found
  END;
END $$;

-- Another company cannot see or roll back A's batches.
SELECT set_config('app.tenant_id', '00000000-0000-7000-8000-00000000000b', false);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM import_batches) = 0, 'B sees A import batches';
  BEGIN
    PERFORM app.import_rollback(current_setting('test.batch')::uuid);
    RAISE EXCEPTION 'B reached A batch';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
END $$;

\echo '03_import_rollback: all checks passed'
