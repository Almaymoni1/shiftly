// Row-level validation for the employee import. Pure function: the worker runs it on every row,
// the web preview runs it again when the user edits a cell, and both get the same answer.

import type { EmployeeField } from './column-mapping.ts';
import { sanitizeOnImport } from './excel-safety.ts';
import {
  isValidSaudiId, normalizeDigits, normalizeEmail, normalizePhone, normalizeSaudiIban,
} from './text.ts';

export type Severity = 'error' | 'warning';

export interface Issue {
  field: EmployeeField | 'row';
  severity: Severity;
  code: string;
  ar: string;
  en: string;
}

export interface EmployeeRow {
  employee_no: string;
  full_name_ar: string;
  full_name_en?: string | undefined;
  email?: string | undefined;
  phone?: string | undefined;
  national_id?: string | undefined;
  iban?: string | undefined;
  hire_date?: string | undefined;       // ISO yyyy-mm-dd
  branch_code?: string | undefined;
  position?: string | undefined;
  department?: string | undefined;
  salary?: number | undefined;
  manager_no?: string | undefined;
}

export interface RowResult {
  status: 'ok' | 'warning' | 'error';   // green / yellow / red in the preview
  value: Partial<EmployeeRow>;
  issues: Issue[];
}

/** Lookups the worker loads once per batch, so a row can be checked against existing data. */
export interface RowContext {
  branchCodes?: ReadonlySet<string>;
  today?: Date;
}

const msg = (field: Issue['field'], severity: Severity, code: string, ar: string, en: string): Issue =>
  ({ field, severity, code, ar, en });

/**
 * Excel serial (days since 1899-12-30), ISO, d/m/yyyy, d-m-yyyy, yyyy/m/d. Arabic digits accepted.
 * Day-first is assumed for slashes, as Saudi spreadsheets use; ambiguous values give a warning.
 */
export function parseDate(raw: unknown): { iso: string | null; ambiguous: boolean } {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return { iso: raw.toISOString().slice(0, 10), ambiguous: false };
  if (typeof raw === 'number' && raw > 1 && raw < 2958466) {
    const ms = Math.round((raw - 25569) * 86400 * 1000);
    return { iso: new Date(ms).toISOString().slice(0, 10), ambiguous: false };
  }
  if (typeof raw !== 'string') return { iso: null, ambiguous: false };
  const s = normalizeDigits(raw).trim();
  let y: number, m: number, d: number, ambiguous = false;
  let r = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (r) { y = +r[1]!; m = +r[2]!; d = +r[3]!; }
  else if ((r = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s))) {
    d = +r[1]!; m = +r[2]!; y = +r[3]!;
    ambiguous = d <= 12 && m <= 12 && d !== m;
  } else return { iso: null, ambiguous: false };
  if (y < 1900 || y > 2100) return { iso: null, ambiguous: false };   // Hijri years land here, see below
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return { iso: null, ambiguous: false };
  return { iso: dt.toISOString().slice(0, 10), ambiguous };
}

function text(raw: unknown): { value: string; flagged: boolean } {
  if (raw == null) return { value: '', flagged: false };
  if (typeof raw === 'number') return { value: String(raw), flagged: false };
  return sanitizeOnImport(String(raw));
}

