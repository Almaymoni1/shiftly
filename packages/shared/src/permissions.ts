// Permission catalog and the RBAC + ABAC check used by the API, the web app and the mobile app.
// RBAC decides WHAT a role may do; ABAC (scope) decides ON WHICH records.
// The same function guards screens, exports, reports and API routes, so no channel can
// reveal more than another.
// System role permissions are mirrored in db/migrations/0003 (app.seed_system_roles);
// test/permissions.test.ts fails if the two drift apart.

export const PERMISSIONS = [
  'tenant.read', 'tenant.write', 'billing.manage',
  'role.read', 'role.write',
  'branch.read', 'branch.write',
  'employee.read', 'employee.write',
  'employee.sensitive.read', 'employee.sensitive.write',   // national ID, IBAN, salary
  'employee.import', 'employee.export',
  'cost.individual.read',
  'audit.read',
  'sso.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type Scope = 'tenant' | 'branch' | 'department' | 'self';
export type SystemRoleKey = 'owner' | 'hr_manager' | 'branch_manager' | 'supervisor' | 'employee';

export const SYSTEM_ROLES: Record<SystemRoleKey, { scope: Scope; permissions: readonly (Permission | '*')[] }> = {
  owner: { scope: 'tenant', permissions: ['*'] },
  hr_manager: {
    scope: 'tenant',
    permissions: [
      'tenant.read', 'branch.read', 'branch.write', 'employee.read', 'employee.write',
      'employee.sensitive.read', 'employee.sensitive.write', 'employee.import', 'employee.export',
      'role.read', 'audit.read',
    ],
  },
  branch_manager: {
    scope: 'branch',
    permissions: ['tenant.read', 'branch.read', 'employee.read', 'employee.write', 'employee.export', 'cost.individual.read'],
  },
  supervisor: { scope: 'department', permissions: ['tenant.read', 'branch.read', 'employee.read'] },
  employee: { scope: 'self', permissions: ['tenant.read', 'employee.read'] },
};

/** Who is acting, as loaded from the session + membership (never from the request body). */
export interface Subject {
  tenantId: string;
  userId: string;
  employeeId?: string | undefined;
  permissions: readonly (Permission | '*')[];
  scope: Scope;
  branchIds: readonly string[];      // from membership_scopes
  departmentIds: readonly string[];
}

/** What is being touched. Omit for list/create checks that are filtered by scopeFilter(). */
export interface Resource {
  tenantId: string;
  branchIds?: readonly string[];     // an employee may work in several branches
  departmentId?: string | null;
  employeeId?: string | null;        // the employee the record belongs to
}

export function hasPermission(s: Subject, p: Permission): boolean {
  return s.permissions.includes('*') || s.permissions.includes(p);
}

export function can(s: Subject, p: Permission, r?: Resource): boolean {
  if (!hasPermission(s, p)) return false;
  if (!r) return true;
  if (r.tenantId !== s.tenantId) return false;           // defence in depth on top of RLS
  if (s.permissions.includes('*')) return true;
  switch (s.scope) {
    case 'tenant':
      return true;
    case 'branch':
      return (r.branchIds ?? []).some((b) => s.branchIds.includes(b))
        || (r.employeeId != null && r.employeeId === s.employeeId);
    case 'department':
      return (r.departmentId != null && s.departmentIds.includes(r.departmentId))
        || (r.employeeId != null && r.employeeId === s.employeeId);
    case 'self':
      return r.employeeId != null && r.employeeId === s.employeeId;
  }
}

/** Filter for list queries and exports, so a list never contains a row can() would refuse. */
export type ScopeFilter =
  | { kind: 'all' }
  | { kind: 'branches'; branchIds: readonly string[]; orEmployeeId?: string | undefined }
  | { kind: 'departments'; departmentIds: readonly string[]; orEmployeeId?: string | undefined }
  | { kind: 'self'; employeeId: string | undefined }
  | { kind: 'none' };

export function scopeFilter(s: Subject, p: Permission): ScopeFilter {
  if (!hasPermission(s, p)) return { kind: 'none' };
  if (s.permissions.includes('*') || s.scope === 'tenant') return { kind: 'all' };
  if (s.scope === 'branch') return { kind: 'branches', branchIds: s.branchIds, orEmployeeId: s.employeeId };
  if (s.scope === 'department') return { kind: 'departments', departmentIds: s.departmentIds, orEmployeeId: s.employeeId };
  return { kind: 'self', employeeId: s.employeeId };
}

/** Role editing: nobody may grant a permission they do not hold themselves. */
export function canGrant(granter: Subject, requested: readonly (Permission | '*')[]): boolean {
  if (!hasPermission(granter, 'role.write')) return false;
  if (granter.permissions.includes('*')) return true;
  return requested.every((p) => p !== '*' && granter.permissions.includes(p));
}
