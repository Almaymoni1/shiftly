// Prepares fake data for the browser test: password + TOTP for owner.a, 600 fake employees.
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../../shiftly/apps/api/src/config.ts';
import { KeyService } from '../../shiftly/apps/api/src/security/key.service.ts';
import { hash } from 'argon2';
const sql = (q: string) => execFileSync('psql', ['-h', '/tmp/pg', '-p', '55432', '-U', 'owner', '-d', 'shiftly_test', '-tAX', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL_APP: 'postgresql://x@y/z', REDIS_URL: 'redis://x', WEB_ORIGIN: 'http://localhost:3100', JWT_ISSUER: 'shiftly-test', DEV_KEK_BASE64: process.env.DEV_KEK_BASE64 });
const uid = '00000000-0000-7000-8000-0000000000a1';
const secret = Buffer.from('12345678901234567890');   // RFC test secret: the browser test computes codes from it
const enc = new KeyService(config).forUser(uid).encrypt('totp_secret', secret.toString('base64'));
// db/tests/04 leaves fake one-byte key/factor rows for company A in the throwaway DB: remove them.
sql(`DELETE FROM tenant_keys WHERE tenant_id = '00000000-0000-7000-8000-00000000000a'`);
sql(`DELETE FROM mfa_factors WHERE user_id = '${uid}'`);
sql(`UPDATE users SET password_hash = '${await hash('Owner-Dev-Pass-2026')}' WHERE id = '${uid}'`);
for (const u of ['00000000-0000-7000-8000-0000000000b1', '00000000-0000-7000-8000-0000000000c1']) sql(`UPDATE users SET password_hash = '${await hash('Owner-Dev-Pass-2026')}' WHERE id = '${u}'`);
sql(`INSERT INTO mfa_factors (user_id, type, secret_enc, label, confirmed_at) VALUES ('${uid}', 'totp', '\\x${enc.toString('hex')}', 'Authenticator', now())`);
sql(`INSERT INTO employees (tenant_id, employee_no, full_name_ar, full_name_en, phone, hire_date)
     SELECT '00000000-0000-7000-8000-00000000000a', 'T-' || lpad(g::text, 4, '0'),
            (ARRAY['محمد','فاطمة','عبدالله','نورة','خالد','سارة','فهد','ريم'])[1 + g % 8] || ' ' ||
            (ARRAY['القحطاني','العتيبي','الشهري','الدوسري','الغامدي','الزهراني'])[1 + g % 6] || ' (وهمي)',
            'Test Employee ' || g, '+9665' || lpad((10000000 + g)::text, 8, '0'), date '2024-01-01' + (g % 700)
       FROM generate_series(1, 600) g`);
console.log('employees in A:', sql("SELECT count(*) FROM employees WHERE tenant_id = '00000000-0000-7000-8000-00000000000a'"));
