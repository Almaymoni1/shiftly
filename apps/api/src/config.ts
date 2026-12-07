// Environment is validated once at startup; a missing or weak setting stops the process
// instead of running half-configured. In staging/production every value comes from Secret Manager.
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
  KMS_PROVIDER: z.enum(['dev', 'gcp', 'aws']).default('dev'),
  KMS_KEY_ID: z.string().optional(),
  DEV_KEK_BASE64: z.string().optional(),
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
  if (c.KMS_PROVIDER === 'dev' && !c.DEV_KEK_BASE64) ctx.addIssue({ code: 'custom', path: ['DEV_KEK_BASE64'], message: 'generate with: openssl rand -base64 32' });
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const r = schema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${lines}`);
  }
  return r.data;
}

export const CONFIG = Symbol('CONFIG');
