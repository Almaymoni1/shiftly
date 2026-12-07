// Shared settings for the integration suites. They run the REAL api services against a REAL
// PostgreSQL (migrated + fake seed by db/tests/run.sh) and a REAL Redis. Everything comes from
// environment variables so the same files run on a laptop (docker compose) and in GitHub Actions.
// Only fake data is ever used (see db/seed/dev_seed.sql) — never point these at a real database.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = process.env.PGHOST ?? 'localhost';
const port = process.env.PGPORT ?? '5432';
export const DB = process.env.TEST_DB ?? 'shiftly_test';
const ownerUser = process.env.PGUSER ?? 'owner';
const appPassword = process.env.APP_USER_PASSWORD ?? 'app_dev_only';

if (!/test/.test(DB)) throw new Error(`refusing to run integration tests against "${DB}" (name must contain "test")`);

const psql = (user: string, password: string | undefined, args: string[], q: string) =>
  execFileSync('psql', ['-h', host, '-p', port, '-U', user, '-d', DB, '-tAX', ...args, '-c', q], {
    encoding: 'utf8', env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
  }).trim();

/** Superuser/owner SQL for test setup and assertions. */
export const sql = (q: string) => psql(ownerUser, process.env.PGPASSWORD, [], q);
/** SQL as app_user — the role the API runs with (RLS applies). */
export const asApp = (q: string) => psql('app_user', appPassword, ['-v', 'ON_ERROR_STOP=1'], q);

const hostParam = host.startsWith('/') ? `host=${encodeURIComponent(host)}&port=${port}` : '';
export const DATABASE_URL_APP = host.startsWith('/')
  ? `postgresql://app_user:${encodeURIComponent(appPassword)}@localhost/${DB}?${hostParam}`
  : `postgresql://app_user:${encodeURIComponent(appPassword)}@${host}:${port}/${DB}`;
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

/** Each suite works in its own scratch directory (local file storage lives under cwd). */
export function scratch(name: string) {
  const dir = join(tmpdir(), `shiftly-it-${name}`);
  mkdirSync(dir, { recursive: true });
  process.chdir(dir);
  return dir;
}
export const FIXTURES = fileURLToPath(new URL('../fixtures/', import.meta.url));

/** Records queued import jobs so the test can run the real processor on them, in order.
 *  Enforces BullMQ's own rule on custom job ids, and can be told to fail like a Redis outage. */
export class RecordingQueue<T> {
  jobs: Array<{ name: string; data: T; opts?: { jobId?: string } }> = [];
  down = false;
  async add(name: string, data: T, opts?: { jobId?: string }) {
    if (this.down) throw new Error('queue unavailable');
    if (opts?.jobId?.includes(':')) throw new Error('Custom Id cannot contain :');   // same check as BullMQ
    this.jobs.push({ name, data, opts }); return { id: String(this.jobs.length) };
  }
}
