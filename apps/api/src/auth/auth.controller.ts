import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Ctx, NoTenant, Public, type RequestContext } from '../common/auth.guard.ts';
import { zodBody } from '../common/zod.pipe.ts';
import { AuthService, type DeviceInfo, type TokenPair } from './auth.service.ts';

export const RegisterBody = z.object({
  email: z.string().max(254).optional(),
  phone: z.string().max(32).optional(),
  password: z.string().min(1).max(256),
  locale: z.enum(['ar', 'en']).optional(),
});
export const LoginBody = z.object({ login: z.string().min(3).max(254), password: z.string().min(1).max(256), tenantId: z.string().uuid().optional() });
export const MfaBody = z.object({ ticket: z.string().min(20).max(200), code: z.string().min(6).max(10) });
const CodeBody = z.object({ code: z.string().min(6).max(10) });
export const RefreshBody = z.object({ refreshToken: z.string().min(20).max(200).optional() });
const SwitchBody = z.object({ tenantId: z.string().uuid() });

const REFRESH_COOKIE = 'sl_rt';

function device(req: FastifyRequest): DeviceInfo {
  return {
    ip: req.ip,
    userAgent: String(req.headers['user-agent'] ?? ''),
    deviceId: req.headers['x-device-id'] ? String(req.headers['x-device-id']).slice(0, 100) : undefined,
    deviceLabel: req.headers['x-device-label'] ? String(req.headers['x-device-label']).slice(0, 100) : undefined,
    requestId: String((req as unknown as { requestId?: string }).requestId ?? ''),
  };
}

/**
 * Web: refresh token goes in an HttpOnly cookie the page script can't read; body omits it.
 * Mobile (x-client: mobile): token is returned in the body and stored in Keychain/Keystore.
 */
function deliver(req: FastifyRequest, res: FastifyReply, pair: TokenPair) {
  if (req.headers['x-client'] === 'mobile') return pair;
  res.setCookie(REFRESH_COOKIE, pair.refreshToken, {
    httpOnly: true, secure: true, sameSite: 'strict', path: '/auth', maxAge: 30 * 86400,
  });
  return { accessToken: pair.accessToken, tenantId: pair.tenantId, mfa: pair.mfa };
}

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Post('register') @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async register(@Body(zodBody(RegisterBody)) b: z.infer<typeof RegisterBody>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply) {
    return deliver(req, res, await this.auth.register(b, device(req)));
  }

  @Public() @Post('login') @HttpCode(200) @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async login(@Body(zodBody(LoginBody)) b: z.infer<typeof LoginBody>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply) {
    const r = await this.auth.login(b, device(req));
    return 'mfaRequired' in r ? r : deliver(req, res, r);
  }

  @Public() @Post('mfa/verify') @HttpCode(200) @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async verifyMfa(@Body(zodBody(MfaBody)) b: z.infer<typeof MfaBody>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply) {
    return deliver(req, res, await this.auth.verifyMfa(b.ticket, b.code, device(req)));
  }

  @Public() @Post('refresh') @HttpCode(200) @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async refresh(@Body(zodBody(RefreshBody)) b: z.infer<typeof RefreshBody>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply) {
    const token = b.refreshToken ?? (req.cookies?.[REFRESH_COOKIE] as string | undefined);
    if (!token) return res.status(401).send({ code: 'no_refresh' });
    return deliver(req, res, await this.auth.refresh(token, device(req)));
  }

  @NoTenant() @Post('mfa/totp/setup')
  setupTotp(@Ctx() ctx: RequestContext, @Req() req: FastifyRequest) {
    return this.auth.startTotpSetup(ctx.userId, null, ctx.mfa);
  }

  @NoTenant() @Post('mfa/totp/confirm') @HttpCode(200)
  async confirmTotp(@Ctx() ctx: RequestContext, @Body(zodBody(CodeBody)) b: z.infer<typeof CodeBody>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply) {
    return deliver(req, res, await this.auth.confirmTotpSetup(ctx.userId, ctx.sessionId, b.code, device(req)));
  }

  @NoTenant() @Post('switch-tenant') @HttpCode(200)
  async switchTenant(@Ctx() ctx: RequestContext, @Body(zodBody(SwitchBody)) b: z.infer<typeof SwitchBody>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply) {
    return deliver(req, res, await this.auth.switchTenant(ctx.userId, ctx.sessionId, b.tenantId, device(req)));
  }

  @NoTenant() @Post('logout') @HttpCode(204)
  async logout(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: FastifyReply) {
    await this.auth.logout(ctx.userId, ctx.sessionId);
    res.clearCookie(REFRESH_COOKIE, { path: '/auth' });
  }

  @NoTenant() @Get('sessions')
  sessions(@Ctx() ctx: RequestContext) {
    return this.auth.listSessions(ctx.userId);
  }

  @NoTenant() @Delete('sessions/:id') @HttpCode(204)
  revoke(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.auth.revokeOther(ctx.userId, id);
  }
}
