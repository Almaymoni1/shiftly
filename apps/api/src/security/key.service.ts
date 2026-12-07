// Hands out per-tenant ciphers. The first time a tenant needs one, a fresh 256-bit data key is
// generated, wrapped by the KMS key and stored; afterwards the wrapped key is unwrapped on demand
// and cached in memory for a few minutes (never written to disk or Redis).

import { Inject, Injectable } from '@nestjs/common';
import { hkdfSync } from 'node:crypto';
import { CONFIG, type AppConfig } from '../config.ts';
import type { Tx } from '../db/db.service.ts';
import { DevKeyManager, TenantCipher, newDataKey, type KeyManager } from './field-crypto.ts';

const CACHE_MS = 5 * 60_000;

@Injectable()
export class KeyService {
  private readonly km: KeyManager;
  private readonly cache = new Map<string, { cipher: TenantCipher; until: number }>();
  private readonly platformDek: Buffer;

  constructor(@Inject(CONFIG) config: AppConfig) {
    if (config.KMS_PROVIDER !== 'dev') {
      // Cloud KMS adapters (GCP Cloud KMS / AWS KMS in the Saudi region) plug in here once the
      // provider decision is final. Refusing to start is safer than falling back silently.
      throw new Error(`KMS provider "${config.KMS_PROVIDER}" adapter not installed yet`);
    }
    this.km = new DevKeyManager(config.DEV_KEK_BASE64, config.NODE_ENV);
    // Key for per-user secrets (TOTP). In production: a separate KMS-wrapped key.
    this.platformDek = Buffer.from(hkdfSync('sha256', Buffer.from(config.DEV_KEK_BASE64 ?? '', 'base64'), 'platform', 'user-secrets', 32));
  }

  async forTenant(tx: Tx, tenantId: string): Promise<TenantCipher> {
    const hit = this.cache.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.cipher;

    let row = (await tx.query<{ version: number; kek_id: string; wrapped_dek: Buffer }>(
      'SELECT version, kek_id, wrapped_dek FROM tenant_keys WHERE tenant_id = $1 AND active ORDER BY version DESC LIMIT 1',
      [tenantId])).rows[0];
    if (!row) {
      const dek = newDataKey();
      const wrapped = await this.km.wrap(dek);
      await tx.query(
        `INSERT INTO tenant_keys (tenant_id, version, kek_id, wrapped_dek) VALUES ($1, 1, $2, $3)
         ON CONFLICT (tenant_id, version) DO NOTHING`, [tenantId, this.km.kekId, wrapped]);
      row = (await tx.query<{ version: number; kek_id: string; wrapped_dek: Buffer }>(
        'SELECT version, kek_id, wrapped_dek FROM tenant_keys WHERE tenant_id = $1 AND version = 1', [tenantId])).rows[0]!;
    }
    const dek = await this.km.unwrap(row.wrapped_dek, row.kek_id);
    const cipher = new TenantCipher(tenantId, row.version, dek);
    this.cache.set(tenantId, { cipher, until: Date.now() + CACHE_MS });
    return cipher;
  }

  forUser(userId: string): TenantCipher {
    return new TenantCipher(`user:${userId}`, 1, this.platformDek);
  }
}
