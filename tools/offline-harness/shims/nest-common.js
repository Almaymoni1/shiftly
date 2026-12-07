// Stand-in for @nestjs/common: decorators are no-ops except SetMetadata, which stores metadata
// where our Reflector stand-in reads it — the same contract Nest's Reflector uses.
export const META = new WeakMap();
const noop = () => () => undefined;
export const Injectable = noop, Inject = noop, Module = noop, Controller = noop, Get = noop, Post = noop, Patch = noop,
  Delete = noop, HttpCode = noop, Body = noop, Query = noop, Param = noop, Req = noop, Res = noop;
export const SetMetadata = (key, value) => (target, _prop, descriptor) => {
  const fn = descriptor ? descriptor.value : target;
  const m = META.get(fn) ?? new Map(); m.set(key, value); META.set(fn, m);
  return descriptor;
};
export function createParamDecorator(fn) { const d = () => () => undefined; d.factory = fn; return d; }
export class HttpException extends Error {
  constructor(response, status) { super(typeof response === 'string' ? response : JSON.stringify(response)); this.response = response; this.status = status; }
  getStatus() { return this.status; } getResponse() { return this.response; }
}
const mk = (status) => class extends HttpException { constructor(r = {}) { super(r, status); } };
export const BadRequestException = mk(400), UnauthorizedException = mk(401), ForbiddenException = mk(403),
  NotFoundException = mk(404), ConflictException = mk(409), UnprocessableEntityException = mk(422);
export const HttpStatus = { CONFLICT: 409, TOO_MANY_REQUESTS: 429 };
export class Logger { constructor(c) { this.c = c; } log() {} warn() {} error(m) { if (process.env.SHOW_LOGS) console.error(`[${this.c}]`, m); } }
export class ParseUUIDPipe {} export class ParseIntPipe {}
