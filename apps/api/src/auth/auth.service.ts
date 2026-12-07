import { BadRequestException, ForbiddenException, Injectable, UnauthorizedException, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeEmail, normalizePhone } from '@shiftly/shared';
import { DbService, type Tx } from '../db/db.service.ts';
import { KeyService } from '../security/key.service.ts';
import { Argon2idHasher, PwnedPasswordsChecker, validateNewPassword } from '../security/passwords.ts';
import { MANAGER_IDLE_TIMEOUT_MINUTES, REFRESH_TTL_DAYS, TokenSigner, hashRefreshToken, newRefreshToken } from '../security/tokens.ts';
import { newTotpSecret, otpauthUri, verifyTotp } from '../security/totp.ts';
import { MfaTickets } from './mfa-tickets.ts';

export interface DeviceInfo { ip: string; userAgent: string; deviceId?: string | undefined; deviceLabel?: string | undefined; requestId: string }
export interface TokenPair { accessToken: string; refreshToken: string; tenantId: string | null; mfa: boolean }
export type LoginResult = TokenPair | { mfaRequired: true; ticket: string };

@Injectable()
export class AuthService {
  private readonly log = new Logger('auth');
  private readonly hasher = new Argon2idHasher();
  private readonly breach = new PwnedPasswordsChecker();

  constructor(
    private readonly db: DbService,
    private readonly signer: TokenSigner,
    private readonly keys: KeyService,
    private readonly tickets: MfaTickets,
  ) {}

  async register(input: { email?: string; phone?: string; password: string; locale?: 'ar' | 'en' }, device: DeviceInfo): Promise<TokenPair> {
    const email = input.email ? normalizeEmail(input.email) : null;
    const phone = input.phone ? normalizePhone(input.phone) : null;
    if (!email && !phone) throw new BadRequestException({ code: 'email_or_phone_required' });
    const pw = await validateNewPassword(input.password, { email: email ?? undefined }, this.breach);
    if (!pw.ok) throw new BadRequestException({ code: 'weak_password', problems: pw.problems });
    const hash = await this.hasher.hash(input.password);
    const userId = await this.db.anonymous(async (tx) => {
      try {
        const r = await tx.query<{ id: string }>('SELECT app.auth_register_user($1, $2, $3, $4) AS id', [email, phone, hash, input.locale ?? 'ar']);
        return r.rows[0]!.id;
      } catch (e) {
        // Same answer whether the email exists or not would be ideal for privacy; signup needs
        // to tell the user, so we return a generic conflict without saying which field.
        if ((e as { code?: string }).code === '23505') throw new HttpException({ code: 'account_exists' }, HttpStatus.CONFLICT);
        throw e;
      }
    }, device);
    return this.createSession(userId, null, null, randomUUID(), device);
  }

