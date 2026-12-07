import { Body, Controller, Get, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, NoTenant, RequirePermission, tenantOf, type RequestContext } from '../common/auth.guard.ts';
import { zodBody } from '../common/zod.pipe.ts';
import { DbService } from '../db/db.service.ts';

export const CreateCompany = z.object({
  name: z.string().trim().min(2).max(200),
  crNumber: z.string().regex(/^\d{10}$/).optional(),     // Saudi Commercial Registration
  vatNumber: z.string().regex(/^3\d{13}3$/).optional(),  // 15-digit VAT, starts and ends with 3
});
export const UpdateCompany = CreateCompany.partial().extend({
  settings: z.object({
    weekStart: z.enum(['sat', 'sun', 'mon']).optional(),
    defaultTimezone: z.string().max(64).optional(),
    calendar: z.enum(['gregory', 'islamic-umalqura']).optional(),
  }).optional(),
});

@Controller()
export class TenantsController {
  constructor(private readonly db: DbService) {}

  /** Companies I belong to — powers the switcher and the unified multi-job view. */
  @NoTenant() @Get('me/companies')
  companies(@Ctx() ctx: RequestContext) {
    return this.db.withUser(ctx.userId, async (tx) => (await tx.query('SELECT * FROM app.my_memberships()')).rows);
  }

  /** Step 1 of the onboarding wizard. The caller becomes owner; then they switch into it. */
  @NoTenant() @Post('companies')
  async create(@Ctx() ctx: RequestContext, @Body(zodBody(CreateCompany)) b: z.infer<typeof CreateCompany>) {
    const id = await this.db.withUser(ctx.userId, async (tx) => (await tx.query<{ id: string }>(
      'SELECT app.create_tenant_with_owner($1, $2, $3, $4) AS id', [b.name, ctx.userId, b.crNumber ?? null, b.vatNumber ?? null])).rows[0]!.id,
      { ip: ctx.ip, requestId: ctx.requestId });
    return { id, next: 'POST /auth/switch-tenant' };
  }

  @Get('company') @RequirePermission('tenant.read')
  get(@Ctx() ctx: RequestContext) {
    const s = tenantOf(ctx);
    return this.db.withTenant({ tenantId: s.tenantId, userId: s.userId }, async (tx) =>
      (await tx.query('SELECT id, name, cr_number, vat_number, plan, trial_ends_at, settings FROM tenants')).rows[0]);
  }

  @Patch('company') @RequirePermission('tenant.write')
  update(@Ctx() ctx: RequestContext, @Body(zodBody(UpdateCompany)) b: z.infer<typeof UpdateCompany>) {
    const s = tenantOf(ctx);
    return this.db.withTenant({ tenantId: s.tenantId, userId: s.userId, ip: ctx.ip, requestId: ctx.requestId }, async (tx) =>
      (await tx.query(
        `UPDATE tenants SET name = coalesce($1, name), cr_number = coalesce($2, cr_number), vat_number = coalesce($3, vat_number),
                settings = settings || coalesce($4::jsonb, '{}'::jsonb)
         RETURNING id, name, cr_number, vat_number, settings`,
        [b.name ?? null, b.crNumber ?? null, b.vatNumber ?? null, b.settings ? JSON.stringify(b.settings) : null])).rows[0]);
  }
}
