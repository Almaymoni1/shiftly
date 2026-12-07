// Columns of the downloadable employee template. Lives here (no dependencies) so the web
// preview, the API template writer and the tests all share one definition.
import type { EmployeeField } from './column-mapping.ts';

export const TEMPLATE_COLUMNS: ReadonlyArray<{ field: EmployeeField; ar: string; en: string; required?: boolean; example: string; width: number; note: { ar: string; en: string } }> = [
  { field: 'employee_no', ar: 'الرقم الوظيفي', en: 'Employee no.', required: true, example: 'A-101', width: 14, note: { ar: 'فريد لكل موظف', en: 'Unique per employee' } },
  { field: 'full_name_ar', ar: 'الاسم بالعربي', en: 'Name (Arabic)', required: true, example: 'سارة التجريبية', width: 26, note: { ar: 'الاسم الكامل', en: 'Full name' } },
  { field: 'full_name_en', ar: 'الاسم بالإنجليزي', en: 'Name (English)', example: 'Sara Test', width: 26, note: { ar: 'اختياري', en: 'Optional' } },
  { field: 'phone', ar: 'الجوال', en: 'Mobile', example: '0551234567', width: 16, note: { ar: 'يُستخدم لدعوة الموظف للتطبيق', en: 'Used to invite the employee to the app' } },
  { field: 'email', ar: 'البريد الإلكتروني', en: 'Email', example: 'sara@example.com', width: 26, note: { ar: 'اختياري إذا وُجد الجوال', en: 'Optional if mobile is given' } },
  { field: 'branch_code', ar: 'رمز الفرع', en: 'Branch code', example: 'RUH-01', width: 14, note: { ar: 'اختر من القائمة', en: 'Pick from the list' } },
  { field: 'position', ar: 'المسمى الوظيفي', en: 'Position', example: 'كاشير', width: 18, note: { ar: 'اختر من القائمة', en: 'Pick from the list' } },
  { field: 'hire_date', ar: 'تاريخ التعيين', en: 'Hire date', example: '2025-01-15', width: 14, note: { ar: 'ميلادي: سنة-شهر-يوم', en: 'Gregorian: yyyy-mm-dd' } },
  { field: 'national_id', ar: 'رقم الهوية/الإقامة', en: 'National ID / Iqama', example: '1087654321', width: 18, note: { ar: 'بيانات حساسة: تُشفَّر', en: 'Sensitive: stored encrypted' } },
  { field: 'iban', ar: 'الآيبان', en: 'IBAN', example: 'SA0380000000608010167519', width: 28, note: { ar: 'بيانات حساسة: تُشفَّر', en: 'Sensitive: stored encrypted' } },
  { field: 'salary', ar: 'الراتب الأساسي', en: 'Basic salary', example: '5500', width: 14, note: { ar: 'بالريال، بدون رموز', en: 'In SAR, numbers only' } },
];

/** The grey example row of the template; a row identical to it is skipped on import. */
export function isTemplateExampleRow(raw: Partial<Record<EmployeeField, unknown>>): boolean {
  return TEMPLATE_COLUMNS.filter((c) => c.required).every((c) => String(raw[c.field] ?? '').trim() === c.example);
}
