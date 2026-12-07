// Background worker: same code and same database rules as the API, separate process.
// Deployed as its own container so a 50,000-row import never slows down clock-ins.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { WorkerModule } from './app.module.ts';
import { REDIS } from './auth/mfa-tickets.ts';
import { ImportProcessor } from './imports/import.processor.ts';
import type { ImportJob } from './imports/imports.service.ts';

async function main() {
  process.env.DB_STATEMENT_TIMEOUT_MS ??= '600000';
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const redis = app.get<Redis>(REDIS);
  const imports = app.get(ImportProcessor);
  const worker = new Worker<ImportJob>('imports', (job) => imports.handle(job.data), {
    connection: redis.duplicate(),
    concurrency: 2,
  });
  const stop = async () => { await worker.close(); await app.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main();
