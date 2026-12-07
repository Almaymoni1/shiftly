import { createHmac } from 'node:crypto';
import type { Page, BrowserContext } from '@playwright/test';

export const PASSWORD = 'Owner-Dev-Pass-2026';   // fake seed users only (apps/api/test/e2e/setup.ts)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const base32 = (s: string) => {
  let bits = 0, v = 0; const out: number[] = [];
  for (const ch of s.replace(/\s/g, '')) { v = (v << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
};
export function totp(key: Buffer, step = Math.floor(Date.now() / 30_000)) {
  const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(m).digest(); const o = h[19]! & 15;
  return String((((h[o]! & 127) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1e6).padStart(6, '0');
}
export const RFC_SECRET = Buffer.from('12345678901234567890');

export async function arabic(context: BrowserContext, baseURL: string) {
  await context.addCookies([{ name: 'locale', value: 'ar', url: baseURL }]);
}
/** Collects uncaught page errors and console errors. The browser's own "Failed to load resource"
 *  lines for 4xx are excluded — the app handles those (silent refresh, mfa_required, a wrong code
 *  the test types on purpose) and the steps assert what the user sees. 5xx still fail the test. */
export function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) errors.push('console: ' + m.text()); });
  return errors;
}
export async function signIn(page: Page, login: string, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('البريد الإلكتروني أو رقم الجوال').fill(login);
  await page.getByLabel('كلمة المرور').fill(password);
  await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
}
/** The app's own alert (Next.js adds an empty role=alert route announcer to every page). */
export const appAlert = (page: Page) => page.getByRole('alert').filter({ hasText: /\S/ });
