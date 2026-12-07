// Hands out per-tenant ciphers. The first time a tenant needs one, a fresh 256-bit data key is
// generated, wrapped by the KMS key and stored; afterwards the wrapped key is unwrapped on demand
// and cached in memory for a few minutes (never written to disk or Redis).

import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { hkdfSync } from 'node:crypto';
import { CONFIG, type AppConfig } from '../config.ts';
import type { Tx } from '../db/db.service.ts';
import { DevKeyManager, TenantCipher, newDataKey, type KeyManager } from './field-crypto.ts';
import { VaultKeyManager, secretFrom } from './vault-kms.ts';

const CACHE_MS = 5 * 60_000;

@Injectable()
export class KeyService implements OnModuleInit {
  private readonly km: KeyManager;
  private readonly cache = new Map<string, { cipher: TenantCipher; until: number }>();
  private platformDek: Buffer | undefined;

  constructor(@Inject(CONFIG) private readonly config: AppConfig) {
    if (config.KMS_PROVIDER === 'dev') {
      this.km = new DevKeyManager(config.DEV_KEK_BASE64, config.NODE_ENV);
      // Key for per-user secrets (TOTP), derived from the dev KEK.
      this.platformDek = Buffer.from(hkdfSync('sha256', Buffer.from(config.DEV_KEK_BASE64 ?? '', 'base64'), 'platform', 'user-secrets', 32));
    } else if (config.KMS_PROVIDER === 'vault') {
      this.km = new VaultKeyManager({
        addr: config.VAULT_ADDR!, transitKey: config.VAULT_TRANSIT_KEY, mount: config.VAULT_TRANSIT_MOUNT,
        roleId: config.VAULT_ROLE_ID, secretId: secretFrom(process.env, 'VAULT_SECRET_ID'),
        token: config.VAULT_TOKEN, caFile: config.VAULT_CA_FILE,
      });
    } else {
      // Cloud KMS adapters (GCP / AWS in the Saudi region) plug in here if hosting moves to a cloud.
      // Refusing to start is safer than falling back silently.
      throw new Error(`KMS provider "${config.KMS_PROVIDER}" adapter not installed`);
    }
  }

  /** Vault: unwrap the platform key once at startup; the process refuses to start if Vault can't. */
  async onModuleInit() {
    if (this.platformDek) return;
    this.platformDek = await this.km.unwrap(Buffer.from(this.config.PLATFORM_DEK_WRAPPED!, 'utf8'), this.km.kekId);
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
    if (!this.platformDek) throw new Error('KeyService not initialised (platform key not unwrapped yet)');
    return new TenantCipher(`user:${userId}`, 1, this.platformDek);
  }
}
