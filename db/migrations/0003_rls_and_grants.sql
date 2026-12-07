-- 0003 Row-Level Security and grants.
-- Rule: every table with a tenant_id column has RLS ENABLED and FORCED, with a policy
-- bound to app.current_tenant(). db/tests/01_isolation.sql fails the build if any table is missed.

-- ---------------------------------------------------------------------------
-- Tenant-scoped tables: one generic policy each.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'roles','memberships','tenant_keys','branches','departments','positions',
    'employees','employee_assignments','membership_scopes'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO app_user
         USING (tenant_id = app.current_tenant())
         WITH CHECK (tenant_id = app.current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  roles, memberships, branches, departments, positions,
  employees, employee_assignments, membership_scopes
TO app_user;
-- Wrapped keys: the API may read its own tenant's wrapped DEK and add new versions, never delete.
GRANT SELECT, INSERT, UPDATE ON tenant_keys TO app_user;

-- ---------------------------------------------------------------------------
-- tenants: a request sees and edits only its own tenant row. Creation goes through
-- app.create_tenant_with_owner(); deletion is an owner workflow, not a direct DELETE.
-- ---------------------------------------------------------------------------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants FOR ALL TO app_user
  USING (id = app.current_tenant()) WITH CHECK (id = app.current_tenant());
GRANT SELECT ON tenants TO app_user;
GRANT UPDATE (name, cr_number, vat_number, settings) ON tenants TO app_user;

-- ---------------------------------------------------------------------------
-- users: global identities. A request sees itself and the members of its current tenant.
-- password_hash is never granted to app_user: login uses app.auth_find_user().
-- ---------------------------------------------------------------------------
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_visible ON users FOR SELECT TO app_user USING (
  id = app.current_user_id()
  OR EXISTS (SELECT 1 FROM memberships m
             WHERE m.user_id = users.id AND m.tenant_id = app.current_tenant())
);
CREATE POLICY users_self_update ON users FOR UPDATE TO app_user
  USING (id = app.current_user_id()) WITH CHECK (id = app.current_user_id());
GRANT SELECT (id, email, phone, locale, numerals, calendar, theme, status, last_login_at, created_at)
  ON users TO app_user;
GRANT UPDATE (locale, numerals, calendar, theme) ON users TO app_user;

-- ---------------------------------------------------------------------------
-- Per-user tables: sessions and MFA factors belong to the signed-in user only.
-- ---------------------------------------------------------------------------
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY sessions_owner ON sessions FOR ALL TO app_user
  USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id());
GRANT SELECT (id, user_id, tenant_id, family_id, mfa_at, device_label, device_id, ip, user_agent,
              created_at, last_seen_at, expires_at, revoked_at, revoked_reason) ON sessions TO app_user;
GRANT UPDATE (revoked_at, revoked_reason) ON sessions TO app_user;

ALTER TABLE mfa_factors ENABLE ROW LEVEL SECURITY;
ALTER TABLE mfa_factors FORCE ROW LEVEL SECURITY;
CREATE POLICY mfa_owner ON mfa_factors FOR ALL TO app_user
  USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_factors TO app_user;

-- ---------------------------------------------------------------------------
-- Narrow SECURITY DEFINER entry points for the steps that happen before a user/tenant
-- context exists. Each one does one thing, takes no SQL, and pins search_path.
-- ---------------------------------------------------------------------------

