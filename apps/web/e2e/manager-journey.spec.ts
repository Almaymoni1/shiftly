// The main web journey in Arabic: sign-in with MFA, 604-employee list, search, Excel/CSV import
// preview → inline fixes → commit → undo, dark mode, English, sign-out.
import { test, expect } from '@playwright/test';
import { arabic, signIn, totp, RFC_SECRET, watchErrors, appAlert } from './helpers.ts';

test('owner of company A — full journey', async ({ page, context, baseURL }) => {
  await arabic(context, baseURL!);
  const errors = watchErrors(page);

  await test.step('sign-in page is Arabic and right-to-left', async () => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
    expect(await page.evaluate(() => [document.documentElement.dir, document.documentElement.lang])).toEqual(['rtl', 'ar']);
  });

  await test.step('wrong password shows the Arabic error', async () => {
    await signIn(page, 'owner.a@example.test', 'wrong-password');
    await expect(appAlert(page)).toHaveText('بيانات الدخول غير صحيحة');
  });

  await test.step('right password → MFA code → employees', async () => {
    await page.getByLabel('كلمة المرور').fill('Owner-Dev-Pass-2026');
    await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
    await expect(page.getByRole('heading', { name: 'رمز التحقق' })).toBeVisible();
    await page.getByLabel('أدخل الرمز المكوّن من 6 أرقام من تطبيق المصادقة').fill(totp(RFC_SECRET));
    await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
    await page.waitForURL('**/employees');
    await expect(page.getByRole('row').first()).toBeVisible();
  });

  await test.step('tokens are not readable by page scripts', async () => {
    const ls = await page.evaluate(() => JSON.stringify(localStorage));
    const dc = await page.evaluate(() => document.cookie);
    expect(ls).not.toMatch(/ey|token/i);
    expect(dc).not.toContain('sl_rt');
  });

  await test.step('list is ordered and virtualised', async () => {
    await page.waitForTimeout(300);
    const nos = await page.locator('[role=row] [role=cell]:nth-child(1)').allTextContents();
    expect(nos).toEqual([...nos].sort());
    const n = await page.getByRole('row').count();
    expect(n).toBeGreaterThan(5); expect(n).toBeLessThan(60);
  });

  await test.step('all 604 employees reachable by scrolling', async () => {
    for (let i = 0; i < 15; i++) {
      await page.evaluate(() => { const el = document.querySelector('[role=table]')!; el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(250);
    }
    await expect(page.locator('[role=table]')).toHaveAttribute('aria-rowcount', '604');
  });

  await test.step('search by Arabic name', async () => {
    await page.getByLabel('ابحث بالاسم أو الرقم أو الجوال').fill('فاطمة');
    await expect(async () => {
      const names = await page.locator('[role=row] [role=cell]:nth-child(2)').allTextContents();
      expect(names.length).toBeGreaterThan(0);
      expect(names.every((n) => n.includes('فاطمة'))).toBe(true);
    }).toPass();
  });

  await test.step('import: preview with Arabic headers and errors marked', async () => {
    await page.getByRole('link', { name: 'استيراد من Excel' }).click();
    await page.waitForURL('**/employees/import');
    const csv = ['الرقم الوظيفي,اسم الموظف,رقم الجوال,البريد الإلكتروني,الفرع',
      'N-1,منيرة الجديدة,0551230001,munira@example.test,RUH-01',
      'N-2,=cmd|calc,0551230002,not-an-email,RUH-01',
      'N-3,طارق الجديد,٠٥٥١٢٣٠٠٠٣,,NOPE'].join('\n');
    await page.locator('input[type=file]').setInputFiles({ name: 'staff.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.getByText(/سليم ·/).first()).toHaveText(/1 سليم · [01] تحذير · 2 خطأ/, { timeout: 30_000 });
    const h = await page.locator('thead th').allTextContents();
    expect(h).toContain('الرقم الوظيفي'); expect(h).toContain('الجوال'); expect(h).not.toContain('employee_no');
    expect(await page.locator('input[aria-invalid=true]').count()).toBeGreaterThanOrEqual(2);
  });

  await test.step('import: inline fixes, commit, undo', async () => {
    const row = (n: number) => page.locator('tbody tr').filter({ has: page.getByRole('cell', { name: String(n), exact: true }) });
    await row(3).locator('input').nth(3).fill('fixed@example.test'); await row(3).locator('input').nth(3).blur();
    await page.waitForTimeout(500);
    await row(4).locator('input').nth(4).fill('RUH-01'); await row(4).locator('input').nth(4).blur();
    await expect(page.getByText(/سليم ·/).first()).toHaveText(/ 0 خطأ/);
    await page.getByRole('button', { name: /^حفظ/ }).click();
    await expect(page.getByText(/يمكن التراجع حتى/)).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'التراجع عن الاستيراد' }).click();
    await page.waitForTimeout(1000);
  });

  await test.step('dark mode, then English without reload', async () => {
    await page.getByRole('link', { name: 'الموظفون' }).click();
    await expect(page.getByRole('row').first()).toBeVisible();
    await page.getByLabel('تبديل الوضع الداكن').click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await page.getByRole('button', { name: 'English' }).click();
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(page.getByRole('heading', { name: 'Employees' })).toBeVisible();
  });

  await test.step('sign out', async () => {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL('**/login');
  });

  expect(errors, errors.join('\n')).toEqual([]);
});
