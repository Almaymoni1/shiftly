// Arabic-aware text helpers used by imports, search and validation on every platform.

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN = '۰۱۲۳۴۵۶۷۸۹';

/** "٠٥٥١٢٣٤٥٦٧" → "0551234567". Also maps the Arabic decimal and thousands separators. */
export function normalizeDigits(input: string): string {
  let out = '';
  for (const ch of input) {
    const a = ARABIC_INDIC.indexOf(ch);
    const p = PERSIAN.indexOf(ch);
    if (a >= 0) out += String(a);
    else if (p >= 0) out += String(p);
    else if (ch === '٫') out += '.';
    else if (ch === '٬') out += ',';
    else out += ch;
  }
  return out;
}

/** Western digits → Arabic-Indic, for users who choose Arabic numerals. */
export function toArabicDigits(input: string): string {
  return input.replace(/[0-9]/g, (d) => ARABIC_INDIC[Number(d)]!);
}

/**
 * Loose form for matching headers and names: no diacritics or tatweel, unified alef/ya/ta-marbuta
 * and hamza forms, lower-case Latin, single spaces. Never stored — only compared.
 */
export function foldArabic(input: string): string {
  return normalizeDigits(input)
    .normalize('NFKC')
    .replace(/[ً-ٰٟـ]/g, '')   // harakat, superscript alef, tatweel
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/[\s_\-./\\:()[\]*]+/g, ' ')
    .trim();
}

/**
 * Saudi mobile numbers to E.164. Accepts 05XXXXXXXX, 5XXXXXXXX, 9665XXXXXXXX, +966 5X XXX XXXX,
 * 009665..., with Arabic digits and any spacing. Returns null for anything else.
 */
export function normalizeSaudiMobile(input: string): string | null {
  const d = normalizeDigits(input).replace(/[\s\-()]/g, '');
  const m = /^(?:\+?966|00966|0)?(5\d{8})$/.exec(d);
  return m ? `+966${m[1]}` : null;
}

/** International numbers we keep as-is when they are already E.164. */
export function normalizePhone(input: string): string | null {
  const sa = normalizeSaudiMobile(input);
  if (sa) return sa;
  const d = normalizeDigits(input).replace(/[\s\-()]/g, '');
  return /^\+[1-9]\d{7,14}$/.test(d) ? d : null;
}

export function normalizeEmail(input: string): string | null {
  const e = normalizeDigits(input).trim().toLowerCase();
  // Deliberately simple: one @, a dot in the domain, no spaces. Real proof is the invite email.
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 254 ? e : null;
}

/** Saudi national ID (starts with 1) or Iqama (starts with 2): 10 digits with a Luhn check digit. */
export function isValidSaudiId(input: string): boolean {
  const d = normalizeDigits(input).trim();
  if (!/^[12]\d{9}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    let n = Number(d[i]);
    if (i % 2 === 0) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** Saudi IBAN: SA + 2 check digits + 20 characters, validated with ISO 7064 mod 97. */
export function normalizeSaudiIban(input: string): string | null {
  const s = normalizeDigits(input).replace(/\s+/g, '').toUpperCase();
  if (!/^SA\d{2}[0-9A-Z]{20}$/.test(s)) return null;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of v) rem = (rem * 10 + Number(digit)) % 97;
  }
  return rem === 1 ? s : null;
}

/** Show only the last 4 characters, e.g. for IBAN and national ID in lists and logs. */
export function mask(value: string, visible = 4): string {
  if (value.length <= visible) return '•'.repeat(value.length);
  return '•'.repeat(value.length - visible) + value.slice(-visible);
}
