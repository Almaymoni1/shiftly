// One typed client for web and mobile, so both apps call the API the same way (feature parity).
// Handles: bearer token, single-flight token refresh on 401, request ids, typed errors.
// Storage differs by platform and is injected: web keeps the access token in memory and the
// refresh token in an HttpOnly cookie; mobile keeps both in Keychain/Keystore (expo-secure-store).

export interface TokenStore {
  getAccess(): string | null | Promise<string | null>;
  setAccess(token: string | null): void | Promise<void>;
  /** Mobile returns the stored refresh token; web returns null (the cookie is sent automatically). */
  getRefresh(): string | null | Promise<string | null>;
  setRefresh(token: string | null): void | Promise<void>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;
  constructor(status: number, code: string, body: unknown) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface ClientOptions {
  baseUrl: string;
  tokens: TokenStore;
  client: 'web' | 'mobile';
  locale?: () => string;
  fetch?: typeof fetch;
  onSignedOut?: () => void;
  /** The API requires a step from the user before this request can work (set up MFA, pick a company). */
  onActionRequired?: (code: 'mfa_required' | 'choose_company') => void;
  deviceId?: string;
}

type Json = Record<string, unknown> | unknown[];

/** Public sign-in endpoints: a 401 there is the answer itself, not an expired session.
 *  Every other path — authenticated /auth/* routes included — gets one silent refresh. */
const NO_REFRESH = new Set(['/auth/login', '/auth/register', '/auth/refresh', '/auth/mfa/verify']);

export class ApiClient {
  private readonly o: ClientOptions;
  private readonly f: typeof fetch;
  private refreshing: Promise<boolean> | null = null;

  constructor(o: ClientOptions) {
    this.o = o;
    // Browsers throw "Illegal invocation" when window.fetch is called as a method of another
    // object, so the global is wrapped instead of stored directly.
    this.f = o.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async request<T>(method: string, path: string, body?: Json | FormData, retried = false): Promise<T> {
    const headers: Record<string, string> = { 'x-client': this.o.client, 'x-request-id': rid() };
    if (this.o.locale) headers['accept-language'] = this.o.locale();
    if (this.o.deviceId) headers['x-device-id'] = this.o.deviceId;
    const access = await this.o.tokens.getAccess();
    if (access) headers.authorization = `Bearer ${access}`;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }

    const res = await this.f(`${this.o.baseUrl}${path}`, {
      method, headers, body: payload, credentials: this.o.client === 'web' ? 'include' : 'omit',
    });
    if (res.status === 401 && !retried && !NO_REFRESH.has(path.split('?')[0]!)) {
      if (await this.refresh()) return this.request<T>(method, path, body, true);
      this.o.onSignedOut?.();
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const code = String((data as { code?: string }).code ?? 'error');
      if (res.status === 403 && (code === 'mfa_required' || code === 'choose_company')) this.o.onActionRequired?.(code);
      throw new ApiError(res.status, code, data);
    }
    if (res.status === 204) return undefined as T;
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('application/json') ? res.json() : res.blob()) as Promise<T>;
  }

