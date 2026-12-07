import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ar, en, dir, formatDate, formatNumber, formatSar, t, tag, type Prefs } from '../src/index.ts';

const arArab: Prefs = { locale: 'ar', calendar: 'gregory', numerals: 'arab' };
const arHijri: Prefs = { locale: 'ar', calendar: 'islamic-umalqura', numerals: 'latn' };
const enP: Prefs = { locale: 'en', calendar: 'gregory', numerals: 'latn' };

test('Arabic and English have the same keys and placeholders', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ar).sort());
  const flat = (m: string | { other: string }) => (typeof m === 'string' ? m : m.other);
  for (const k of Object.keys(ar) as Array<keyof typeof ar>) {
    const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(vars(flat(en[k] as never)), vars(flat(ar[k] as never)), k);
  }
});

test('direction and locale tag', () => {
  assert.equal(dir('ar'), 'rtl');
  assert.equal(dir('en'), 'ltr');
  assert.equal(tag(arHijri), 'ar-SA-u-ca-islamic-umalqura-nu-latn');
});

test('Hijri (Umm al-Qura) dates', () => {
  // 1 Ramadan 1447 AH = 18 February 2026 (Umm al-Qura)
  const s = formatDate(arHijri, '2026-02-18', 'long');
  assert.match(s, /رمضان/);
  assert.match(s, /1447/);
});

test('Arabic-Indic digits when the user picks them, Latin otherwise', () => {
  assert.equal(formatNumber(arArab, 1250), '١٬٢٥٠');
  assert.equal(formatNumber(enP, 1250), '1,250');
  assert.equal(t(arArab, 'employees.count', { count: 42 }), '٤٢ موظفًا');
  assert.equal(t(enP, 'import.summary', { ok: 10, warning: 2, error: 1 }), '10 OK · 2 warning(s) · 1 error(s)');
});

test('SAR amounts', () => {
  assert.match(formatSar(enP, 5500), /SAR\s?5,500\.00/);
  assert.match(formatSar({ ...arArab, numerals: 'latn' }, 5500), /5,500\.00/);
});

test('Arabic plural grammar follows the number', () => {
  const p: Prefs = { locale: 'ar', calendar: 'gregory', numerals: 'latn' };
  assert.deepEqual([0, 1, 2, 3, 10, 11, 99, 100, 102].map((count) => t(p, 'employees.count', { count })),
    ['لا يوجد موظفون', 'موظف واحد', 'موظفان', '3 موظفين', '10 موظفين', '11 موظفًا', '99 موظفًا', '100 موظف', '102 موظف']);
  assert.equal(t(p, 'import.commit', { count: 2 }), 'حفظ صفّين');
  assert.equal(t(enP, 'import.commit', { count: 1 }), 'Save 1 row');
});
