-- 0007 Security hardening found by the attack tests (tools/offline-harness/security-attacks.test.ts).

-- 1. Lockout overflow: power(2, n-5) minutes overflowed `interval` after ~50 failures, turning every
--    later login for that account into a server error. Exponent is now capped (2^6 min > 1 hour cap).
CREATE OR REPLACE FUNCTION app.auth_record_login(p_user uuid, p_success boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE n int;
BEGIN
  IF p_success THEN
    UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = p_user;
  ELSE
    UPDATE users SET failed_logins = least(failed_logins + 1, 1000) WHERE id = p_user RETURNING failed_logins INTO n;
    IF n >= 5 THEN
      UPDATE users
         SET locked_until = now() + least(interval '1 hour', interval '1 minute' * power(2, least(n - 5, 6)))
       WHERE id = p_user;
    END IF;
  END IF;
END $$;

-- 2. MFA step: the API must know whether the account is locked before checking a code.
CREATE OR REPLACE FUNCTION app.auth_lock_state(p_user uuid)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT locked_until FROM users WHERE id = p_user AND locked_until > now()
$$;
REVOKE ALL ON FUNCTION app.auth_lock_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.auth_lock_state(uuid) TO app_user;

-- 3. Idle timeout needs to know when the session was issued and whether it is a mobile device.
DROP FUNCTION app.auth_find_session(bytea);
CREATE FUNCTION app.auth_find_session(p_refresh_hash bytea)
RETURNS TABLE (id uuid, user_id uuid, tenant_id uuid, family_id uuid, mfa_at timestamptz,
               expires_at timestamptz, revoked_at timestamptz, created_at timestamptz, device_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT s.id, s.user_id, s.tenant_id, s.family_id, s.mfa_at, s.expires_at, s.revoked_at, s.created_at, s.device_id
  FROM sessions s WHERE s.refresh_hash = p_refresh_hash
$$;
REVOKE ALL ON FUNCTION app.auth_find_session(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.auth_find_session(bytea) TO app_user;

-- 4. Audit forgery: with no tenant context, app_user could write into ANY company's chain.
--    Now: the tenant must match the request context, except for rows written by triggers
--    (e.g. the tenant row created inside create_tenant_with_owner, before a context exists).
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
  IF app.current_tenant() IS DISTINCT FROM p_tenant AND NOT (app.current_tenant() IS NULL AND pg_trigger_depth() > 0) THEN
    RAISE EXCEPTION 'audit tenant mismatch' USING ERRCODE = '42501';
  END IF;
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
