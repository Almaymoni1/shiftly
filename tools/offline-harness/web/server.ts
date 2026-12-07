// Test server: the REAL controllers + guard + services on the REAL database, behind a tiny
// node:http router standing in for NestJS/Fastify. Also serves the browser bundle.
// API requests are recognised by the x-client header the api-client always sends.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../../shiftly/apps/api/src/config.ts';
import { DbService } from '../../shiftly/apps/api/src/db/db.service.ts';
import { KeyService } from '../../shiftly/apps/api/src/security/key.service.ts';
import { TokenSigner } from '../../shiftly/apps/api/src/security/tokens.ts';
import { AuthService } from '../../shiftly/apps/api/src/auth/auth.service.ts';
import { MfaTickets } from '../../shiftly/apps/api/src/auth/mfa-tickets.ts';
import { AuthGuard } from '../../shiftly/apps/api/src/common/auth.guard.ts';
import { AuthController } from '../../shiftly/apps/api/src/auth/auth.controller.ts';
import { TenantsController } from '../../shiftly/apps/api/src/tenants/tenants.controller.ts';
import { EmployeesController } from '../../shiftly/apps/api/src/employees/employees.controller.ts';
import { EmployeesService } from '../../shiftly/apps/api/src/employees/employees.service.ts';
import { ExcelExporter } from '../../shiftly/apps/api/src/excel/exporter.ts';
import { ImportsController } from '../../shiftly/apps/api/src/imports/imports.controller.ts';
import { ImportsService, type ImportJob } from '../../shiftly/apps/api/src/imports/imports.service.ts';
import { ImportProcessor } from '../../shiftly/apps/api/src/imports/import.processor.ts';
import { MalwareScanner } from '../../shiftly/apps/api/src/imports/malware-scanner.ts';
import { StorageService } from '../../shiftly/apps/api/src/storage/storage.service.ts';
import { Reflector } from '@nestjs/core';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';

process.chdir('/tmp/harness-run');
const config = loadConfig({
  NODE_ENV: 'test', DATABASE_URL_APP: 'postgresql://app_user@localhost/shiftly_test?host=/tmp/pg&port=55432',
  REDIS_URL: 'redis://x', WEB_ORIGIN: 'http://localhost:3100', JWT_ISSUER: 'shiftly-test',
  DEV_KEK_BASE64: process.env.DEV_KEK_BASE64 ?? randomBytes(32).toString('base64'),
});
const db = new DbService(config), keys = new KeyService(config), signer = TokenSigner.ephemeral('shiftly-test');
const auth = new AuthService(db, signer, keys, new MfaTickets(new Redis() as never));
const guard = new AuthGuard(new Reflector() as never, db, signer, config);
const queue = new Queue('imports') as unknown as { jobs: Array<{ data: ImportJob }> };
const storage = new StorageService(config);
const imports = new ImportsService(db, storage, new MalwareScanner(config), queue as never);
const processor = new ImportProcessor(db, storage, keys, imports);
const C = {
  auth: new AuthController(auth), tenants: new TenantsController(db),
  employees: new EmployeesController(new EmployeesService(db, keys), new ExcelExporter(), db), imports: new ImportsController(imports),
};

/** Drain queued jobs right away, like the worker would within a second. */
async function work() { while (queue.jobs.length) await processor.handle(queue.jobs.shift()!.data); }

function multipartFile(body: Buffer, type: string) {
  const boundary = '--' + /boundary=(.+)$/.exec(type)![1];
  const start = body.indexOf('\r\n\r\n') + 4;
  const head = body.subarray(0, start).toString('utf8');
  const end = body.indexOf(Buffer.from('\r\n' + boundary), start);
  return { filename: /filename="([^"]*)"/.exec(head)?.[1] ?? 'upload', toBuffer: async () => body.subarray(start, end) };
}

