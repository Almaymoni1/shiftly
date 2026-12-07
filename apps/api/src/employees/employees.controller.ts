import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { isValidSaudiId, normalizeEmail, normalizePhone, normalizeSaudiIban } from '@shiftly/shared';
import { Ctx, RequirePermission, tenantOf, type RequestContext } from '../common/auth.guard.ts';
import { zodBody, ZodPipe } from '../common/zod.pipe.ts';
import { DbService } from '../db/db.service.ts';
import { ExcelExporter, type ExportColumn } from '../excel/exporter.ts';
import { EmployeesService } from './employees.service.ts';

// The same normalisers as the Excel import, so a form and a file accept exactly the same data.
const phone = z.string().transform((v, c) => normalizePhone(v) ?? (c.addIssue({ code: 'custom', message: 'invalid_phone' }), z.NEVER));
const email = z.string().transform((v, c) => normalizeEmail(v) ?? (c.addIssue({ code: 'custom', message: 'invalid_email' }), z.NEVER));
const nationalId = z.string().refine(isValidSaudiId, 'invalid_national_id');
const iban = z.string().transform((v, c) => normalizeSaudiIban(v) ?? (c.addIssue({ code: 'custom', message: 'invalid_iban' }), z.NEVER));

export const EmployeeBody = z.object({
  employeeNo: z.string().trim().min(1).max(50),
  fullNameAr: z.string().trim().min(2).max(200),
  fullNameEn: z.string().trim().max(200).nullish(),
  email: email.nullish(),
  phone: phone.nullish(),
  hireDate: z.string().date().nullish(),
  departmentId: z.string().uuid().nullish(),
  managerId: z.string().uuid().nullish(),
  nationalId: nationalId.nullish(),
  iban: iban.nullish(),
  salary: z.number().nonnegative().max(10_000_000).nullish(),
  ramadanReducedHours: z.boolean().optional(),
  assignments: z.array(z.object({
    branchId: z.string().uuid(), positionId: z.string().uuid().nullish(), isPrimary: z.boolean().optional(),
  })).max(20).optional(),
});

export const ListQuery = z.object({
  q: z.string().max(100).optional(),
  branchId: z.string().uuid().optional(),
  status: z.enum(['active', 'on_leave', 'terminated']).optional(),
  cursor: z.string().max(50).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const EXPORT_COLUMNS: ExportColumn[] = [
  { key: 'employee_no', ar: 'الرقم الوظيفي', en: 'Employee no.', width: 14 },
  { key: 'full_name_ar', ar: 'الاسم', en: 'Name (Arabic)', width: 28 },
  { key: 'full_name_en', ar: 'الاسم بالإنجليزي', en: 'Name (English)', width: 28 },
  { key: 'phone', ar: 'الجوال', en: 'Mobile', width: 16 },
  { key: 'email', ar: 'البريد', en: 'Email', width: 28 },
  { key: 'hire_date', ar: 'تاريخ التعيين', en: 'Hire date', width: 14, type: 'date' },
  { key: 'status', ar: 'الحالة', en: 'Status', width: 12 },
  { key: 'national_id', ar: 'رقم الهوية', en: 'National ID', width: 14, sensitive: true },
  { key: 'iban', ar: 'الآيبان', en: 'IBAN', width: 28, sensitive: true },
  { key: 'salary', ar: 'الراتب', en: 'Salary', width: 12, type: 'sar', sensitive: true },
];

@Controller('employees')
export class EmployeesController {
  constructor(private readonly employees: EmployeesService, private readonly exporter: ExcelExporter, private readonly db: DbService) {}

  @Get() @RequirePermission('employee.read')
  list(@Ctx() ctx: RequestContext, @Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    return this.employees.list(tenantOf(ctx), q);
  }

  /**
   * Same filters as the screen; never more rows than the user may see; logged in the audit trail.
   * POST, not GET: the optional file password must never appear in a URL (URLs end up in logs).
   */
  @Post('export') @HttpCode(200) @RequirePermission('employee.export')
  async export(@Ctx() ctx: RequestContext, @Body(zodBody(ListQuery.extend({
    lang: z.enum(['ar', 'en']).default('ar'),
    password: z.string().min(8).max(64).optional(),
  }))) q: z.infer<typeof ListQuery> & { lang: 'ar' | 'en'; password?: string }, @Res() res: FastifyReply) {
    const s = tenantOf(ctx);
    const rows: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {   // page through with the scoped query instead of a separate "export" query
      const page = await this.employees.list(s, { ...q, cursor, limit: 200 }, 'employee.export');
      rows.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && rows.length < 50_000);

    const includeSensitive = s.permissions.includes('*') || s.permissions.includes('employee.sensitive.read');
    const columns = EXPORT_COLUMNS.filter((c) => includeSensitive || !c.sensitive);
    const file = await this.exporter.workbook({ sheetName: q.lang === 'ar' ? 'الموظفون' : 'Employees', lang: q.lang, columns, rows, password: q.password });
    await this.db.withTenant({ tenantId: s.tenantId, userId: s.userId, ip: ctx.ip, requestId: ctx.requestId }, (tx) =>
      tx.query('SELECT app.audit_event($1, $2, NULL, $3)', ['export', 'employees', JSON.stringify({
        rows: rows.length, filters: { q: q.q, branchId: q.branchId, status: q.status }, sensitive: includeSensitive, encrypted: !!q.password,
      })]));
    const name = `employees-${new Date().toISOString().slice(0, 10)}.${file.ext}`;
    return res
      .header('content-type', file.contentType)
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('cache-control', 'no-store')
      .send(file.body);
  }

  @Get(':id') @RequirePermission('employee.read')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.employees.get(tenantOf(ctx), id);
  }

  @Post() @RequirePermission('employee.write')
  create(@Ctx() ctx: RequestContext, @Body(zodBody(EmployeeBody)) b: z.infer<typeof EmployeeBody>) {
    return this.employees.create(tenantOf(ctx), b, { ip: ctx.ip, requestId: ctx.requestId });
  }

  @Patch(':id') @RequirePermission('employee.write')
  update(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body(zodBody(EmployeeBody.partial())) b: Partial<z.infer<typeof EmployeeBody>>) {
    return this.employees.update(tenantOf(ctx), id, b, { ip: ctx.ip, requestId: ctx.requestId });
  }

  @Delete(':id') @HttpCode(204) @RequirePermission('employee.write')
  terminate(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.employees.terminate(tenantOf(ctx), id, { ip: ctx.ip, requestId: ctx.requestId });
  }
}
