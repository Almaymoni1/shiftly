// Locale-aware formatting for web and mobile alike: direction, Hijri/Gregorian dates,
// Arabic or Latin digits by user choice, SAR amounts. Built on Intl only (no dependency).
import { ar, en, type MessageKey, type Plural } from './messages.ts';
export { ar, en, type MessageKey, type Plural };

export type Locale = 'ar' | 'en';
export type Calendar = 'gregory' | 'islamic-umalqura';
export type Numerals = 'arab' | 'latn';
export interface Prefs { locale: Locale; calendar: Calendar; numerals: Numerals; timeZone?: string }

export const dir = (l: Locale): 'rtl' | 'ltr' => (l === 'ar' ? 'rtl' : 'ltr');

/** BCP 47 tag carrying calendar and numbering system, e.g. "ar-SA-u-ca-islamic-umalqura-nu-arab". */
export function tag(p: Prefs): string {
  return `${p.locale === 'ar' ? 'ar-SA' : 'en-GB'}-u-ca-${p.calendar}-nu-${p.numerals}`;
}

export function t(p: Pick<Prefs, 'locale' | 'numerals'>, key: MessageKey, vars: Record<string, string | number> = {}): string {
  const table: Record<MessageKey, string | Plural> = p.locale === 'ar' ? ar : en;
  let msg = table[key];
  if (typeof msg !== 'string') {
    // Arabic grammar depends on the number: ١ موظف واحد، ٢ موظفان، ٣–١٠ موظفين، ١١–٩٩ موظفًا …
    const n = typeof vars.count === 'number' ? vars.count : 0;
    const cat = new Intl.PluralRules(p.locale === 'ar' ? 'ar' : 'en').select(n);
    msg = msg[cat] ?? msg.other;
  }
  return msg.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined) return `{${k}}`;
    return typeof v === 'number' ? formatNumber(p as Prefs, v) : v;
  });
}

export function formatDate(p: Prefs, d: Date | string, style: 'short' | 'long' = 'short'): string {
  const date = typeof d === 'string' ? new Date(d.length === 10 ? `${d}T12:00:00Z` : d) : d;
  return new Intl.DateTimeFormat(tag(p), {
    timeZone: p.timeZone ?? 'Asia/Riyadh',
    year: 'numeric', month: style === 'long' ? 'long' : '2-digit', day: '2-digit',
    ...(style === 'long' ? { weekday: 'long' } : {}),
  }).format(date);
}

export function formatTime(p: Prefs, d: Date): string {
  return new Intl.DateTimeFormat(tag(p), { timeZone: p.timeZone ?? 'Asia/Riyadh', hour: 'numeric', minute: '2-digit' }).format(d);
}

export function formatNumber(p: Prefs, n: number): string {
  return new Intl.NumberFormat(`${p.locale === 'ar' ? 'ar-SA' : 'en-GB'}-u-nu-${p.numerals}`).format(n);
}

export function formatSar(p: Prefs, amount: number): string {
  return new Intl.NumberFormat(`${p.locale === 'ar' ? 'ar-SA' : 'en-GB'}-u-nu-${p.numerals}`, {
    style: 'currency', currency: 'SAR', minimumFractionDigits: 2,
  }).format(amount);
}
