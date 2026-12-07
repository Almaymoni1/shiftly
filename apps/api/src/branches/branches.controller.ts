import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { can } from '@shiftly/shared';
import { Ctx, RequirePermission, tenantOf, type RequestContext } from '../common/auth.guard.ts';
import { zodBody } from '../common/zod.pipe.ts';
import { DbService } from '../db/db.service.ts';

const Branch = z.object({
  nameAr: z.string().trim().min(2).max(120),
  nameEn: z.string().trim().max(120).optional(),
  code: z.string().trim().max(30).regex(/^[A-Za-z0-9_-]+$/).optional(),
  timezone: z.string().max(64).default('Asia/Riyadh').refine((tz) => {
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
  }, 'invalid_timezone'),
  geo: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    radiusM: z.number().int().min(20).max(5000),
  }).optional(),
  budgetMonthly: z.number().nonnegative().max(1e12).optional(),
});

const COLS = `id, name_ar, name_en, code, timezone, geo_lat, geo_lng, geo_radius_m, budget_monthly, archived_at, created_at`;

@Controller('branches')
export class BranchesController {
  static readonly schema = Branch;   // exposed for tests
  constructor(private readonly db: DbService) {}

  @Get() @RequirePermission('branch.read')
  list(@Ctx() ctx: RequestContext) {
    const s = tenantOf(ctx);
    return this.db.withTenant({ tenantId: s.tenantId, userId: s.userId }, async (tx) => {
      const rows = (await tx.query(`SELECT ${COLS} FROM branches WHERE archived_at IS NULL ORDER BY name_ar`)).rows;
      // Branch-scoped roles see only their branches.
      return s.scope === 'branch' && !s.permissions.includes('*') ? rows.filter((r) => s.branchIds.includes(r.id)) : rows;
    });
  }

  @Post() @RequirePermission('branch.write')
  create(@Ctx() ctx: RequestContext, @Body(zodBody(Branch)) b: z.infer<typeof Branch>) {
    const s = tenantOf(ctx);
    return this.db.withTenant({ tenantId: s.tenantId, userId: s.userId, ip: ctx.ip, requestId: ctx.requestId }, async (tx) =>
      (await tx.query(
        `INSERT INTO branches (tenant_id, name_ar, name_en, code, timezone, geo_lat, geo_lng, geo_radius_m, budget_monthly)
         VALUES (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLS}`,
        [b.nameAr, b.nameEn ?? null, b.code ?? null, b.timezone, b.geo?.lat ?? null, b.geo?.lng ?? null, b.geo?.radiusM ?? null, b.budgetMonthly ?? null])).rows[0]);
  }

  @Patch(':id') @RequirePermission('branch.write')
  async update(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body(zodBody(Branch.partial())) b: Partial<z.infer<typeof Branch>>) {
    const s = tenantOf(ctx);
    if (!can(s, 'branch.write', { tenantId: s.tenantId, branchIds: [id] })) throw new NotFoundException();
    const row = await this.db.withTenant({ tenantId: s.tenantId, userId: s.userId, ip: ctx.ip, requestId: ctx.requestId }, async (tx) =>
      (await tx.query(
        `UPDATE branches SET name_ar = coalesce($2, name_ar), name_en = coalesce($3, name_en), code = coalesce($4, code),
                timezone = coalesce($5, timezone), geo_lat = coalesce($6, geo_lat), geo_lng = coalesce($7, geo_lng),
                geo_radius_m = coalesce($8, geo_radius_m), budget_monthly = coalesce($9, budget_monthly)
          WHERE id = $1 RETURNING ${COLS}`,
        [id, b.nameAr ?? null, b.nameEn ?? null, b.code ?? null, b.timezone ?? null, b.geo?.lat ?? null, b.geo?.lng ?? null, b.geo?.radiusM ?? null, b.budgetMonthly ?? null])).rows[0]);
    if (!row) throw new NotFoundException();   // includes "belongs to another company" — RLS returns nothing
    return row;
  }

  /** Archive, never hard-delete: shifts and timesheets keep pointing at the branch. */
  @Delete(':id') @HttpCode(204) @RequirePermission('branch.write')
  async archive(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const s = tenantOf(ctx);
    const n = await this.db.withTenant({ tenantId: s.tenantId, userId: s.userId, ip: ctx.ip, requestId: ctx.requestId }, async (tx) =>
      (await tx.query('UPDATE branches SET archived_at = now() WHERE id = $1 AND archived_at IS NULL', [id])).rowCount);
    if (!n) throw new NotFoundException();
  }
}
