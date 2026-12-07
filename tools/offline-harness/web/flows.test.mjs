// New user flows in Chromium: manager without MFA is guided to set it up; multi-company chooser.
import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
const BASE = 'http://localhost:3100';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32 = (s) => { let bits = 0, v = 0; const out = []; for (const ch of s.replace(/\s/g, '')) { v = (v << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
const totp = (key, step = Math.floor(Date.now() / 30000)) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', key).update(m).digest(); const o = h[19] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0'); };
const out = [];
const browser = await chromium.launch();
const trace = (page) => page.on('response', async (r) => { if (r.request().headers()['x-client']) console.log('  api', r.status(), r.url().replace(BASE, ''), (await r.text().catch(() => '')).slice(0, 80)); });
async function fresh() {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await ctx.addCookies([{ name: 'locale', value: 'ar', url: BASE }]);
  const page = await ctx.newPage(); const errors = []; if (process.env.TRACE) trace(page);
  page.on('pageerror', (e) => errors.push(e.message));
  return { page, errors };
}
async function signIn(page, login) {
  await page.goto(`${BASE}/login`);
  await page.getByLabel('البريد الإلكتروني أو رقم الجوال').fill(login);
  await page.getByLabel('كلمة المرور').fill('Owner-Dev-Pass-2026');
  await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
}

// 1. Owner of company B has no MFA: sign-in → employees → API says mfa_required → setup screen
{
  const { page, errors } = await fresh();
  await signIn(page, 'owner.b@example.test');
  await page.waitForURL('**/mfa-setup', { timeout: 15000 });
  await page.getByRole('heading', { name: 'فعّل التحقق بخطوتين' }).waitFor();
  const key = b32(await page.getByLabel('secret').textContent());
  await page.screenshot({ path: '/tmp/shots/10-mfa-setup-ar.png' });
  await page.getByLabel('ثم أدخل الرمز المكوّن من 6 أرقام الذي يظهر فيه:').fill('000000');
  await page.getByRole('button', { name: 'تفعيل' }).click();
  await page.getByRole('alert').waitFor();
  out.push(`✔ wrong code shows: ${await page.getByRole('alert').textContent()}`);
  await page.getByLabel('ثم أدخل الرمز المكوّن من 6 أرقام الذي يظهر فيه:').fill(totp(key));
  await page.getByRole('button', { name: 'تفعيل' }).click();
  await page.waitForURL('**/employees', { timeout: 15000 });
  await page.getByRole('row').first().waitFor({ timeout: 15000 });
  const names = await page.locator('[role=row] [role=cell]:nth-child(2)').allTextContents();
  assert.ok(names.includes('ليلى الوهمية') && !names.includes('سارة التجريبية'), names.join('|'));
  out.push(`✔ manager without MFA is guided through setup, then sees only company B (${names.length} employees)`);
  out.push(errors.length ? `✖ browser errors: ${errors}` : '✔ no browser errors in MFA flow');
}

// 2. Person employed by both companies → chooser → company A → sees only their own record
{
  const { page, errors } = await fresh();
  await signIn(page, 'shared@example.test');
  await page.waitForURL('**/companies', { timeout: 15000 });
  await page.getByRole('heading', { name: 'اختر الشركة' }).waitFor();
  const companies = await page.getByRole('listitem').allTextContents();
  await page.screenshot({ path: '/tmp/shots/11-companies-ar.png' });
  assert.ok(companies.includes('Test Retail Co.') && companies.includes('مطاعم الواحة التجريبية'), companies.join('|'));
  out.push(`✔ multi-company person sees both companies: ${companies.join(' / ')}`);
  await page.getByRole('button', { name: 'مطاعم الواحة التجريبية' }).click();
  await page.waitForURL('**/employees', { timeout: 15000 });
  await page.getByRole('row').first().waitFor({ timeout: 15000 });
  const rows = await page.locator('[role=row] [role=cell]:nth-child(2)').allTextContents();
  assert.deepEqual(rows, ['نورة المشتركة']);
  out.push('✔ employee role sees only their own record after choosing the company');
  out.push(errors.length ? `✖ browser errors: ${errors}` : '✔ no browser errors in company flow');
}
console.log(out.join('\n'));
await browser.close();
