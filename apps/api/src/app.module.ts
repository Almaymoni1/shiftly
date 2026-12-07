import { Module, type Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { CONFIG, loadConfig, type AppConfig } from './config.ts';
import { DbService } from './db/db.service.ts';
import { AuthGuard } from './common/auth.guard.ts';
import { TokenSigner } from './security/tokens.ts';
import { KeyService } from './security/key.service.ts';
import { AuthController } from './auth/auth.controller.ts';
import { AuthService } from './auth/auth.service.ts';
import { MfaTickets, REDIS } from './auth/mfa-tickets.ts';
import { TenantsController } from './tenants/tenants.controller.ts';
import { BranchesController } from './branches/branches.controller.ts';
import { EmployeesController } from './employees/employees.controller.ts';
import { EmployeesService } from './employees/employees.service.ts';
import { ExcelExporter } from './excel/exporter.ts';
import { ImportsController } from './imports/imports.controller.ts';
import { ImportsService, IMPORT_QUEUE } from './imports/imports.service.ts';
import { ImportProcessor } from './imports/import.processor.ts';
import { MalwareScanner } from './imports/malware-scanner.ts';
import { StorageService } from './storage/storage.service.ts';
import { AuditController } from './audit/audit.controller.ts';
import { HealthController } from './health.controller.ts';

/** Providers shared by the HTTP app and the worker. */
export const coreProviders: Provider[] = [
  { provide: CONFIG, useFactory: () => loadConfig() },
  { provide: REDIS, inject: [CONFIG], useFactory: (c: AppConfig) => new Redis(c.REDIS_URL, { maxRetriesPerRequest: null }) },
  { provide: IMPORT_QUEUE, inject: [REDIS], useFactory: (r: Redis) => new Queue('imports', { connection: r }) },
  {
    provide: TokenSigner, inject: [CONFIG],
    useFactory: (c: AppConfig) => (c.JWT_PRIVATE_KEY_PEM ? TokenSigner.fromPem(c.JWT_PRIVATE_KEY_PEM, c.JWT_KID, c.JWT_ISSUER) : TokenSigner.ephemeral(c.JWT_ISSUER)),
  },
  DbService, KeyService, StorageService, MalwareScanner, ImportsService, EmployeesService, ExcelExporter,
];

@Module({
  imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 300 }])],
  controllers: [HealthController, AuthController, TenantsController, BranchesController, EmployeesController, ImportsController, AuditController],
  providers: [
    ...coreProviders, AuthService, MfaTickets,
    { provide: APP_GUARD, useClass: ThrottlerGuard },   // rate limit first…
    { provide: APP_GUARD, useClass: AuthGuard },        // …then authentication and permissions
  ],
})
export class AppModule {}

@Module({ providers: [...coreProviders, ImportProcessor] })
export class WorkerModule {}
