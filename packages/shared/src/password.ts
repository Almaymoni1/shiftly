// Password policy (OWASP ASVS 2.1): length over complexity, no composition rules,
// block common and context-specific passwords. The API also checks the breached-password
// list with k-anonymity (only the first 5 hex chars of the SHA-1 leave the server).

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

// A short local blocklist for instant UI feedback; the breach check is the real gate.
const COMMON = new Set([
  'password1234', '123456789012', 'qwertyuiop12', 'admin1234567', 'iloveyou1234', 'welcome12345',
  'passw0rd1234', 'p@ssw0rd1234', 'saudiarabia1', 'riyadh123456', 'ksa123456789', '1q2w3e4r5t6y',
]);

export interface PasswordCheck {
  ok: boolean;
  problems: Array<{ code: 'too_short' | 'too_long' | 'common' | 'contains_identity' | 'repetitive'; ar: string; en: string }>;
}

export function checkPassword(pw: string, identity: { email?: string | undefined; name?: string | undefined } = {}): PasswordCheck {
  const problems: PasswordCheck['problems'] = [];
  const len = [...pw].length;   // count code points so Arabic passwords are measured fairly
  if (len < PASSWORD_MIN) problems.push({ code: 'too_short', ar: `كلمة المرور يجب ألا تقل عن ${PASSWORD_MIN} حرفاً`, en: `Use at least ${PASSWORD_MIN} characters` });
  if (len > PASSWORD_MAX) problems.push({ code: 'too_long', ar: `الحد الأقصى ${PASSWORD_MAX} حرفاً`, en: `Use at most ${PASSWORD_MAX} characters` });
  const lower = pw.toLowerCase();
  if (COMMON.has(lower)) problems.push({ code: 'common', ar: 'كلمة المرور شائعة جداً', en: 'This password is too common' });
  if (/^(.)\1+$/.test(pw) || /^(..?.?)\1{3,}$/.test(pw)) problems.push({ code: 'repetitive', ar: 'كلمة المرور مكرّرة الأحرف', en: 'Avoid repeated patterns' });
  const parts = [identity.email?.split('@')[0], ...(identity.name?.split(/\s+/) ?? [])]
    .filter((p): p is string => !!p && p.length >= 4).map((p) => p.toLowerCase());
  if (parts.some((p) => lower.includes(p))) problems.push({ code: 'contains_identity', ar: 'لا تستخدم اسمك أو بريدك في كلمة المرور', en: "Don't use your name or email in the password" });
  return { ok: problems.length === 0, problems };
}
