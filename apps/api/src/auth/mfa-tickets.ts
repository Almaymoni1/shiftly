// Short-lived "password OK, now enter your code" tickets, kept in Redis (5 minutes, 5 attempts).
import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';

export const REDIS = Symbol('REDIS');
const TTL_SECONDS = 300;
const MAX_ATTEMPTS = 5;

interface Ticket { userId: string; tenantId: string | null; attempts: number }

@Injectable()
export class MfaTickets {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  private key(ticket: string) {
    return `mfa:ticket:${createHash('sha256').update(ticket).digest('hex')}`;   // the raw ticket is never stored
  }

  async create(t: Omit<Ticket, 'attempts'>): Promise<string> {
    const ticket = randomBytes(32).toString('base64url');
    await this.redis.set(this.key(ticket), JSON.stringify({ ...t, attempts: 0 }), 'EX', TTL_SECONDS);
    return ticket;
  }

  /** Atomically read-and-delete, so two parallel submissions can't both succeed. */
  async consume(ticket: string): Promise<Ticket | null> {
    const raw = await this.redis.getdel(this.key(ticket));
    return raw ? (JSON.parse(raw) as Ticket) : null;
  }

  async recordFailure(ticket: string, t: Ticket): Promise<void> {
    if (t.attempts + 1 >= MAX_ATTEMPTS) return;   // dropped: user must sign in again
    await this.redis.set(this.key(ticket), JSON.stringify({ ...t, attempts: t.attempts + 1 }), 'EX', TTL_SECONDS);
  }
}
