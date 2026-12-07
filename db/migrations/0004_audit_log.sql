-- 0004 Tamper-evident audit log.
-- * Written by database triggers, so no API code path can forget to log a change.
-- * Append-only: UPDATE/DELETE are refused by trigger for every role, the owner included.
-- * Hash chain per tenant: hash = sha256(prev_hash || canonical row). app.audit_verify() finds breaks.
-- * Sensitive columns (*_enc, *_hash, password_hash) are masked before they reach the log.

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  seq         bigint NOT NULL,                  -- per-tenant sequence, gap-free
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id    uuid,                             -- NULL = system job
  action      text NOT NULL,                    -- insert | update | delete | export | login | ...
  entity      text NOT NULL,
  entity_id   text,
  before      jsonb,
  after       jsonb,
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          inet,
  request_id  text,
  prev_hash   bytea,
  hash        bytea NOT NULL,
  UNIQUE (tenant_id, seq)
);
CREATE INDEX audit_entity_idx ON audit_log (tenant_id, entity, entity_id);
CREATE INDEX audit_at_idx ON audit_log (tenant_id, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR SELECT TO app_user
  USING (tenant_id = app.current_tenant());
GRANT SELECT ON audit_log TO app_user;   -- no INSERT: rows only come from app.audit_write()

CREATE OR REPLACE FUNCTION app.mask_sensitive(j jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN j IS NULL THEN NULL ELSE coalesce((
    SELECT jsonb_object_agg(k,
      CASE WHEN k ~ '(_enc|_hash)$' OR k = 'password_hash'
           THEN CASE WHEN v = 'null'::jsonb THEN v ELSE '"***"'::jsonb END
           ELSE v END)
    FROM jsonb_each(j) AS e(k, v)), '{}'::jsonb) END
$$;

-- The single writer. SECURITY DEFINER so app_user can log without INSERT rights on the table.
CREATE OR REPLACE FUNCTION app.audit_write(
  p_tenant uuid, p_action text, p_entity text, p_entity_id text,
  p_before jsonb, p_after jsonb, p_meta jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE
  last_seq bigint; last_hash bytea; new_seq bigint; payload text; h bytea;
  v_ip inet := NULLIF(current_setting('app.ip', true), '')::inet;
  v_req text := NULLIF(current_setting('app.request_id', true), '');
  v_actor uuid := app.current_user_id();
  v_before jsonb := app.mask_sensitive(p_before);
  v_after jsonb := app.mask_sensitive(p_after);
BEGIN
  IF p_tenant IS NULL THEN RETURN; END IF;
  -- A caller may only write to its own tenant's chain (triggers always pass the row's tenant).
  IF app.current_tenant() IS NOT NULL AND p_tenant <> app.current_tenant() THEN
    RAISE EXCEPTION 'audit tenant mismatch' USING ERRCODE = '42501';
  END IF;
  -- Serialize writers per tenant so the chain has no forks.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text, 42));
  SELECT seq, hash INTO last_seq, last_hash FROM audit_log
   WHERE tenant_id = p_tenant ORDER BY seq DESC LIMIT 1;
  new_seq := coalesce(last_seq, 0) + 1;
  payload := concat_ws('|', p_tenant, new_seq, v_actor, p_action, p_entity, p_entity_id,
                       v_before::text, v_after::text, coalesce(p_meta, '{}'::jsonb)::text);
  h := digest(coalesce(last_hash, ''::bytea) || convert_to(payload, 'UTF8'), 'sha256');
  INSERT INTO audit_log (tenant_id, seq, actor_id, action, entity, entity_id, before, after,
                         meta, ip, request_id, prev_hash, hash)
  VALUES (p_tenant, new_seq, v_actor, p_action, p_entity, p_entity_id, v_before, v_after,
          coalesce(p_meta, '{}'::jsonb), v_ip, v_req, last_hash, h);
END $$;
REVOKE ALL ON FUNCTION app.audit_write(uuid,text,text,text,jsonb,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_write(uuid,text,text,text,jsonb,jsonb,jsonb) TO app_user;

-- Business events that are not row changes (export, login, role change reason ...).
CREATE OR REPLACE FUNCTION app.audit_event(p_action text, p_entity text, p_entity_id text, p_meta jsonb)
RETURNS void LANGUAGE sql SECURITY INVOKER AS $$
  SELECT app.audit_write(app.current_tenant(), p_action, p_entity, p_entity_id, NULL, NULL, p_meta)
$$;
GRANT EXECUTE ON FUNCTION app.audit_event(text,text,text,jsonb) TO app_user;

-- Generic row trigger. Skips no-op updates (only updated_at changed).
CREATE OR REPLACE FUNCTION app.audit_row() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  b jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
  a jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END;
  tid uuid := coalesce((a->>'tenant_id')::uuid, (b->>'tenant_id')::uuid,
                       CASE WHEN TG_TABLE_NAME = 'tenants' THEN coalesce((a->>'id')::uuid, (b->>'id')::uuid) END);
BEGIN
  IF TG_OP = 'UPDATE' AND (a - 'updated_at') = (b - 'updated_at') THEN
    RETURN NULL;
  END IF;
  PERFORM app.audit_write(tid, lower(TG_OP), TG_TABLE_NAME, coalesce(a->>'id', b->>'id'), b, a, '{}'::jsonb);
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenants','roles','memberships','branches','departments','positions',
    'employees','employee_assignments','membership_scopes'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_audit', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION app.audit_row()', t || '_audit', t);
  END LOOP;
END $$;

-- Append-only, for everyone. Retention purge (PDPL policy) will be a separate audited
-- procedure that drops whole monthly partitions, never edits rows.
CREATE OR REPLACE FUNCTION app.audit_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION app.audit_immutable();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION app.audit_immutable();

-- Recompute the chain. Returns the first broken seq, or NULL when the chain is intact.
CREATE OR REPLACE FUNCTION app.audit_verify(p_tenant uuid) RETURNS bigint
LANGUAGE plpgsql STABLE AS $$
DECLARE r record; prev bytea := NULL; payload text;
BEGIN
  FOR r IN SELECT * FROM audit_log WHERE tenant_id = p_tenant ORDER BY seq LOOP
    payload := concat_ws('|', r.tenant_id, r.seq, r.actor_id, r.action, r.entity, r.entity_id,
                         r.before::text, r.after::text, r.meta::text);
    IF r.prev_hash IS DISTINCT FROM prev
       OR r.hash <> digest(coalesce(prev, ''::bytea) || convert_to(payload, 'UTF8'), 'sha256') THEN
      RETURN r.seq;
    END IF;
    prev := r.hash;
  END LOOP;
  RETURN NULL;
END $$;
GRANT EXECUTE ON FUNCTION app.audit_verify(uuid) TO app_user;
