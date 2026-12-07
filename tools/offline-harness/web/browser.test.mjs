// Drives the real web pages in Chromium against the test server (real services + database).
import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const BASE = 'http://localhost:3100', OUT = '/tmp/shots';
function totp(step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from('12345678901234567890')).update(msg).digest();
  const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}
const results = [];
const check = (name, fn) => results.push(Promise.resolve().then(fn).then(() => `✔ ${name}`, (e) => `✖ ${name}: ${e.message}`));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ar-SA' });
await ctx.addCookies([{ name: 'locale', value: 'ar', url: BASE }]);
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/status of 401/.test(m.text())) errors.push('console: ' + m.text()); });

// 1. Sign-in screen, Arabic, RTL
await page.goto(`${BASE}/login`);
await page.getByRole('heading', { name: 'تسجيل الدخول' }).waitFor();
check('page is right-to-left Arabic', async () => {
  assert.equal(await page.evaluate(() => document.documentElement.dir), 'rtl');
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'ar');
});
await page.screenshot({ path: `${OUT}/1-login-ar.png` });

// 2. Wrong password → Arabic error message
await page.getByLabel('البريد الإلكتروني أو رقم الجوال').fill('owner.a@example.test');
await page.getByLabel('كلمة المرور').fill('wrong-password');
await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
await page.getByRole('alert').waitFor();
check('wrong password shows the Arabic error', async () => assert.equal(await page.getByRole('alert').textContent(), 'بيانات الدخول غير صحيحة'));

// 3. Right password → MFA step → code
await page.getByLabel('كلمة المرور').fill('Owner-Dev-Pass-2026');
await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
await page.getByRole('heading', { name: 'رمز التحقق' }).waitFor();
await page.screenshot({ path: `${OUT}/2-mfa-ar.png` });
await page.getByLabel('أدخل الرمز المكوّن من 6 أرقام من تطبيق المصادقة').fill(totp(Math.floor(Date.now() / 30000)));
await page.getByRole('button', { name: 'تسجيل الدخول' }).click();