type Route = [string, RegExp, Function | null, string, (req: any, res: any, m: RegExpExecArray, ctx: any, body: any) => Promise<unknown>];
const routes: Route[] = [
  ['POST', /^\/auth\/login$/, null, '', (q, r, _m, _c, b) => C.auth.login(b, q, r)],
  ['POST', /^\/auth\/mfa\/verify$/, null, '', (q, r, _m, _c, b) => C.auth.verifyMfa(b, q, r)],
  ['POST', /^\/auth\/refresh$/, null, '', (q, r, _m, _c, b) => C.auth.refresh(b, q, r)],
  ['POST', /^\/auth\/logout$/, AuthController, 'logout', (_q, r, _m, c) => C.auth.logout(c, r)],
  ['POST', /^\/auth\/mfa\/totp\/setup$/, AuthController, 'setupTotp', (q, _r, _m, c) => C.auth.setupTotp(c, q)],
  ['POST', /^\/auth\/mfa\/totp\/confirm$/, AuthController, 'confirmTotp', (q, r, _m, c, b) => C.auth.confirmTotp(c, b, q, r)],
  ['POST', /^\/auth\/switch-tenant$/, AuthController, 'switchTenant', (q, r, _m, c, b) => C.auth.switchTenant(c, b, q, r)],
  ['GET', /^\/me\/companies$/, TenantsController, 'companies', (_q, _r, _m, c) => C.tenants.companies(c)],
  ['GET', /^\/employees$/, EmployeesController, 'list', (q, _r, _m, c) => C.employees.list(c, { ...q.query, limit: Number(q.query.limit ?? 50) })],
  ['POST', /^\/imports\/employees$/, ImportsController, 'upload', async (q, _r, _m, c) => { const out = await C.imports.upload(c, q); await work(); return out; }],
  ['GET', /^\/imports\/([0-9a-f-]{36})$/, ImportsController, 'get', (q, _r, m, c) => C.imports.get(c, m[1]!, { status: q.query.status, offset: Number(q.query.offset ?? 0), limit: Number(q.query.limit ?? 100) })],
  ['PATCH', /^\/imports\/([0-9a-f-]{36})\/rows\/(\d+)$/, ImportsController, 'editRow', (_q, _r, m, c, b) => C.imports.editRow(c, m[1]!, Number(m[2]), b)],
  ['POST', /^\/imports\/([0-9a-f-]{36})\/commit$/, ImportsController, 'commit', async (_q, _r, m, c, b) => { const out = await C.imports.commit(c, m[1]!, b); await work(); return out; }],
  ['POST', /^\/imports\/([0-9a-f-]{36})\/rollback$/, ImportsController, 'rollback', (_q, _r, m, c, b) => C.imports.rollback(c, m[1]!, b)],
];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shiftly</title><link rel="stylesheet" href="/app.css"></head><body class="min-h-screen font-sans antialiased"><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;

http.createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  if (!req.headers['x-client']) {   // browser navigation / assets
    if (url.pathname === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync('/tmp/webdist/app.js'));
    if (url.pathname === '/app.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(readFileSync('/tmp/web.css'));
    if (url.pathname.endsWith('.map')) return res.writeHead(200).end(readFileSync('/tmp/webdist/app.js.map'));
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  }
  const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const cookies = Object.fromEntries((req.headers.cookie ?? '').split('; ').filter(Boolean).map((c) => c.split('=')));
  let code = 200;
  const reply = {
    setCookie: (k: string, v: string, o: { path: string; maxAge: number }) => { headers['set-cookie'] = `${k}=${v}; Path=${o.path}; Max-Age=${o.maxAge}; HttpOnly; Secure; SameSite=Strict`; },
    clearCookie: (k: string, o: { path: string }) => { headers['set-cookie'] = `${k}=; Path=${o.path}; Max-Age=0`; },
    status: (c: number) => { code = c; return reply; }, send: (b: unknown) => b, header: () => reply,
  };
  const fReq = {
    headers: req.headers, ip: '127.0.0.1', cookies, query: Object.fromEntries(url.searchParams),
    file: async () => multipartFile(raw, String(req.headers['content-type'])),
  };
  try {
    if (!route) { code = 404; return res.writeHead(404, headers).end('{"code":"no_route"}'); }
    const [, , cls, method, handler] = route;
    let ctx;
    if (cls) {
      const ec = { getHandler: () => (cls.prototype as Record<string, Function>)[method], getClass: () => cls, switchToHttp: () => ({ getRequest: () => fReq }) };
      await guard.canActivate(ec as never);
      ctx = (fReq as Record<string, unknown>).shiftly;
    }
    const isJson = String(req.headers['content-type'] ?? '').includes('json');
    const out = await handler(fReq, reply, route[1].exec(url.pathname)!, ctx, isJson && raw.length ? JSON.parse(raw.toString('utf8')) : {});
    if (out === undefined) return res.writeHead(code === 200 ? 204 : code, headers).end();
    res.writeHead(code, headers).end(JSON.stringify(out));
  } catch (e) {
    const err = e as { status?: number; response?: unknown; message: string };
    if (!err.status) console.error(e);
    res.writeHead(err.status ?? 500, headers).end(JSON.stringify(err.response ?? { code: 'error', message: err.message }));
  }
}).listen(3100, () => console.log('test server on http://localhost:3100'));