  /** Many requests may 401 at once; only one refresh call is made and the rest wait for it. */
  refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        const rt = await this.o.tokens.getRefresh();
        const res = await this.f(`${this.o.baseUrl}/auth/refresh`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-client': this.o.client },
          credentials: this.o.client === 'web' ? 'include' : 'omit',
          body: JSON.stringify(rt ? { refreshToken: rt } : {}),
        });
        if (!res.ok) { await this.signOutLocally(); return false; }
        await this.store(await res.json());
        return true;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private async store(r: { accessToken: string; refreshToken?: string }) {
    await this.o.tokens.setAccess(r.accessToken);
    if (r.refreshToken) await this.o.tokens.setRefresh(r.refreshToken);
  }

  private async signOutLocally() {
    await this.o.tokens.setAccess(null);
    await this.o.tokens.setRefresh(null);
  }

  // ---- endpoints ---------------------------------------------------------------------------
  auth = {
    login: async (login: string, password: string, tenantId?: string) => {
      const r = await this.request<{ accessToken?: string; refreshToken?: string; mfaRequired?: boolean; ticket?: string; tenantId?: string | null }>(
        'POST', '/auth/login', { login, password, ...(tenantId ? { tenantId } : {}) });
      if (r.accessToken) await this.store(r as { accessToken: string });
      return r;
    },
    verifyMfa: async (ticket: string, code: string) => {
      const r = await this.request<{ accessToken: string; refreshToken?: string; tenantId: string | null }>('POST', '/auth/mfa/verify', { ticket, code });
      await this.store(r);
      return r;
    },
    setupTotp: () => this.request<{ otpauthUri: string; secret: string }>('POST', '/auth/mfa/totp/setup'),
    confirmTotp: async (code: string) => { const r = await this.request<{ accessToken: string; refreshToken?: string }>('POST', '/auth/mfa/totp/confirm', { code }); await this.store(r); return r; },
    switchTenant: async (tenantId: string) => { const r = await this.request<{ accessToken: string; refreshToken?: string }>('POST', '/auth/switch-tenant', { tenantId }); await this.store(r); return r; },
    logout: async () => { await this.request<void>('POST', '/auth/logout').catch(() => undefined); await this.signOutLocally(); },
    sessions: () => this.request<Array<Record<string, unknown>>>('GET', '/auth/sessions'),
    revokeSession: (id: string) => this.request<void>('DELETE', `/auth/sessions/${encodeURIComponent(id)}`),
  };

  companies = {
    mine: () => this.request<Array<{ tenant_id: string; tenant_name: string; role_key: string }>>('GET', '/me/companies'),
    create: (name: string, crNumber?: string) => this.request<{ id: string }>('POST', '/companies', { name, ...(crNumber ? { crNumber } : {}) }),
  };

  branches = {
    list: () => this.request<Array<Record<string, unknown>>>('GET', '/branches'),
    create: (b: Json) => this.request<Record<string, unknown>>('POST', '/branches', b),
  };

  employees = {
    list: (q: { q?: string; branchId?: string; cursor?: string; limit?: number } = {}) =>
      this.request<{ items: Array<Record<string, unknown>>; nextCursor: string | null }>('GET', `/employees${qs(q)}`),
    get: (id: string) => this.request<Record<string, unknown>>('GET', `/employees/${encodeURIComponent(id)}`),
    create: (e: Json) => this.request<Record<string, unknown>>('POST', '/employees', e),
    update: (id: string, e: Json) => this.request<Record<string, unknown>>('PATCH', `/employees/${encodeURIComponent(id)}`, e),
    export: (q: { q?: string; branchId?: string; lang?: 'ar' | 'en'; password?: string }) => this.request<Blob>('POST', '/employees/export', q),
  };

  imports = {
    template: (lang: 'ar' | 'en') => this.request<Blob>('GET', `/imports/templates/employees.xlsx?lang=${lang}`),
    upload: (file: Blob, name: string) => { const fd = new FormData(); fd.append('file', file, name); return this.request<{ id: string }>('POST', '/imports/employees', fd); },
    get: (id: string, q: { status?: string; offset?: number; limit?: number } = {}) => this.request<{ batch: Record<string, unknown>; rows: Array<Record<string, unknown>> }>('GET', `/imports/${id}${qs(q)}`),
    setMapping: (id: string, m: Record<string, string | null>) => this.request<void>('PATCH', `/imports/${id}/mapping`, m),
    editRow: (id: string, row: number, patch: Record<string, string | number | null>) => this.request<Record<string, unknown>>('PATCH', `/imports/${id}/rows/${row}`, patch),
    commit: (id: string, o: { matchKey: string; duplicateMode: string }) => this.request<{ status: string }>('POST', `/imports/${id}/commit`, o),
    rollback: (id: string, force = false) => this.request<Record<string, number>>('POST', `/imports/${id}/rollback`, { force }),
    errors: (id: string, lang: 'ar' | 'en') => this.request<Blob>('GET', `/imports/${id}/errors.xlsx?lang=${lang}`),
  };
}

function qs(q: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

function rid(): string {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
}