export function validateEmployeeRow(raw: Partial<Record<EmployeeField, unknown>>, ctx: RowContext = {}): RowResult {
  const issues: Issue[] = [];
  const value: Partial<EmployeeRow> = {};
  const flag = (field: EmployeeField, flagged: boolean) => {
    if (flagged) issues.push(msg(field, 'warning', 'formula_stripped',
      'أُزيلت علامة صيغة من بداية الخلية حفاظاً على الأمان', 'A formula marker was removed from the start of this cell'));
  };

  const no = text(raw.employee_no); flag('employee_no', no.flagged);
  const empNo = normalizeDigits(no.value);
  if (!empNo) issues.push(msg('employee_no', 'error', 'required', 'الرقم الوظيفي مطلوب', 'Employee number is required'));
  else if (empNo.length > 50) issues.push(msg('employee_no', 'error', 'too_long', 'الرقم الوظيفي أطول من 50 حرفاً', 'Employee number is longer than 50 characters'));
  else value.employee_no = empNo;

  const ar = text(raw.full_name_ar); flag('full_name_ar', ar.flagged);
  if (!ar.value) issues.push(msg('full_name_ar', 'error', 'required', 'اسم الموظف مطلوب', 'Employee name is required'));
  else if (ar.value.length < 2 || ar.value.length > 200) issues.push(msg('full_name_ar', 'error', 'length', 'الاسم يجب أن يكون بين 2 و200 حرف', 'Name must be 2–200 characters'));
  else value.full_name_ar = ar.value.replace(/\s+/g, ' ');

  const en = text(raw.full_name_en); flag('full_name_en', en.flagged);
  if (en.value) value.full_name_en = en.value.replace(/\s+/g, ' ').slice(0, 200);

  const em = text(raw.email);
  if (em.value) {
    const e = normalizeEmail(em.value);
    if (e) value.email = e;
    else issues.push(msg('email', 'error', 'invalid', 'البريد الإلكتروني غير صحيح', 'Email address is not valid'));
  }

  const ph = text(raw.phone);
  if (ph.value) {
    const p = normalizePhone(ph.value);
    if (p) value.phone = p;
    else issues.push(msg('phone', 'error', 'invalid', 'رقم الجوال غير صحيح (مثال: 0551234567)', 'Mobile number is not valid (e.g. 0551234567)'));
  }

  const nid = text(raw.national_id);
  if (nid.value) {
    const n = normalizeDigits(nid.value).replace(/\s/g, '');
    if (isValidSaudiId(n)) value.national_id = n;
    else issues.push(msg('national_id', 'error', 'invalid', 'رقم الهوية أو الإقامة غير صحيح', 'National ID / Iqama number is not valid'));
  }

  const ib = text(raw.iban);
  if (ib.value) {
    const i = normalizeSaudiIban(ib.value);
    if (i) value.iban = i;
    else issues.push(msg('iban', 'error', 'invalid', 'رقم الآيبان غير صحيح (يبدأ بـ SA ومكوّن من 24 خانة)', 'IBAN is not valid (SA + 22 characters)'));
  }

  if (raw.hire_date != null && raw.hire_date !== '') {
    const { iso, ambiguous } = parseDate(raw.hire_date);
    if (!iso) {
      const looksHijri = typeof raw.hire_date === 'string' && /^\s*1[34]\d\d[-/.]/.test(normalizeDigits(raw.hire_date));
      issues.push(looksHijri
        ? msg('hire_date', 'error', 'hijri', 'يبدو التاريخ هجرياً؛ استخدم الميلادي في الملف (يُعرض هجرياً في التطبيق)', 'This looks like a Hijri date; use Gregorian in the file (the app can display Hijri)')
        : msg('hire_date', 'error', 'invalid', 'تاريخ التعيين غير صحيح (مثال: 2025-03-01)', 'Hire date is not valid (e.g. 2025-03-01)'));
    } else {
      value.hire_date = iso;
      if (ambiguous) issues.push(msg('hire_date', 'warning', 'ambiguous', 'قُرئ التاريخ يوم/شهر/سنة؛ تأكد منه', 'Date read as day/month/year; please confirm'));
      const today = ctx.today ?? new Date();
      if (new Date(iso) > new Date(today.getTime() + 365 * 86400_000)) {
        issues.push(msg('hire_date', 'warning', 'far_future', 'تاريخ التعيين بعد أكثر من سنة', 'Hire date is more than a year away'));
      }
    }
  }

  const br = text(raw.branch_code);
  if (br.value) {
    value.branch_code = br.value;
    if (ctx.branchCodes && !ctx.branchCodes.has(br.value)) {
      issues.push(msg('branch_code', 'error', 'unknown_branch', `الفرع «${br.value}» غير موجود`, `Branch "${br.value}" does not exist`));
    }
  }

  const pos = text(raw.position); if (pos.value) value.position = pos.value.slice(0, 120);
  const dep = text(raw.department); if (dep.value) value.department = dep.value.slice(0, 120);
  const mgr = text(raw.manager_no); if (mgr.value) value.manager_no = normalizeDigits(mgr.value);

  if (raw.salary != null && raw.salary !== '') {
    const n = typeof raw.salary === 'number' ? raw.salary : Number(normalizeDigits(String(raw.salary)).replace(/[,\s]|ر\.?س|SAR/gi, ''));
    if (!Number.isFinite(n) || n < 0) {
      issues.push(msg('salary', 'error', 'invalid', 'الراتب يجب أن يكون رقماً موجباً', 'Salary must be a positive number'));
    } else {
      value.salary = Math.round(n * 100) / 100;
      if (n > 0 && n < 400) issues.push(msg('salary', 'warning', 'low', 'الراتب منخفض جداً، هل هو بالساعة؟', 'Salary is very low — is it hourly?'));
    }
  }

  if (!value.email && !value.phone) {
    issues.push(msg('row', 'warning', 'no_contact', 'لا يوجد بريد أو جوال؛ لن يمكن دعوة الموظف للتطبيق', 'No email or mobile; the employee cannot be invited to the app'));
  }

  const status = issues.some((i) => i.severity === 'error') ? 'error' : issues.length ? 'warning' : 'ok';
  return { status, value, issues };
}

/** Duplicate detection inside the file itself, before matching against the database. */
export function findInFileDuplicates(rows: readonly Partial<EmployeeRow>[], key: 'employee_no' | 'email' | 'phone'): Map<string, number[]> {
  const seen = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const k = r[key];
    if (!k) return;
    const list = seen.get(k) ?? [];
    list.push(i);
    seen.set(k, list);
  });
  for (const [k, v] of seen) if (v.length < 2) seen.delete(k);
  return seen;
}
