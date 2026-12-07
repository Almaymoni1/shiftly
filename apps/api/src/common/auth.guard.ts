// One guard for every protected route:
//   1. verify the access token (signature, issuer, expiry)
//   2. load the membership, role and scopes for the token's tenant — from the database, so a
//      removed employee or a changed role takes effect on the very next request
//   3. require MFA for any role above "employee" (prompt section 5)
//   4. check the route's @RequirePermission()
// The resulting Subject is the only source of tenant and permissions for the handler.

import {
  CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata, UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { hasPermission, type Permission, type Scope, type Subject } from '@shiftly/shared';
import { CONFIG, type AppConfig } from '../config.ts';
import { DbService } from '../db/db.service.ts';
import { TokenSigner, TokenError } from '../security/tokens.ts';

export const PERMISSION_KEY = 'shiftly:permission';
export const PUBLIC_KEY = 'shiftly:public';
export const NO_TENANT_KEY = 'shiftly:no-tenant';

export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION_KEY, p);
/** Login, refresh, signup. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Signed in, but the route works before a company is chosen. */
export const NoTenant = () => SetMetadata(NO_TENANT_KEY, true);

export interface RequestContext {
  subject: Subject | null;     // null on NoTenant routes
  userId: string;
  sessionId: string;
  mfa: boolean;
  ip: string;
  requestId: string;
  roleKey: string | null;
}

export const Ctx = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestContext => {
  const req = ctx.switchToHttp().getRequest();
  return req.shiftly as RequestContext;
});

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
    private readonly signer: TokenSigner,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const req = context.switchToHttp().getRequest();
    const requestId = String(req.headers['x-request-id'] ?? randomUUID()).slice(0, 64);
    const ip = String(req.ip ?? '');
    req.requestId = requestId;
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const header = String(req.headers.authorization ?? '');
    if (!header.startsWith('Bearer ')) throw new UnauthorizedException({ code: 'no_token' });
    let claims;
    try { claims = this.signer.verify(header.slice(7)); }
    catch (e) { throw new UnauthorizedException({ code: e instanceof TokenError ? e.reason : 'invalid_token' }); }

    const base: RequestContext = {
      subject: null, userId: claims.sub, sessionId: claims.sid, mfa: claims.mfa, ip, requestId, roleKey: null,
    };

    // Company-independent routes (MFA setup, company switcher, profile) skip the membership load.
    // This is also how a manager without MFA reaches enrollment instead of looping on mfa_required.
    if (this.reflector.getAllAndOverride<boolean>(NO_TENANT_KEY, targets)) {
      // Still refuse revoked sessions here, so logout takes effect immediately on every route.
      const live = await this.db.withUser(claims.sub, async (tx) =>
        (await tx.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM sessions WHERE id = $1', [claims.sid])).rows[0]);
      if (!live || live.revoked_at) throw new UnauthorizedException({ code: 'session_revoked' });
      req.shiftly = base;
      return true;
    }
    if (!claims.tid) throw new ForbiddenException({ code: 'choose_company' });

    const loaded = await this.db.withTenant({ tenantId: claims.tid, userId: claims.sub, ip, requestId }, async (tx) => {
      const m = await tx.query<{ role_key: string; permissions: string[]; scope: Scope; employee_id: string | null; membership_id: string }>(
        `SELECT r.key AS role_key, r.permissions, r.scope, e.id AS employee_id, m.id AS membership_id
           FROM memberships m
           JOIN roles r ON r.id = m.role_id
           LEFT JOIN employees e ON e.membership_id = m.id AND e.status <> 'terminated'
          WHERE m.user_id = $1 AND m.status = 'active'`, [claims.sub]);
      const row = m.rows[0];
      if (!row) return null;
      const s = await tx.query<{ branch_id: string | null; department_id: string | null }>(
        'SELECT branch_id, department_id FROM membership_scopes WHERE membership_id = $1', [row.membership_id]);
      const sess = await tx.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM sessions WHERE id = $1', [claims.sid]);
      return { row, scopes: s.rows, sessionOk: sess.rows[0] != null && sess.rows[0].revoked_at == null };
    });
    if (!loaded) throw new ForbiddenException({ code: 'not_a_member' });
    if (!loaded.sessionOk) throw new UnauthorizedException({ code: 'session_revoked' });

    const { row, scopes } = loaded;
    const subject: Subject = {
      tenantId: claims.tid,
      userId: claims.sub,
      employeeId: row.employee_id ?? undefined,
      permissions: row.permissions as Subject['permissions'],
      scope: row.scope,
      branchIds: scopes.map((x) => x.branch_id).filter((x): x is string => !!x),
      departmentIds: scopes.map((x) => x.department_id).filter((x): x is string => !!x),
    };

    if (this.config.MFA_REQUIRED_FOR_MANAGERS && row.role_key !== 'employee' && !claims.mfa) {
      throw new ForbiddenException({ code: 'mfa_required' });
    }

    const needed = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, targets);
    if (needed && !hasPermission(subject, needed)) throw new ForbiddenException({ code: 'forbidden', permission: needed });

    req.shiftly = { ...base, subject, roleKey: row.role_key } satisfies RequestContext;
    return true;
  }
}

/** Narrow helper for handlers that require a tenant. */
export function tenantOf(ctx: RequestContext): Subject {
  if (!ctx.subject) throw new ForbiddenException({ code: 'choose_company' });
  return ctx.subject;
}
