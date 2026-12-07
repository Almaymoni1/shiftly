import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { UPLOAD_LIMITS, type EmployeeField } from '@shiftly/shared';
import { Ctx, RequirePermission, tenantOf, type RequestContext } from '../common/auth.guard.ts';
import { zodBody, ZodPipe } from '../common/zod.pipe.ts';
import { ImportsService } from './imports.service.ts';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const FIELD = z.enum(['employee_no', 'full_name_ar', 'full_name_en', 'email', 'phone', 'national_id', 'iban', 'hire_date',
  'branch_code', 'position', 'department', 'salary', 'manager_no']);
// partialRecord: in zod 4, z.record(enum, …) requires EVERY key — an inline fix sends only one.
export const EditRowBody = z.partialRecord(FIELD, z.union([z.string().max(300), z.number(), z.null()]));
export const MappingBody = z.record(z.string().regex(/^\d+$/), FIELD.nullable());

@Controller('imports')
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  @Get('templates/employees.xlsx') @RequirePermission('employee.import')
  async template(@Ctx() ctx: RequestContext, @Query('lang') lang: string, @Res() res: FastifyReply) {
    const l = lang === 'en' ? 'en' : 'ar';
    const buf = await this.imports.template(tenantOf(ctx), l);
    return res.header('content-type', XLSX_TYPE)
      .header('content-disposition', `attachment; filename="${l === 'ar' ? 'employees-template-ar' : 'employees-template-en'}.xlsx"`)
      .send(buf);
  }

  @Post('employees') @RequirePermission('employee.import')
  async upload(@Ctx() ctx: RequestContext, @Req() req: FastifyRequest) {
    const file = await req.file({ limits: { fileSize: UPLOAD_LIMITS.maxBytes, files: 1 } });
    if (!file) throw new BadRequestException({ code: 'no_file' });
    const buffer = await file.toBuffer();   // throws past the size limit
    return this.imports.upload(tenantOf(ctx), { buffer, filename: file.filename }, { ip: ctx.ip, requestId: ctx.requestId });
  }

  @Get(':id') @RequirePermission('employee.import')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string,
      @Query(new ZodPipe(z.object({ status: z.enum(['ok', 'warning', 'error']).optional(), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(100) })))
      q: { status?: 'ok' | 'warning' | 'error'; offset: number; limit: number }) {
    return this.imports.get(tenantOf(ctx), id, q);
  }

  @Patch(':id/mapping') @RequirePermission('employee.import')
  mapping(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body(zodBody(MappingBody)) m: Record<string, EmployeeField | null>) {
    return this.imports.setMapping(tenantOf(ctx), id, m);
  }

  @Patch(':id/rows/:row') @RequirePermission('employee.import')
  editRow(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Param('row', ParseIntPipe) row: number,
          @Body(zodBody(EditRowBody)) patch: Partial<Record<EmployeeField, string | number | null>>) {
    return this.imports.editRow(tenantOf(ctx), id, row, patch);
  }

  @Post(':id/commit') @RequirePermission('employee.import')
  commit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string,
         @Body(zodBody(z.object({ matchKey: z.enum(['employee_no', 'email', 'phone']).default('employee_no'), duplicateMode: z.enum(['update', 'skip', 'create']).default('update') })))
         b: { matchKey: 'employee_no' | 'email' | 'phone'; duplicateMode: 'update' | 'skip' | 'create' }) {
    return this.imports.commit(tenantOf(ctx), id, b, { ip: ctx.ip, requestId: ctx.requestId });
  }

  @Post(':id/rollback') @RequirePermission('employee.import')
  rollback(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body(zodBody(z.object({ force: z.boolean().default(false) }))) b: { force: boolean }) {
    return this.imports.rollback(tenantOf(ctx), id, b.force, { ip: ctx.ip, requestId: ctx.requestId });
  }

  @Get(':id/errors.xlsx') @RequirePermission('employee.import')
  async errors(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Query('lang') lang: string, @Res() res: FastifyReply) {
    const buf = await this.imports.errorFile(tenantOf(ctx), id, lang === 'en' ? 'en' : 'ar');
    return res.header('content-type', XLSX_TYPE).header('content-disposition', 'attachment; filename="rejected-rows.xlsx"').header('cache-control', 'no-store').send(buf);
  }
}
