// Environment is validated once at startup; a missing or weak setting stops the process
// instead of running half-configured. In staging/production every value comes from Secret Manager.
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL_APP: z.string().url(),
  REDIS_URL: z.string().url(),
  WEB_ORIGIN: z.string().url(),
  JWT_ISSUER: z.string().min(3),
  JWT_PRIVATE_KEY_PEM: z.string().optional(),          // Ed25519; required outside development
  JWT_KID: z.string().default('k1'),
  KMS_PROVIDER: z.enum(['dev', 'vault', 'gcp', 'aws']).default('dev'),
  KMS_KEY_ID: z.string().optional(),
  DEV_KEK_BASE64: z.string().optional(),
  // On-premises key management (HashiCorp Vault, Transit engine). Secrets may come as *_FILE.
  VAULT_ADDR: z.string().url().optional(),
  VAULT_TRANSIT_MOUNT: z.string().default('transit'),
  VAULT_TRANSIT_KEY: z.string().default('shiftly'),
  VAULT_ROLE_ID: z.string().optional(),
  VAULT_SECRET_ID: z.string().optional(),
  VAULT_SECRET_ID_FILE: z.string().optional(),
  VAULT_TOKEN: z.string().optional(),                 // dev/CI only — refused in production
  VAULT_CA_FILE: z.string().optional(),
  PLATFORM_DEK_WRAPPED: z.string().optional(),        // "vault:v1:…" — key for per-user secrets (TOTP)
  STORAGE_DIR: z.string().optional(),                 // on-premises: files on an encrypted local volume
  STORAGE_BUCKET: z.string().default('shiftly-dev'),
  STORAGE_ENDPOINT: z.string().url().optional(),       // S3-compatible endpoint in the Saudi region
  STORAGE_REGION: z.string().default('me-central2'),
  // z.coerce.boolean() turns the string "false" into true; parse the two literal values instead.
  MFA_REQUIRED_FOR_MANAGERS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // Number of reverse proxies in front of the API (load balancer = 1). 0 = ignore X-Forwarded-For,
  // so clients can't spoof their IP to dodge rate limits or falsify the audit log.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
}).superRefine((c, ctx) => {
  const prodLike = c.NODE_ENV === 'production' || c.NODE_ENV === 'staging';
  if (prodLike && !c.JWT_PRIVATE_KEY_PEM) ctx.addIssue({ code: 'custom', path: ['JWT_PRIVATE_KEY_PEM'], message: 'required outside development' });
  if (prodLike && c.KMS_PROVIDER === 'dev') ctx.addIssue({ code: 'custom', path: ['KMS_PROVIDER'], message: 'dev KMS is not allowed outside development' });
  if (c.KMS_PROVIDER === 'vault') {
    if (!c.VAULT_ADDR) ctx.addIssue({ code: 'custom', path: ['VAULT_ADDR'], message: 'required with KMS_PROVIDER=vault' });
    if (!c.PLATFORM_DEK_WRAPPED?.startsWith('vault:')) ctx.addIssue({ code: 'custom', path: ['PLATFORM_DEK_WRAPPED'], message: 'run deploy/onprem/scripts/init-vault.sh' });
    if (prodLike && c.VAULT_TOKEN) ctx.addIssue({ code: 'custom', path: ['VAULT_TOKEN'], message: 'use AppRole (VAULT_ROLE_ID + VAULT_SECRET_ID) outside development' });
    if (!c.VAULT_TOKEN && !(c.VAULT_ROLE_ID && (c.VAULT_SECRET_ID || c.VAULT_SECRET_ID_FILE))) ctx.addIssue({ code: 'custom', path: ['VAULT_ROLE_ID'], message: 'AppRole credentials required' });
  }
  if (prodLike && !c.STORAGE_ENDPOINT && !c.STORAGE_DIR) ctx.addIssue({ code: 'custom', path: ['STORAGE_DIR'], message: 'set STORAGE_DIR (local volume) or STORAGE_ENDPOINT (S3)' });
  if (c.STORAGE_DIR && !c.STORAGE_DIR.startsWith('/')) ctx.addIssue({ code: 'custom', path: ['STORAGE_DIR'], message: 'must be an absolute path' });
  if (c.KMS_PROVIDER === 'dev' && !c.DEV_KEK_BASE64) ctx.addIssue({ code: 'custom', path: ['DEV_KEK_BASE64'], message: 'generate with: openssl rand -base64 32' });
});

export type AppConfig = z.infer<typeof schema>;

/** Secrets that may be given as files (Docker secrets / on-prem secrets dir): NAME_FILE=/path. */
const FILE_SECRETS = ['DATABASE_URL_APP', 'REDIS_URL', 'JWT_PRIVATE_KEY_PEM', 'VAULT_SECRET_ID', 'PLATFORM_DEK_WRAPPED'] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const k of FILE_SECRETS) {
    const f = env[`${k}_FILE`];
    if (!merged[k] && f) merged[k] = readFileSync(f, 'utf8').trim();
  }
  const r = schema.safeParse(merged);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${lines}`);
  }
  return r.data;
}

export const CONFIG = Symbol('CONFIG');
