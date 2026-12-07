-- 0005 Excel import batches, saved column mappings, and 72-hour rollback.
-- Every row a commit creates or changes is recorded in import_changes with its previous
-- value, so app.import_rollback() can undo the batch exactly — and refuses to overwrite
-- anything edited by someone after the import.

CREATE TABLE import_batches (
  id              uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('employees','branches','shifts','leave_balances','documents')),
  status          text NOT NULL DEFAULT 'uploaded' CHECK (status IN
                    ('uploaded','validating','ready','committing','committed','failed','rolled_back')),
  file_name       text NOT NULL,
  file_key        text NOT NULL,              -- object-storage key under the tenant prefix
  file_sha256     bytea NOT NULL,
  row_count       int NOT NULL DEFAULT 0,
  ok_count        int NOT NULL DEFAULT 0,
  warning_count   int NOT NULL DEFAULT 0,
  error_count     int NOT NULL DEFAULT 0,
  match_key       text CHECK (match_key IN ('employee_no','email','phone')),
  duplicate_mode  text CHECK (duplicate_mode IN ('update','skip','create')),
  mapping         jsonb,
  error_file_key  text,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  committed_at    timestamptz,
  rolled_back_at  timestamptz,
  UNIQUE (tenant_id, id)
);
CREATE INDEX import_batches_recent ON import_batches (tenant_id, created_at DESC);

CREATE TABLE import_changes (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  batch_id    uuid NOT NULL,
  entity      text NOT NULL CHECK (entity IN ('employees','branches','employee_assignments')),
  entity_id   uuid NOT NULL,
  action      text NOT NULL CHECK (action IN ('created','updated')),
  before      jsonb,                         -- full previous row for 'updated'
  after_at    timestamptz NOT NULL,          -- updated_at right after the import wrote it
  FOREIGN KEY (tenant_id, batch_id) REFERENCES import_batches (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX import_changes_batch ON import_changes (tenant_id, batch_id);

-- Remembered header → field mapping per tenant, keyed by the normalized header signature.
CREATE TABLE column_mappings (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  signature   text NOT NULL,
  mapping     jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, signature)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['import_batches','import_changes','column_mappings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO app_user
                    USING (tenant_id = app.current_tenant())
                    WITH CHECK (tenant_id = app.current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON import_batches, column_mappings TO app_user;
GRANT SELECT, INSERT ON import_changes TO app_user;

CREATE TRIGGER import_batches_audit AFTER INSERT OR UPDATE OR DELETE ON import_batches
  FOR EACH ROW EXECUTE FUNCTION app.audit_row();

-- Undo a committed batch. Runs as the caller, so RLS still applies.
-- Returns counts; raises if the window has passed or rows were edited after the import
-- (unless p_force, which an HR manager confirms in the UI after seeing the conflicts).
CREATE OR REPLACE FUNCTION app.import_rollback(p_batch uuid, p_force boolean DEFAULT false)
RETURNS TABLE (deleted int, restored int, conflicts int)
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  b import_batches%ROWTYPE;
  c record; n_del int := 0; n_res int := 0; n_conf int := 0; cur_updated timestamptz;
BEGIN
  SELECT * INTO b FROM import_batches WHERE id = p_batch FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'batch not found' USING ERRCODE = 'P0002'; END IF;
  IF b.status <> 'committed' THEN RAISE EXCEPTION 'batch is %', b.status USING ERRCODE = '55000'; END IF;
  IF now() > b.committed_at + interval '72 hours' THEN RAISE EXCEPTION 'rollback window closed' USING ERRCODE = '55000'; END IF;

  -- Pass 1: count rows touched since the import.
  FOR c IN SELECT * FROM import_changes WHERE batch_id = p_batch LOOP
    IF c.entity = 'employees' THEN
      SELECT updated_at INTO cur_updated FROM employees WHERE id = c.entity_id;
      IF FOUND AND cur_updated > c.after_at THEN n_conf := n_conf + 1; END IF;
    ELSIF c.entity = 'branches' THEN
      SELECT updated_at INTO cur_updated FROM branches WHERE id = c.entity_id;
      IF FOUND AND cur_updated > c.after_at THEN n_conf := n_conf + 1; END IF;
    END IF;
  END LOOP;
  IF n_conf > 0 AND NOT p_force THEN
    RAISE EXCEPTION 'rows changed after import: %', n_conf USING ERRCODE = '40001',
      HINT = 'Review the conflicts, then call again with p_force => true.';
  END IF;

  -- Pass 2: undo, newest change first.
  FOR c IN SELECT * FROM import_changes WHERE batch_id = p_batch ORDER BY id DESC LOOP
    IF c.action = 'created' THEN
      EXECUTE format('DELETE FROM %I WHERE id = $1', c.entity) USING c.entity_id;
      n_del := n_del + 1;
    ELSIF c.entity = 'employees' THEN
      UPDATE employees e SET
        employee_no = r.employee_no, full_name_ar = r.full_name_ar, full_name_en = r.full_name_en,
        email = r.email, phone = r.phone, department_id = r.department_id, manager_id = r.manager_id,
        hire_date = r.hire_date, national_id_enc = r.national_id_enc, national_id_hash = r.national_id_hash,
        iban_enc = r.iban_enc, salary_enc = r.salary_enc, ramadan_reduced_hours = r.ramadan_reduced_hours,
        status = r.status
      FROM jsonb_populate_record(NULL::employees, c.before) r
      WHERE e.id = c.entity_id;
      n_res := n_res + 1;
    ELSIF c.entity = 'branches' THEN
      UPDATE branches x SET
        name_ar = r.name_ar, name_en = r.name_en, code = r.code, timezone = r.timezone,
        geo_lat = r.geo_lat, geo_lng = r.geo_lng, geo_radius_m = r.geo_radius_m,
        budget_monthly = r.budget_monthly
      FROM jsonb_populate_record(NULL::branches, c.before) r
      WHERE x.id = c.entity_id;
      n_res := n_res + 1;
    END IF;
  END LOOP;

  UPDATE import_batches SET status = 'rolled_back', rolled_back_at = now() WHERE id = p_batch;
  PERFORM app.audit_event('import.rollback', 'import_batches', p_batch::text,
    jsonb_build_object('deleted', n_del, 'restored', n_res, 'conflicts', n_conf, 'forced', p_force));
  RETURN QUERY SELECT n_del, n_res, n_conf;
END $$;
GRANT EXECUTE ON FUNCTION app.import_rollback(uuid, boolean) TO app_user;
