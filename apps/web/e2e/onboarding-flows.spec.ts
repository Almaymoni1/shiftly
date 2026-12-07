// A manager without MFA is guided to set it up; a person in two companies picks one.
import { test, expect } from '@playwright/test';
import { arabic, signIn, totp, base32, watchErrors, appAlert } from './helpers.ts';

test('manager without MFA is guided through setup, then sees only company B', async ({ page, context, baseURL }) => {
  await arabic(context, baseURL!);
  const errors = watchErrors(page);
  await signIn(page, 'owner.b@example.test');
  await page.waitForURL('**/mfa-setup');
  await expect(page.getByRole('heading', { name: 'فعّل التحقق بخطوتين' })).toBeVisible();
  const key = base32((await page.getByLabel('secret').textContent()) ?? '');
  const codeBox = page.getByLabel('ثم أدخل الرمز المكوّن من 6 أرقام الذي يظهر فيه:');
  await codeBox.fill('000000');
  await page.getByRole('button', { name: 'تفعيل' }).click();
  await expect(appAlert(page)).toBeVisible();
  await codeBox.fill(totp(key));
  await page.getByRole('button', { name: 'تفعيل' }).click();
  await page.waitForURL('**/employees');
  await expect(page.getByRole('row').first()).toBeVisible();
  const names = await page.locator('[role=row] [role=cell]:nth-child(2)').allTextContents();
  expect(names).toContain('ليلى الوهمية');
  expect(names).not.toContain('سارة التجريبية');
  expect(errors, errors.join('\n')).toEqual([]);
});

test('person in two companies chooses one and sees only their own record', async ({ page, context, baseURL }) => {
  await arabic(context, baseURL!);
  const errors = watchErrors(page);
  await signIn(page, 'shared@example.test');
  await page.waitForURL('**/companies');
  await expect(page.getByRole('heading', { name: 'اختر الشركة' })).toBeVisible();
  const companies = await page.getByRole('listitem').allTextContents();
  expect(companies).toContain('Test Retail Co.');
  expect(companies).toContain('مطاعم الواحة التجريبية');
  await page.getByRole('button', { name: 'مطاعم الواحة التجريبية' }).click();
  await page.waitForURL('**/employees');
  await expect(page.getByRole('row').first()).toBeVisible();
  await expect(page.locator('[role=row] [role=cell]:nth-child(2)')).toHaveText(['نورة المشتركة']);
  expect(errors, errors.join('\n')).toEqual([]);
});