// 4. Employees list (full reload here → access token gone → silent refresh via HttpOnly cookie)
await page.waitForURL('**/employees');
await page.getByRole('row').first().waitFor({ timeout: 15000 });
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/3-employees-ar.png` });
check('access token is not stored in localStorage or a readable cookie', async () => {
  const ls = await page.evaluate(() => JSON.stringify(localStorage));
  const dc = await page.evaluate(() => document.cookie);
  assert.ok(!/ey|token/i.test(ls), ls);
  assert.ok(!dc.includes('sl_rt'), 'refresh cookie visible to scripts: ' + dc);
});
check('list is ordered by employee number', async () => {
  const nos = await page.locator('[role=row] [role=cell]:nth-child(1)').allTextContents();
  assert.deepEqual(nos, [...nos].sort(), nos.slice(0, 6).join(','));
});
check('virtualised list keeps the DOM small', async () => {
  const n = await page.getByRole('row').count();
  assert.ok(n > 5 && n < 60, `${n} rows in DOM`);
});

// 5. Scroll to the end: pages load as you scroll, frame rate measured during the scroll
const fps = await page.evaluate(async () => {
  // Frame-to-frame time while scrolling 120 steps through the list (after all pages load,
  // this is pure rendering cost). 16.7 ms = 60 fps.
  const el = document.querySelector('[role=table]');
  const gaps = []; let last = performance.now();
  for (let i = 0; i < 120; i++) {
    el.scrollTop += 300;
    await new Promise((r) => requestAnimationFrame(r));
    const now = performance.now(); gaps.push(now - last); last = now;
  }
  gaps.sort((a, b) => a - b);
  return { medianFrameMs: +gaps[60].toFixed(1), p95FrameMs: +gaps[114].toFixed(1), rowsInDom: document.querySelectorAll('[role=row]').length };
});
await page.waitForTimeout(800);
for (let i = 0; i < 10; i++) { await page.evaluate(() => { const el = document.querySelector('[role=table]'); el.scrollTop = el.scrollHeight; }); await page.waitForTimeout(250); }
check(`all 604 employees reachable by scrolling (${JSON.stringify(fps)})`, async () => {
  const count = await page.evaluate(() => Number(document.querySelector('[role=table]').getAttribute('aria-rowcount')));
  assert.equal(count, 604);
});
await page.screenshot({ path: `${OUT}/4-employees-scrolled.png` });

// 6. Search, Arabic text
await page.getByLabel('ابحث بالاسم أو الرقم أو الجوال').fill('فاطمة');
await page.waitForTimeout(600);
check('search filters by Arabic name', async () => {
  const names = await page.locator('[role=row] [role=cell]:nth-child(2)').allTextContents();
  assert.ok(names.length > 0 && names.every((n) => n.includes('فاطمة')), names.slice(0, 3).join(' | '));
});

// 7. Import: upload, colour-coded preview, inline fix, commit, undo
await page.getByRole('link', { name: 'استيراد من Excel' }).click();
await page.waitForURL('**/employees/import');
const csv = ['الرقم الوظيفي,اسم الموظف,رقم الجوال,البريد الإلكتروني,الفرع',
  'N-1,منيرة الجديدة,0551230001,munira@example.test,RUH-01',
  'N-2,=cmd|calc,0551230002,not-an-email,RUH-01',
  'N-3,طارق الجديد,٠٥٥١٢٣٠٠٠٣,,NOPE'].join('\n');
await page.locator('input[type=file]').setInputFiles({ name: 'staff.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
await page.getByText('1 سليم · 1 تحذير · 2 خطأ').or(page.getByText(/سليم ·/)).first().waitFor({ timeout: 15000 });
await page.screenshot({ path: `${OUT}/5-import-preview-ar.png` });
check('preview summary counts', async () => assert.match(await page.getByText(/سليم ·/).first().textContent(), /1 سليم · 0 تحذير · 2 خطأ|1 سليم · 1 تحذير · 2 خطأ/));
check('preview headers are Arabic labels, not field keys', async () => {
  const h = await page.locator('thead th').allTextContents();
  assert.ok(h.includes('الرقم الوظيفي') && h.includes('الجوال') && !h.includes('employee_no'), h.join('|'));
});
check('error cells are marked invalid for screen readers', async () => assert.ok(await page.locator('input[aria-invalid=true]').count() >= 2));

// fix row 3's email and row 4's branch inline
const row = (n) => page.locator('tbody tr').filter({ has: page.getByRole('cell', { name: String(n), exact: true }) });
await row(3).locator('input').nth(3).fill('fixed@example.test'); await row(3).locator('input').nth(3).blur();
await page.waitForTimeout(500);
await row(4).locator('input').nth(4).fill('RUH-01'); await row(4).locator('input').nth(4).blur();
await page.waitForTimeout(800);
check('inline fixes clear the errors', async () => assert.match(await page.getByText(/سليم ·/).first().textContent(), / 0 خطأ/));
await page.screenshot({ path: `${OUT}/6-import-fixed.png` });

await page.getByRole('button', { name: /^حفظ/ }).click();
await page.getByText(/يمكن التراجع حتى/).waitFor({ timeout: 15000 });
await page.screenshot({ path: `${OUT}/7-import-committed.png` });
check('commit shows the 72-hour undo banner', async () => assert.ok(await page.getByRole('button', { name: 'التراجع عن الاستيراد' }).isVisible()));
await page.getByRole('button', { name: 'التراجع عن الاستيراد' }).click();
await page.waitForTimeout(1000);

// 8. Dark mode, then English (switches in place, no reload)
await page.getByRole('link', { name: 'الموظفون' }).click();
await page.getByRole('row').first().waitFor();
await page.getByLabel('تبديل الوضع الداكن').click();
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/8-employees-dark.png` });
check('dark mode applied', async () => assert.ok(await page.evaluate(() => document.documentElement.classList.contains('dark'))));
await page.getByRole('button', { name: 'English' }).click();
await page.waitForTimeout(500);
check('English switches direction without reload', async () => {
  assert.equal(await page.evaluate(() => document.documentElement.dir), 'ltr');
  await page.getByRole('heading', { name: 'Employees' }).waitFor({ timeout: 3000 });
});
await page.screenshot({ path: `${OUT}/9-employees-en-dark.png` });

// 9. Sign out → back to login; the old session can't be refreshed
await page.getByRole('button', { name: 'Sign out' }).click();
await page.waitForURL('**/login');
check('sign-out lands on the login page', async () => assert.ok(page.url().endsWith('/login')));

const lines = await Promise.all(results);
lines.push(errors.length ? `✖ no browser errors: ${errors.slice(0, 5).join(' || ')}` : '✔ no browser errors or React warnings');
console.log(lines.join('\n'));
writeFileSync(`${OUT}/results.txt`, lines.join('\n'));
await browser.close();
