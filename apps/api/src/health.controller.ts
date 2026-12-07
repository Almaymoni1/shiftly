import { Controller, Get } from '@nestjs/common';
import { Public } from './common/auth.guard.ts';
import { DbService } from './db/db.service.ts';

@Controller('health')
export class HealthController {
  constructor(private readonly db: DbService) {}
  @Public() @Get()
  async health() {
    await this.db.anonymous((tx) => tx.query('SELECT 1'));
    return { status: 'ok' };
  }
}