-- Login: returns the hash for verification in the API. Never exposes other columns.
CREATE OR REPLACE FUNCTION app.auth_find_user(p_login text)
RETURNS TABLE (id uuid, password_hash text, status text, locked_until timestamptz, failed_logins int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT u.id, u.password_hash, u.status, u.locked_until, u.failed_logins
  FROM users u
  WHERE u.status <> 'deleted' AND (u.email = p_login::citext OR u.phone = p_login)
  LIMIT 1
$$;

-- Progressive lockout: 5 failures => 1 min, then doubling, capped at 1 hour.
CREATE OR REPLACE FUNCTION app.auth_record_login(p_user uuid, p_success boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE n int;
BEGIN
  IF p_success THEN
    UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = p_user;
  ELSE
    UPDATE users SET failed_logins = failed_logins + 1 WHERE id = p_user RETURNING failed_logins INTO n;
    IF n >= 5 THEN
      UPDATE users
         SET locked_until = now() + least(interval '1 hour', interval '1 minute' * power(2, n - 5))
       WHERE id = p_user;
    END IF;
  END IF;
END $$;

-- Refresh-token lookup happens before we know the user.
CREATE OR REPLACE FUNCTION app.auth_find_session(p_refresh_hash bytea)
RETURNS TABLE (id uuid, user_id uuid, tenant_id uuid, family_id uuid, mfa_at timestamptz,
               expires_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT s.id, s.user_id, s.tenant_id, s.family_id, s.mfa_at, s.expires_at, s.revoked_at
  FROM sessions s WHERE s.refresh_hash = p_refresh_hash
$$;

-- Reuse of a rotated refresh token = theft signal: revoke the whole family.
CREATE OR REPLACE FUNCTION app.auth_revoke_family(p_family uuid, p_reason text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, app AS $$
  UPDATE sessions SET revoked_at = now(), revoked_reason = p_reason
  WHERE family_id = p_family AND revoked_at IS NULL
$$;

CREATE OR REPLACE FUNCTION app.auth_create_session(
  p_user uuid, p_tenant uuid, p_refresh_hash bytea, p_family uuid, p_mfa_at timestamptz,
  p_device_label text, p_device_id text, p_ip inet, p_ua text, p_ttl interval)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE sid uuid;
BEGIN
  IF p_tenant IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM memberships WHERE user_id = p_user AND tenant_id = p_tenant AND status = 'active') THEN
    RAISE EXCEPTION 'not a member of tenant' USING ERRCODE = '42501';
  END IF;
  INSERT INTO sessions (user_id, tenant_id, refresh_hash, family_id, mfa_at, device_label,
                        device_id, ip, user_agent, expires_at)
  VALUES (p_user, p_tenant, p_refresh_hash, p_family, p_mfa_at, p_device_label,
          p_device_id, p_ip, p_ua, now() + p_ttl)
  RETURNING id INTO sid;
  RETURN sid;
END $$;

-- Signup / registration: creates the user if needed. The hash is computed in the API (Argon2id).
CREATE OR REPLACE FUNCTION app.auth_register_user(p_email text, p_phone text, p_hash text, p_locale text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE uid uuid;
BEGIN
  INSERT INTO users (email, phone, password_hash, locale)
  VALUES (NULLIF(p_email, '')::citext, NULLIF(p_phone, ''), p_hash, coalesce(p_locale, 'ar'))
  RETURNING id INTO uid;
  RETURN uid;
END $$;

-- The tenant switcher: every company the signed-in user belongs to.
CREATE OR REPLACE FUNCTION app.my_memberships()
RETURNS TABLE (tenant_id uuid, tenant_name text, role_key text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT m.tenant_id, t.name, r.key, m.status
  FROM memberships m JOIN tenants t ON t.id = m.tenant_id JOIN roles r ON r.id = m.role_id
  WHERE m.user_id = app.current_user_id() AND t.status = 'active'
$$;

-- System roles. Permission keys mirror packages/shared/src/permissions.ts (kept in sync by a test).
CREATE OR REPLACE FUNCTION app.seed_system_roles(p_tenant uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, app AS $$
  INSERT INTO roles (tenant_id, key, name_ar, name_en, scope, is_system, permissions) VALUES
  (p_tenant, 'owner', 'المالك', 'Owner', 'tenant', true, ARRAY['*']),
  (p_tenant, 'hr_manager', 'مدير الموارد البشرية', 'HR manager', 'tenant', true, ARRAY[
     'tenant.read','branch.read','branch.write','employee.read','employee.write','employee.sensitive.read',
     'employee.sensitive.write','employee.import','employee.export','role.read','audit.read']),
  (p_tenant, 'branch_manager', 'مدير فرع', 'Branch manager', 'branch', true, ARRAY[
     'tenant.read','branch.read','employee.read','employee.write','employee.export','cost.individual.read']),
  (p_tenant, 'supervisor', 'مشرف', 'Supervisor', 'department', true, ARRAY[
     'tenant.read','branch.read','employee.read']),
  (p_tenant, 'employee', 'موظف', 'Employee', 'self', true, ARRAY['tenant.read','employee.read'])
  ON CONFLICT (tenant_id, key) DO NOTHING
$$;

CREATE OR REPLACE FUNCTION app.create_tenant_with_owner(p_name text, p_owner uuid, p_cr text, p_vat text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
DECLARE tid uuid; owner_role uuid;
BEGIN
  -- Only the signed-in user can make themselves owner of a new company.
  IF p_owner IS DISTINCT FROM app.current_user_id() THEN
    RAISE EXCEPTION 'owner must be the current user' USING ERRCODE = '42501';
  END IF;
  INSERT INTO tenants (name, cr_number, vat_number, plan, trial_ends_at)
  VALUES (p_name, p_cr, p_vat, 'trial', now() + interval '30 days') RETURNING id INTO tid;
  PERFORM app.seed_system_roles(tid);
  SELECT id INTO owner_role FROM roles WHERE tenant_id = tid AND key = 'owner';
  INSERT INTO memberships (tenant_id, user_id, role_id, status) VALUES (tid, p_owner, owner_role, 'active');
  RETURN tid;
END $$;

-- Definer functions are owned by the migrator; only app_user may call them.
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'app.auth_find_user(text)','app.auth_record_login(uuid,boolean)','app.auth_find_session(bytea)',
    'app.auth_revoke_family(uuid,text)',
    'app.auth_create_session(uuid,uuid,bytea,uuid,timestamptz,text,text,inet,text,interval)',
    'app.auth_register_user(text,text,text,text)','app.my_memberships()',
    'app.create_tenant_with_owner(text,uuid,text,text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO app_user', f);
  END LOOP;
  REVOKE ALL ON FUNCTION app.seed_system_roles(uuid) FROM PUBLIC;  -- internal only
END $$;
