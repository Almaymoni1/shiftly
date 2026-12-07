// Minimal PostgreSQL client speaking the real wire protocol (v3), standing in for the `pg`
// package, which cannot be installed here. Converts result values the way node-postgres does
// by default: int8/numeric → string, date → local-midnight Date, timestamptz → Date,
// json/jsonb → object, bytea → Buffer, text[]/uuid[] → array.
import net from 'node:net';

function parseUrl(cs) {
  const u = new URL(cs);
  return {
    user: decodeURIComponent(u.username), database: u.pathname.slice(1),
    host: u.searchParams.get('host') ?? u.hostname, port: Number(u.searchParams.get('port') ?? u.port ?? 5432),
  };
}

function parseArray(s) {
  if (s === '{}') return [];
  const out = []; let cur = '', q = false, i = 1, quoted = false;
  for (; i < s.length - 1; i++) {
    const ch = s[i];
    if (q) { if (ch === '\\') cur += s[++i]; else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') { q = true; quoted = true; }
    else if (ch === ',') { out.push(!quoted && cur === 'NULL' ? null : cur); cur = ''; quoted = false; }
    else cur += ch;
  }
  out.push(!quoted && cur === 'NULL' ? null : cur);
  return out;
}

const custom = new Map();
const types = { setTypeParser: (oid, fn) => custom.set(oid, fn) };

function convert(oid, v) {
  if (v === null) return null;
  if (custom.has(oid)) return custom.get(oid)(v);
  switch (oid) {
    case 16: return v === 't';
    case 21: case 23: case 26: case 700: case 701: return Number(v);
    case 114: case 3802: return JSON.parse(v);
    case 17: return Buffer.from(v.slice(2), 'hex');
    case 1082: { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d); }
    case 1114: return new Date(v.replace(' ', 'T'));
    case 1184: return new Date(v.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
    case 1009: case 2951: case 1015: return parseArray(v);
    case 1007: return parseArray(v).map((x) => (x === null ? null : Number(x)));
    default: return v;   // text, uuid, inet, int8 (string, like node-postgres), numeric (string)
  }
}

function param(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return '\\x' + v.toString('hex');
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return '{' + v.map((x) => (x === null ? 'NULL' : '"' + String(x).replace(/["\\]/g, '\\$&') + '"')).join(',') + '}';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

class Connection {
  constructor(cfg) { this.cfg = cfg; this.buf = Buffer.alloc(0); this.waiters = []; this.queue = Promise.resolve(); }
  connect() {
    return new Promise((resolve, reject) => {
      const path = this.cfg.host.startsWith('/') ? `${this.cfg.host}/.s.PGSQL.${this.cfg.port}` : undefined;
      this.sock = path ? net.connect({ path }) : net.connect({ host: this.cfg.host, port: this.cfg.port });
      this.sock.on('error', reject);
      this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
      this.sock.on('connect', () => {
        const kv = Buffer.from(`user\0${this.cfg.user}\0database\0${this.cfg.database}\0client_encoding\0UTF8\0\0`);
        const h = Buffer.alloc(8); h.writeInt32BE(8 + kv.length, 0); h.writeInt32BE(196608, 4);
        this.sock.write(Buffer.concat([h, kv]));
        this.collect().then((r) => (r.error ? reject(r.error) : resolve()), reject);
      });
    });
  }
  pump() {
    while (this.buf.length >= 5) {
      const len = this.buf.readInt32BE(1);
      if (this.buf.length < len + 1) return;
      const type = String.fromCharCode(this.buf[0]); const body = this.buf.subarray(5, len + 1);
      this.buf = this.buf.subarray(len + 1);
      this.onMessage(type, body);
    }
  }
  onMessage(type, body) {
    const st = this.state;
    if (!st) return;
    if (type === 'R') { if (body.readInt32BE(0) !== 0) st.error = new Error('only trust auth is supported by this test client'); }
    else if (type === 'T') {
      const n = body.readInt16BE(0); let p = 2; st.fields = [];
      for (let i = 0; i < n; i++) { const e = body.indexOf(0, p); const name = body.toString('utf8', p, e); p = e + 1; const oid = body.readInt32BE(p + 6); p += 18; st.fields.push({ name, oid }); }
    } else if (type === 'D') {
      const n = body.readInt16BE(0); let p = 2; const row = {};
      for (let i = 0; i < n; i++) { const l = body.readInt32BE(p); p += 4; const v = l === -1 ? null : body.toString('utf8', p, p + l); if (l > 0) p += l; const f = st.fields[i]; row[f.name] = convert(f.oid, v); }
      st.rows.push(row);
    } else if (type === 'C') { const tag = body.toString('utf8', 0, body.length - 1); const m = /(\d+)$/.exec(tag); st.rowCount = m && !/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/.test(tag) ? Number(m[1]) : null; }
    else if (type === 'E') {
      const f = {}; let p = 0;
      while (body[p] !== 0) { const code = String.fromCharCode(body[p]); const e = body.indexOf(0, p + 1); f[code] = body.toString('utf8', p + 1, e); p = e + 1; }
      const err = new Error(f.M); err.code = f.C; err.constraint = f.n; err.detail = f.D; err.hint = f.H; err.severity = f.S;
      st.error = err;
    } else if (type === 'Z') { this.state = null; st.done({ rows: st.rows, rowCount: st.rowCount ?? st.rows.length, error: st.error }); }
  }
  collect() { return new Promise((done) => { this.state = { rows: [], fields: [], rowCount: null, error: null, done }; this.pump(); }); }
  msg(type, ...parts) {
    const body = Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p + '\0') : p)));
    const h = Buffer.alloc(5); h.write(type, 0); h.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([h, body]);
  }
  query(text, values) {
    const run = async () => {
      const wait = this.collect();
      if (!values || values.length === 0) this.sock.write(this.msg('Q', text));
      else {
        const params = values.map(param);
        const i16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
        const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
        const bindParts = [Buffer.from('\0\0'), i16(0), i16(params.length)];
        for (const p of params) { if (p === null) bindParts.push(i32(-1)); else { const b = Buffer.from(p, 'utf8'); bindParts.push(i32(b.length), b); } }
        bindParts.push(i16(0));
        this.sock.write(Buffer.concat([
          this.msg('P', '', text, i16(0)), this.msg('B', ...bindParts), this.msg('D', Buffer.from('P\0')),
          this.msg('E', Buffer.from('\0'), i32(0)), this.msg('S'),
        ]));
      }
      const r = await wait;
      if (r.error) throw r.error;
      return { rows: r.rows, rowCount: r.rowCount };
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }
  release() { this.pool?.idle.push(this); }
  end() { this.sock?.end(this.msg('X')); }
}

class Pool {
  constructor(c = {}) { this.cfg = parseUrl(c.connectionString); this.idle = []; this.all = []; this.statementTimeout = c.statement_timeout; }
  async connect() {
    const c = this.idle.pop();
    if (c) return c;
    const conn = new Connection(this.cfg); conn.pool = this;
    await conn.connect();
    if (this.statementTimeout) await conn.query(`SET statement_timeout = ${Number(this.statementTimeout)}`);
    this.all.push(conn);
    return conn;
  }
  async end() { for (const c of this.all) c.end(); }
}

class Client extends Connection {
  constructor(c) { super(parseUrl(c.connectionString)); }
}

export default { Pool, Client, types };
export { Pool, Client, types };
