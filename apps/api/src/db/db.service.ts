// All database access goes through withTenant()/withUser(). Each call is one transaction that
// first sets the request context with set_config(..., is_local => true), so the values vanish at
// COMMIT/ROLLBACK and can never leak to the next request that reuses the pooled connection.
// RLS policies read that context; the API connects as app_user, which cannot bypass RLS.

import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import { CONFIG, type AppConfig } from '../config.ts';

export interface DbContext {
  userId: string | null;
  tenantId: string | null;
  ip?: string | undefined;
  requestId?: string | undefined;
}

export type Tx = pg.PoolClient;

// node-postgres turns a `date` column into a JS Date at local midnight, so on a server running
// in Asia/Riyadh "2025-01-15" serialises as "2025-01-14T21:00:00Z" — one day early in every API
// response. Calendar dates have no time zone: keep them as the 'YYYY-MM-DD' text Postgres sends.
pg.types.setTypeParser(1082, (v: string) => v);

@Injectable()
export class DbService implements OnModuleDestroy {
  private readonly pool: pg.Pool;

  constructor(@Inject(CONFIG) config: AppConfig) {
    this.pool = new pg.Pool({
      connectionString: config.DATABASE_URL_APP,
      max: 20,
      idleTimeoutMillis: 30_000,
      // HTTP requests must be quick; the worker raises this for imports (DB_STATEMENT_TIMEOUT_MS).
      statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 10_000),
      application_name: 'shiftly-api',
    });
  }

  async onModuleDestroy() { await this.pool.end(); }

  async withContext<T>(ctx: DbContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true),
                set_config('app.ip', $3, true), set_config('app.request_id', $4, true)`,
        [ctx.tenantId ?? '', ctx.userId ?? '', ctx.ip ?? '', ctx.requestId ?? ''],
      );
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** Tenant-scoped work. tenantId must come from the verified session, never from the request. */
  withTenant<T>(ctx: DbContext & { tenantId: string; userId: string }, fn: (tx: Tx) => Promise<T>) {
    return this.withContext(ctx, fn);
  }

  /** Signed-in but no company chosen yet (company switcher, creating a company, MFA setup). */
  withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>, extra: Omit<DbContext, 'userId' | 'tenantId'> = {}) {
    return this.withContext({ ...extra, userId, tenantId: null }, fn);
  }

  /** Before sign-in: only the SECURITY DEFINER auth functions are usable with this context. */
  anonymous<T>(fn: (tx: Tx) => Promise<T>, extra: Omit<DbContext, 'userId' | 'tenantId'> = {}) {
    return this.withContext({ ...extra, userId: null, tenantId: null }, fn);
  }
}
