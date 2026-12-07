// Local development only: give a seeded fake user a real Argon2id password.
// Usage: pnpm --filter @shiftly/api dev:set-password owner.a@example.test
import pg from 'pg';
import { createInterface } from 'node:readline/promises';
import { Argon2idHasher } from '../src/security/passwords.ts';

if (process.env.NODE_ENV === 'production') throw new Error('development only');
const email = process.argv[2];
if (!email) throw new Error('usage: dev:set-password <email>');
const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question('New password (12+ characters): ');
rl.close();
if ([...password].length < 12) throw new Error('password too short');
const client = new pg.Client({ connectionString: process.env.DATABASE_URL_MIGRATOR });
await client.connect();
const r = await client.query('UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE email = $1',
  [email, await new Argon2idHasher().hash(password)]);
await client.end();
console.log(r.rowCount ? `password set for ${email}` : `no user ${email}`);
