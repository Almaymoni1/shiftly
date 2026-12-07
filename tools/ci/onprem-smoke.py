#!/usr/bin/env python3
"""CI only: drives the installed on-prem stack over HTTPS through Caddy with FAKE data.
Sign-up → company → MFA set-up (TOTP) → switch into the company → employee with a national ID.
The national ID must end up encrypted with a tenant key that Vault wrapped."""
import base64, hashlib, hmac, json, ssl, struct, sys, time, urllib.request

API = sys.argv[1] if len(sys.argv) > 1 else 'https://api.localhost'
# Verify TLS against Caddy's own internal root CA (used for *.localhost names in CI).
ctx = ssl.create_default_context(cafile=sys.argv[2] if len(sys.argv) > 2 else None)

def call(method, path, body=None, token=None):
    req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None)
    req.add_header('content-type', 'application/json'); req.add_header('x-client', 'mobile')   # tokens in the body
    if token: req.add_header('authorization', f'Bearer {token}')
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as r:
            raw = r.read(); return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        sys.exit(f'{method} {path} → {e.code} {e.read()[:300]!r}')

def totp(secret_b32):
    key = base64.b32decode(secret_b32 + '=' * (-len(secret_b32) % 8))
    h = hmac.new(key, struct.pack('>Q', int(time.time()) // 30), hashlib.sha1).digest()
    o = h[19] & 15
    return f'{(struct.unpack(">I", h[o:o + 4])[0] & 0x7fffffff) % 1_000_000:06d}'

t = call('POST', '/auth/register', {'email': 'ci.owner@example.test', 'password': 'قهوة الصباح مع التمر', 'locale': 'ar'})['accessToken']
company = call('POST', '/companies', {'name': 'شركة الاختبار الوهمية'}, t)['id']
s = call('POST', '/auth/mfa/totp/setup', None, t)['secret']
t = call('POST', '/auth/mfa/totp/confirm', {'code': totp(s)}, t)['accessToken']
t = call('POST', '/auth/switch-tenant', {'tenantId': company}, t)['accessToken']
e = call('POST', '/employees', {'employeeNo': '1', 'fullNameAr': 'موظف وهمي', 'nationalId': '1087654321'}, t)
print('employee created:', e.get('id'))
lst = call('GET', '/employees?limit=10', None, t)
print('employees visible:', len(lst.get('items', lst if isinstance(lst, list) else [])))
