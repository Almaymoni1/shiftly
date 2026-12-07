import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiError, type TokenStore } from '../src/index.ts';

function memoryStore(access: string | null, refresh: string | null): TokenStore & { a: string | null; r: string | null } {
  const s = { a: access, r: refresh,
    getAccess: () => s.a, setAccess: (t: string | null) => { s.a = t; },
    getRefresh: () => s.r, setRefresh: (t: string | null) => { s.r = t; } };
  return s;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('five parallel 401s trigger exactly one refresh, then all retry with the new token', async () => {
  const store = memoryStore('old', 'rt-1');
  let refreshCalls = 0;
  const seen: string[] = [];
  const fake: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/auth/refresh')) {
      refreshCalls++;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(JSON.parse(String(init!.body)).refreshToken, 'rt-1');
      return json(200, { accessToken: 'new', refreshToken: 'rt-2' });
    }
    const auth = (init!.headers as Record<string, string>).authorization;
    seen.push(auth!);
    return auth === 'Bearer new' ? json(200, { items: [], nextCursor: null }) : json(401, { code: 'expired' });
  };
  const c = new ApiClient({ baseUrl: 'https://api.test', tokens: store, client: 'mobile', fetch: fake });
  const results = await Promise.all(Array.from({ length: 5 }, () => c.employees.list()));
  assert.equal(refreshCalls, 1);
  assert.equal(results.length, 5);
  assert.equal(store.a, 'new');
  assert.equal(store.r, 'rt-2', 'rotated refresh token stored');
});

test('failed refresh clears tokens and signals sign-out', async () => {
  const store = memoryStore('old', 'rt-1');
  let signedOut = false;
  const fake: typeof fetch = async (url) => (String(url).endsWith('/auth/refresh') ? json(401, { code: 'refresh_reused' }) : json(401, { code: 'expired' }));
  const c = new ApiClient({ baseUrl: 'https://api.test', tokens: store, client: 'mobile', fetch: fake, onSignedOut: () => { signedOut = true; } });
  await assert.rejects(c.employees.list(), (e: unknown) => e instanceof ApiError && e.status === 401);
  assert.equal(signedOut, true);
  assert.equal(store.a, null);
  assert.equal(store.r, null);
});

test('errors carry the API code; web sends cookies, mobile does not', async () => {
  const calls: RequestInit[] = [];
  const fake: typeof fetch = async (_u, init) => { calls.push(init!); return json(409, { code: 'duplicate', field: 'email' }); };
  const web = new ApiClient({ baseUrl: 'x', tokens: memoryStore('a', null), client: 'web', fetch: fake });
  await assert.rejects(web.employees.create({}), (e: unknown) => e instanceof ApiError && e.code === 'duplicate');
  assert.equal(calls[0]!.credentials, 'include');
  const mobile = new ApiClient({ baseUrl: 'x', tokens: memoryStore('a', null), client: 'mobile', fetch: fake });
  await assert.rejects(mobile.employees.create({}));
  assert.equal(calls[1]!.credentials, 'omit');
});

test('export password travels in the body, never in the URL', async () => {
  let url = '', body = '';
  const fake: typeof fetch = async (u, init) => { url = String(u); body = String(init!.body); return new Response('x', { status: 200, headers: { 'content-type': 'application/zip' } }); };
  const c = new ApiClient({ baseUrl: 'https://api.test', tokens: memoryStore('a', null), client: 'web', fetch: fake });
  await c.employees.export({ q: 'سارة', password: 'Secret-Pass-1' });
  assert.ok(!url.includes('Secret'), url);
  assert.ok(body.includes('Secret-Pass-1'));
});

test('the default fetch is called unbound-safe (browsers reject window.fetch called as a method)', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = function (this: unknown, ..._a: unknown[]) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return Promise.resolve(json(200, { items: [], nextCursor: null }));
  } as typeof fetch;
  try {
    const c = new ApiClient({ baseUrl: 'https://api.test', tokens: memoryStore('a', null), client: 'web' });
    assert.deepEqual(await c.employees.list(), { items: [], nextCursor: null });
  } finally { globalThis.fetch = original; }
});

test('mfa_required and choose_company are routed to the app, not shown as errors only', async () => {
  const seen: string[] = [];
  const fake: typeof fetch = async (u) => json(403, { code: String(u).includes('companies') ? 'choose_company' : 'mfa_required' });
  const c = new ApiClient({ baseUrl: 'x', tokens: memoryStore('a', null), client: 'web', fetch: fake, onActionRequired: (k) => seen.push(k) });
  await assert.rejects(c.employees.list());
  await assert.rejects(c.request('GET', '/company'));
  assert.deepEqual(seen, ['mfa_required', 'mfa_required']);
});

test('authenticated /auth routes (MFA setup, switch company) also refresh an expired token', async () => {
  const store = memoryStore(null, 'rt');
  const calls: string[] = [];
  const fake: typeof fetch = async (u, init) => {
    const url = String(u); calls.push(url.replace('https://api.test', ''));
    if (url.endsWith('/auth/login')) return json(401, { code: 'invalid_credentials' });
    if (url.endsWith('/auth/refresh')) return json(200, { accessToken: 'fresh' });
    return (init!.headers as Record<string, string>).authorization === 'Bearer fresh' ? json(200, { secret: 'S', otpauthUri: 'otpauth://x' }) : json(401, { code: 'no_token' });
  };
  const c = new ApiClient({ baseUrl: 'https://api.test', tokens: store, client: 'mobile', fetch: fake });
  assert.equal((await c.auth.setupTotp()).secret, 'S');
  assert.deepEqual(calls, ['/auth/mfa/totp/setup', '/auth/refresh', '/auth/mfa/totp/setup']);
  calls.length = 0;
  await assert.rejects(c.auth.login('a', 'b'));   // a 401 on login is "wrong password", never a refresh
  assert.deepEqual(calls, ['/auth/login']);
});
