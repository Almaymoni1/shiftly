import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequirePermission, tenantOf, type RequestContext } from '../common/auth.guard.ts';
import { ZodPipe } from '../common/zod.pipe.ts';
import { DbService } from '../db/db.service.ts';

const Q = z.object({
  entity: z.string().max(50).optional(),
  entityId: z.string().max(64).optional(),
  actorId: z.string().uuid().optional(),
  before: z.coerce.number().int().positive().optional(),   // seq cursor
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller('audit')
export class AuditController {
  constructor(private readonly db: DbService) {}

  /** Who did what, when, from where, with the value before and after. Read-only by design. */
  @Get() @RequirePermission('audit.read')
  list(@Ctx() ctx: RequestContext, @Query(new ZodPipe(Q)) q: z.infer<typeof Q>) {
    const s = tenantOf(ctx);
    return this.db.withTenant({ tenantId: s.tenantId, userId: s.userId }, async (tx) => {
      const p: unknown[] = [];
      const w: string[] = ['TRUE'];
      if (q.entity) { p.push(q.entity); w.push(`entity = $${p.length}`); }
      if (q.entityId) { p.push(q.entityId); w.push(`entity_id = $${p.length}`); }
      if (q.actorId) { p.push(q.actorId); w.push(`actor_id = $${p.length}`); }
      if (q.before) { p.push(q.before); w.push(`seq < $${p.length}`); }
      p.push(q.limit);
      return (await tx.query(
        `SELECT seq, at, actor_id, action, entity, entity_id, before, after, meta, ip
           FROM audit_log WHERE ${w.join(' AND ')} ORDER BY seq DESC LIMIT $${p.length}`, p)).rows;
    });
  }

  /** Recomputes the hash chain; null = intact, otherwise the first tampered entry. */
  @Get('verify') @RequirePermission('audit.read')
  verify(@Ctx() ctx: RequestContext) {
    const s = tenantOf(ctx);
    return this.db.withTenant({ tenantId: s.tenantId, userId: s.userId }, async (tx) => ({
      firstBrokenSeq: (await tx.query<{ v: string | null }>('SELECT app.audit_verify(app.current_tenant()) AS v')).rows[0]!.v,
    }));
  }
}