  async login(input: { login: string; password: string; tenantId?: string }, device: DeviceInfo): Promise<LoginResult> {
    const login = normalizeEmail(input.login) ?? normalizePhone(input.login) ?? input.login.trim();
    const user = await this.db.anonymous(async (tx) =>
      (await tx.query<{ id: string; password_hash: string | null; status: string; locked_until: Date | null }>(
        'SELECT * FROM app.auth_find_user($1)', [login])).rows[0], device);

    if (!user || !user.password_hash) {
      await this.hasher.verifyDummy(input.password);
      throw new UnauthorizedException({ code: 'invalid_credentials' });
    }
    if (user.locked_until && user.locked_until > new Date()) {
      throw new HttpException({ code: 'locked', until: user.locked_until.toISOString() }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const ok = user.status === 'active' && await this.hasher.verify(user.password_hash, input.password);
    if (!ok) {
      await this.recordLogin(user.id, false, device);
      throw new UnauthorizedException({ code: 'invalid_credentials' });
    }

    const hasMfa = await this.db.withUser(user.id, async (tx) =>
      (await tx.query('SELECT 1 FROM mfa_factors WHERE confirmed_at IS NOT NULL LIMIT 1')).rowCount! > 0);
    // With MFA, a correct password alone is NOT a successful sign-in: the failure counter is only
    // reset after the code is verified, so MFA guesses across many logins still lead to a lockout.
    if (!hasMfa) await this.recordLogin(user.id, true, device);
    const tenantId = await this.pickTenant(user.id, input.tenantId);
    if (hasMfa) {
      return { mfaRequired: true, ticket: await this.tickets.create({ userId: user.id, tenantId }) };
    }
    return this.createSession(user.id, tenantId, null, randomUUID(), device);
  }

  async verifyMfa(ticket: string, code: string, device: DeviceInfo): Promise<TokenPair> {
    const t = await this.tickets.consume(ticket);
    if (!t) throw new UnauthorizedException({ code: 'mfa_ticket_invalid' });
    const lockedUntil = await this.db.anonymous(async (tx) =>
      (await tx.query<{ v: Date | null }>('SELECT app.auth_lock_state($1) AS v', [t.userId])).rows[0]!.v, device);
    if (lockedUntil) throw new HttpException({ code: 'locked', until: lockedUntil.toISOString() }, HttpStatus.TOO_MANY_REQUESTS);
    const ok = await this.checkTotp(t.userId, code);
    if (!ok) {
      await this.recordLogin(t.userId, false, device);   // shares the progressive lockout with passwords
      await this.tickets.recordFailure(ticket, t);        // ticket survives a few typos, then dies
      throw new UnauthorizedException({ code: 'mfa_invalid' });
    }
    await this.recordLogin(t.userId, true, device);
    return this.createSession(t.userId, t.tenantId, new Date(), randomUUID(), device);
  }

  async startTotpSetup(userId: string, account: string | null, sessionHasMfa: boolean): Promise<{ otpauthUri: string; secret: string }> {
    // Adding another authenticator to an account that already has one requires an MFA session;
    // otherwise a stolen password + access token could enrol the attacker's own device.
    const hasConfirmed = await this.db.withUser(userId, async (tx) =>
      (await tx.query("SELECT 1 FROM mfa_factors WHERE confirmed_at IS NOT NULL LIMIT 1")).rowCount! > 0);
    if (hasConfirmed && !sessionHasMfa) throw new ForbiddenException({ code: 'mfa_required' });
    // Idempotent for 10 minutes: a page reload, a double effect or a retried request returns the SAME
    // key the user may already have scanned, instead of silently replacing it with a new one.
    const cipher = this.keys.forUser(userId);
    const secret = await this.db.withUser(userId, async (tx) => {
      const pending = (await tx.query<{ secret_enc: Buffer }>(
        `SELECT secret_enc FROM mfa_factors WHERE type = 'totp' AND confirmed_at IS NULL
           AND created_at > now() - interval '10 minutes' ORDER BY created_at DESC LIMIT 1`)).rows[0];
      if (pending) {
        try { return Buffer.from(cipher.decrypt('totp_secret', pending.secret_enc), 'base64'); } catch { /* replace below */ }
      }
      const fresh = newTotpSecret();
      await tx.query("DELETE FROM mfa_factors WHERE type = 'totp' AND confirmed_at IS NULL");
      await tx.query("INSERT INTO mfa_factors (user_id, type, secret_enc, label) VALUES ($1, 'totp', $2, 'Authenticator')",
        [userId, cipher.encrypt('totp_secret', fresh.toString('base64'))]);
      return fresh;
    });
    // Label shown in the authenticator app: the user's email (or mobile), never an internal id.
    const label = account ?? await this.db.withUser(userId, async (tx) =>
      (await tx.query<{ l: string }>('SELECT coalesce(email::text, phone) AS l FROM users WHERE id = $1', [userId])).rows[0]?.l ?? 'Shiftly');
    const uri = otpauthUri(secret, label);
    return { otpauthUri: uri, secret: new URL(uri).searchParams.get('secret')! };
  }

  /** Confirming the first factor upgrades the current session to MFA. */
  async confirmTotpSetup(userId: string, sessionId: string, code: string, device: DeviceInfo): Promise<TokenPair> {
    const confirmed = await this.db.withUser(userId, async (tx) => {
      const f = (await tx.query<{ id: string; secret_enc: Buffer }>(
        "SELECT id, secret_enc FROM mfa_factors WHERE type = 'totp' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT 1")).rows[0];
      if (!f) return false;
      const secret = Buffer.from(this.keys.forUser(userId).decrypt('totp_secret', f.secret_enc), 'base64');
      const r = verifyTotp(secret, code);
      if (!r.ok) return false;
      await tx.query('UPDATE mfa_factors SET confirmed_at = now(), last_used_at = to_timestamp($2 * 30) WHERE id = $1', [f.id, r.step]);
      return true;
    }, device);
    if (!confirmed) throw new BadRequestException({ code: 'mfa_invalid' });
    const old = await this.revokeSession(userId, sessionId, 'mfa_upgraded');
    return this.createSession(userId, old?.tenant_id ?? null, new Date(), old?.family_id ?? randomUUID(), device);
  }

  async refresh(refreshToken: string, device: DeviceInfo): Promise<TokenPair> {
    const hash = hashRefreshToken(refreshToken);
    const s = await this.db.anonymous(async (tx) =>
      (await tx.query<{ id: string; user_id: string; tenant_id: string | null; family_id: string; mfa_at: Date | null; expires_at: Date; revoked_at: Date | null; created_at: Date; device_id: string | null }>(
        'SELECT * FROM app.auth_find_session($1)', [hash])).rows[0], device);
    if (!s) throw new UnauthorizedException({ code: 'invalid_refresh' });
    if (s.revoked_at) {
      // A rotated token came back: someone else has a copy. Kill every session in the family.
      await this.db.anonymous((tx) => tx.query('SELECT app.auth_revoke_family($1, $2)', [s.family_id, 'refresh_reuse']), device);
      throw new UnauthorizedException({ code: 'refresh_reused' });
    }
    if (s.expires_at < new Date()) throw new UnauthorizedException({ code: 'refresh_expired' });
    // Web sessions end after 30 idle minutes (every active tab refreshes at least every 10).
    // Mobile sessions (device id present) are protected by the device lock / biometrics instead.
    if (!s.device_id && Date.now() - s.created_at.getTime() > MANAGER_IDLE_TIMEOUT_MINUTES * 60_000) {
      await this.revokeSession(s.user_id, s.id, 'idle_timeout');
      throw new UnauthorizedException({ code: 'idle_timeout' });
    }
    // The revoke is the atomic step (UPDATE … WHERE revoked_at IS NULL). If a parallel request with
    // the same token got there first, this one is a reuse — handle it exactly like theft.
    const won = await this.revokeSession(s.user_id, s.id, 'rotated');
    if (!won) {
      await this.db.anonymous((tx) => tx.query('SELECT app.auth_revoke_family($1, $2)', [s.family_id, 'refresh_race']), device);
      throw new UnauthorizedException({ code: 'refresh_reused' });
    }
    return this.createSession(s.user_id, s.tenant_id, s.mfa_at, s.family_id, device);
  }

  async switchTenant(userId: string, sessionId: string, tenantId: string, device: DeviceInfo): Promise<TokenPair> {
    // Check membership BEFORE revoking the current session (a refused switch must not log you out).
    if (await this.pickTenant(userId, tenantId) !== tenantId) throw new ForbiddenException({ code: 'not_a_member' });
    const old = await this.revokeSession(userId, sessionId, 'switched_tenant');
    if (!old) throw new UnauthorizedException({ code: 'session_revoked' });
    return this.createSession(userId, tenantId, old.mfa_at, old.family_id, device);
  }

  async logout(userId: string, sessionId: string) {
    await this.revokeSession(userId, sessionId, 'logout');
  }

  listSessions(userId: string) {
    return this.db.withUser(userId, async (tx) => (await tx.query(
      `SELECT id, device_label, ip, user_agent, created_at, last_seen_at, tenant_id
         FROM sessions WHERE revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC`)).rows);
  }

  async revokeOther(userId: string, sessionId: string) {
    const r = await this.revokeSession(userId, sessionId, 'revoked_by_user');
    if (!r) throw new ForbiddenException({ code: 'not_found' });
  }

  // ---------------------------------------------------------------------------

  private async pickTenant(userId: string, requested?: string): Promise<string | null> {
    const ms = await this.db.withUser(userId, async (tx) =>
      (await tx.query<{ tenant_id: string; status: string }>('SELECT tenant_id, status FROM app.my_memberships()')).rows
        .filter((m) => m.status === 'active'));
    if (requested) return ms.some((m) => m.tenant_id === requested) ? requested : null;
    return ms.length === 1 ? ms[0]!.tenant_id : null;   // several companies → the app shows the switcher
  }

  private recordLogin(userId: string, success: boolean, device: DeviceInfo) {
    return this.db.anonymous((tx) => tx.query('SELECT app.auth_record_login($1, $2)', [userId, success]), device);
  }

  private async checkTotp(userId: string, code: string): Promise<boolean> {
    return this.db.withUser(userId, async (tx) => {
      const factors = (await tx.query<{ id: string; secret_enc: Buffer; last_used_at: Date | null }>(
        "SELECT id, secret_enc, last_used_at FROM mfa_factors WHERE type = 'totp' AND confirmed_at IS NOT NULL")).rows;
      for (const f of factors) {
        let secret: Buffer;
        try {
          secret = Buffer.from(this.keys.forUser(userId).decrypt('totp_secret', f.secret_enc), 'base64');
        } catch {
          // A damaged or old-key factor must not lock the user out of their other factors.
          this.log.warn(`mfa factor ${f.id} could not be decrypted; skipped`);
          continue;
        }
        const lastStep = f.last_used_at ? Math.floor(f.last_used_at.getTime() / 30_000) : null;
        const r = verifyTotp(secret, code, { lastUsedStep: lastStep });
        if (r.ok) {
          // Claim the time step atomically: of two parallel logins with the same code, the second
          // UPDATE waits for the first, re-checks the condition, matches nothing, and is refused.
          const claimed = await tx.query(
            `UPDATE mfa_factors SET last_used_at = to_timestamp($2 * 30)
              WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < to_timestamp($2 * 30))`, [f.id, r.step]);
          if (claimed.rowCount === 1) return true;
        }
      }
      return false;
    });
  }

  private async revokeSession(userId: string, sessionId: string, reason: string) {
    return this.db.withUser(userId, async (tx) => (await tx.query<{ tenant_id: string | null; family_id: string; mfa_at: Date | null }>(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING tenant_id, family_id, mfa_at`,
      [sessionId, reason])).rows[0]);
  }

  private async createSession(userId: string, tenantId: string | null, mfaAt: Date | null, familyId: string, d: DeviceInfo): Promise<TokenPair> {
    const { token, hash } = newRefreshToken();
    const sessionId = await this.db.withUser(userId, async (tx: Tx) => (await tx.query<{ id: string }>(
      `SELECT app.auth_create_session($1, $2, $3, $4, $5, $6, $7, $8::inet, $9, $10::interval) AS id`,
      [userId, tenantId, hash, familyId, mfaAt, d.deviceLabel ?? null, d.deviceId ?? null, d.ip || null, d.userAgent.slice(0, 300), `${REFRESH_TTL_DAYS} days`],
    )).rows[0]!.id, d);
    const mfa = mfaAt != null;
    return { accessToken: this.signer.issue({ sub: userId, tid: tenantId, sid: sessionId, mfa }), refreshToken: token, tenantId, mfa };
  }
}

export const randomTicket = () => randomBytes(32).toString('base64url');
