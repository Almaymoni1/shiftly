// Smart column mapping for Excel imports: recognises Arabic and English headers, spelling
// variants and typos, and proposes a mapping the user confirms in the preview.
// Saved mappings (column_mappings table) are keyed by headerSignature().

import { foldArabic } from './text.ts';

export type EmployeeField =
  | 'employee_no' | 'full_name_ar' | 'full_name_en' | 'email' | 'phone' | 'national_id'
  | 'iban' | 'hire_date' | 'branch_code' | 'position' | 'department' | 'salary' | 'manager_no';

/** Synonyms in raw form; they are folded once at load time. Add new ones freely. */
export const EMPLOYEE_SYNONYMS: Record<EmployeeField, readonly string[]> = {
  employee_no: ['employee no', 'employee number', 'employee id', 'emp no', 'emp id', 'staff id', 'id',
                'الرقم الوظيفي', 'رقم الموظف', 'الرقم', 'رقم وظيفي', 'كود الموظف'],
  full_name_ar: ['الاسم', 'اسم الموظف', 'الاسم الكامل', 'الاسم بالعربي', 'الاسم العربي', 'name arabic', 'arabic name', 'name ar'],
  full_name_en: ['name', 'full name', 'employee name', 'english name', 'name english', 'name en', 'الاسم بالانجليزي', 'الاسم الانجليزي'],
  email: ['email', 'e-mail', 'mail', 'email address', 'البريد', 'البريد الالكتروني', 'الايميل', 'ايميل'],
  phone: ['phone', 'mobile', 'mobile number', 'phone number', 'cell', 'الجوال', 'رقم الجوال', 'الهاتف', 'رقم الهاتف', 'جوال', 'موبايل'],
  national_id: ['national id', 'iqama', 'iqama number', 'id number', 'nid', 'رقم الهوية', 'الهوية', 'رقم الاقامة', 'الاقامة', 'الهويه الوطنيه',
                'رقم الهوية/الإقامة', 'الهوية/الإقامة', 'national id / iqama', 'id / iqama'],
  iban: ['iban', 'bank account', 'account number', 'الايبان', 'رقم الايبان', 'الحساب البنكي', 'رقم الحساب'],
  hire_date: ['hire date', 'start date', 'joining date', 'date of joining', 'doj', 'تاريخ التعيين', 'تاريخ المباشرة', 'تاريخ الالتحاق', 'تاريخ التوظيف'],
  branch_code: ['branch', 'branch code', 'location', 'store', 'الفرع', 'كود الفرع', 'رمز الفرع', 'الموقع'],
  position: ['position', 'job', 'job title', 'title', 'role', 'المسمى', 'المسمى الوظيفي', 'الوظيفة', 'المهنة'],
  department: ['department', 'dept', 'section', 'القسم', 'الادارة', 'الإدارة'],
  salary: ['salary', 'basic salary', 'wage', 'monthly salary', 'الراتب', 'الراتب الاساسي', 'الأجر', 'الاجر'],
  manager_no: ['manager', 'manager id', 'manager no', 'reports to', 'المدير', 'رقم المدير', 'المدير المباشر'],
};

const FOLDED: Array<[EmployeeField, string]> = Object.entries(EMPLOYEE_SYNONYMS)
  .flatMap(([field, list]) => list.map((s) => [field as EmployeeField, foldArabic(s)] as [EmployeeField, string]));

/** Edit distance where swapping two neighbouring letters counts as one typo (Damerau, OSA). */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const rows = a.length + 1, cols = b.length + 1;
  const d: number[] = new Array(rows * cols).fill(0);
  const at = (i: number, j: number) => d[i * cols + j]!;
  for (let i = 0; i < rows; i++) d[i * cols] = i;
  for (let j = 0; j < cols; j++) d[j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, at(i - 2, j - 2) + 1);
      d[i * cols + j] = v;
    }
  }
  return at(a.length, b.length);
}

/** 0..1, where 1 is an exact (folded) match. */
export function headerScore(header: string, synonym: string): number {
  const h = foldArabic(header);
  if (!h) return 0;
  if (h === synonym) return 1;
  const strip = (s: string) => s.replace(/^ال/, '').replace(/ ال/g, ' ');
  if (strip(h) === strip(synonym)) return 0.97;
  // "رقم الهوية/الإقامة" contains every word of "رقم الهويه": a combined header, not a typo.
  const hw = new Set(h.split(' ')), sw = synonym.split(' ');
  if (sw.length >= 2 && sw.every((w) => hw.has(w))) return 0.9;
  const dist = editDistance(h, synonym);
  return Math.max(0, 1 - dist / Math.max(h.length, synonym.length));
}

export interface MappingProposal {
  column: number;
  header: string;
  field: EmployeeField | null;
  confidence: number;          // shown in the UI; < 0.75 is asked, never silently applied
}

/** One field per column and one column per field, best matches first. */
export function proposeMapping(headers: readonly string[], minConfidence = 0.75): MappingProposal[] {
  const candidates: Array<{ column: number; field: EmployeeField; score: number }> = [];
  headers.forEach((header, column) => {
    const best = new Map<EmployeeField, number>();
    for (const [field, syn] of FOLDED) {
      const s = headerScore(header, syn);
      if (s > (best.get(field) ?? 0)) best.set(field, s);
    }
    for (const [field, score] of best) if (score >= minConfidence) candidates.push({ column, field, score });
  });
  candidates.sort((a, b) => b.score - a.score);
  const usedCols = new Set<number>();
  const usedFields = new Set<EmployeeField>();
  const result: MappingProposal[] = headers.map((header, column) => ({ column, header, field: null, confidence: 0 }));
  for (const c of candidates) {
    if (usedCols.has(c.column) || usedFields.has(c.field)) continue;
    usedCols.add(c.column);
    usedFields.add(c.field);
    result[c.column] = { column: c.column, header: headers[c.column]!, field: c.field, confidence: c.score };
  }
  return result;
}

/** Stable key for "the same layout as last time", independent of column order and spelling noise. */
export function headerSignature(headers: readonly string[]): string {
  return headers.map(foldArabic).filter(Boolean).sort().join('|');
}

export const REQUIRED_EMPLOYEE_FIELDS: readonly EmployeeField[] = ['employee_no', 'full_name_ar'];
