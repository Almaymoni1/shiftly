-- 0002 Core tables: tenants, identity, org structure, employees.
-- Every tenant-owned table carries tenant_id and gets an isolation policy in 0003.

CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 200),
  cr_number     text,                       -- Commercial Registration
  vat_number    text,
  plan          text NOT NULL DEFAULT 'trial' CHECK (plan IN ('trial','basic','pro','enterprise')),
  trial_ends_at timestamptz,
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','pending_deletion')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Global identity: one person, one login, possibly several companies.
CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  email            citext UNIQUE,
  phone            text UNIQUE,              -- E.164, e.g. +9665XXXXXXXX
  password_hash    text,                     -- Argon2id PHC string; never selectable by app_user
  locale           text NOT NULL DEFAULT 'ar' CHECK (locale IN ('ar','en')),
  numerals         text NOT NULL DEFAULT 'latn' CHECK (numerals IN ('arab','latn')),
  calendar         text NOT NULL DEFAULT 'gregory' CHECK (calendar IN ('gregory','islamic-umalqura')),
  theme            text NOT NULL DEFAULT 'system' CHECK (theme IN ('light','dark','system')),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','locked','deleted')),
  failed_logins    int  NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  last_login_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key         text NOT NULL,                 -- owner | hr_manager | branch_manager | supervisor | employee | custom_*
  name_ar     text NOT NULL,
  name_en     text NOT NULL,
  permissions text[] NOT NULL DEFAULT '{}',
  scope       text NOT NULL DEFAULT 'tenant' CHECK (scope IN ('tenant','branch','department','self')),
  is_system   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key),
  UNIQUE (tenant_id, id)
);

CREATE TABLE memberships (
  id          uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id     uuid NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','disabled')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles (tenant_id, id)   -- role must belong to the same tenant
);

CREATE TABLE mfa_factors (
  id           uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type         text NOT NULL CHECK (type IN ('totp','webauthn','sms')),
  secret_enc   bytea,                         -- TOTP secret, envelope-encrypted
  credential   jsonb,                         -- WebAuthn public key + counter
  label        text,
  confirmed_at timestamptz,
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id     uuid REFERENCES tenants(id) ON DELETE CASCADE,
  refresh_hash  bytea NOT NULL UNIQUE,        -- SHA-256 of the refresh token; token itself is never stored
  family_id     uuid NOT NULL,                -- rotation family, revoked as a whole on reuse
  mfa_at        timestamptz,
  device_label  text,
  device_id     text,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoked_reason text
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

-- Per-tenant data encryption key, wrapped by the KMS key-encryption key.
CREATE TABLE tenant_keys (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version     int  NOT NULL,
  kek_id      text NOT NULL,
  wrapped_dek bytea NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version)
);

CREATE TABLE branches (
  id            uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name_ar       text NOT NULL,
  name_en       text,
  code          text,
  timezone      text NOT NULL DEFAULT 'Asia/Riyadh',
  geo_lat       double precision CHECK (geo_lat BETWEEN -90 AND 90),
  geo_lng       double precision CHECK (geo_lng BETWEEN -180 AND 180),
  geo_radius_m  int CHECK (geo_radius_m BETWEEN 20 AND 5000),
  budget_monthly numeric(14,2),
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE departments (
  id         uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name_ar    text NOT NULL,
  name_en    text,
  parent_id  uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES departments (tenant_id, id)
);

CREATE TABLE positions (
  id         uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name_ar    text NOT NULL,
  name_en    text,
  color      text NOT NULL DEFAULT '#2563EB' CHECK (color ~ '^#[0-9A-Fa-f]{6}$'),
  UNIQUE (tenant_id, id)
);

CREATE TABLE employees (
  id                uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  membership_id     uuid,
  employee_no       text NOT NULL,
  full_name_ar      text NOT NULL,
  full_name_en      text,
  email             citext,
  phone             text,
  department_id     uuid,
  manager_id        uuid,
  hire_date         date,
  -- Sensitive fields: AES-256-GCM ciphertext under the tenant DEK. *_hash = HMAC for exact-match search.
  national_id_enc   bytea,
  national_id_hash  bytea,
  iban_enc          bytea,
  salary_enc        bytea,
  ramadan_reduced_hours boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','on_leave','terminated')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, employee_no),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES memberships (tenant_id, id),
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id),
  FOREIGN KEY (tenant_id, manager_id)    REFERENCES employees (tenant_id, id)
);
CREATE UNIQUE INDEX employees_email_uq ON employees (tenant_id, email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX employees_phone_uq ON employees (tenant_id, phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX employees_nid_uq   ON employees (tenant_id, national_id_hash) WHERE national_id_hash IS NOT NULL;

-- One employee, many jobs: each row is (branch x position). Basis of the unified multi-job view.
CREATE TABLE employee_assignments (
  id            uuid PRIMARY KEY DEFAULT app.uuid_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL,
  branch_id     uuid NOT NULL,
  position_id   uuid,
  hourly_rate_enc bytea,
  is_primary    boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, employee_id, branch_id, position_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, branch_id)   REFERENCES branches (tenant_id, id),
  FOREIGN KEY (tenant_id, position_id) REFERENCES positions (tenant_id, id)
);
CREATE INDEX assignments_branch_idx ON employee_assignments (tenant_id, branch_id);

-- Scope grants for branch/department-scoped roles (ABAC attributes).
CREATE TABLE membership_scopes (
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  membership_id uuid NOT NULL,
  branch_id     uuid,
  department_id uuid,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES memberships (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, branch_id)     REFERENCES branches (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE CASCADE,
  CHECK (branch_id IS NOT NULL OR department_id IS NOT NULL)
);

CREATE TRIGGER tenants_touch   BEFORE UPDATE ON tenants   FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER users_touch     BEFORE UPDATE ON users     FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER branches_touch  BEFORE UPDATE ON branches  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER employees_touch BEFORE UPDATE ON employees FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
