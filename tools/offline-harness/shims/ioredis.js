// In-memory stand-in with the two commands MfaTickets uses, including expiry.
export class Redis {
  constructor() { this.m = new Map(); }
  async set(k, v, mode, s) { this.m.set(k, { v, until: mode === 'EX' ? Date.now() + s * 1000 : Infinity }); return 'OK'; }
  async getdel(k) { const e = this.m.get(k); this.m.delete(k); return e && e.until > Date.now() ? e.v : null; }
  duplicate() { return this; }
  disconnect() {}
}
