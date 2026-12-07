# Independent decoder written from the WinZip AE spec, used only to verify the TS encoder.
import struct, zipfile, hmac, hashlib, sys
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
raw = open('/tmp/ziptest/out.zip','rb').read(); plain = open('/tmp/ziptest/plain.bin','rb').read()
z = zipfile.ZipFile('/tmp/ziptest/out.zip'); info = z.infolist()[0]
assert info.filename == 'الموظفون.xlsx', info.filename
assert info.compress_type == 99 and info.flag_bits & 1
sig, ver, flags, method, t, d, crc, csize, usize, nlen, xlen = struct.unpack('<IHHHHHIIIHH', raw[:30])
extra = raw[30+nlen:30+nlen+xlen]
hid, hsize, vv, vid, strength, actual = struct.unpack('<HHH2sBH', extra)
assert (hid, vv, vid, strength, actual) == (0x9901, 2, b'AE', 3, 0)
data = raw[30+nlen+xlen:30+nlen+xlen+csize]
salt, pv, ct, auth = data[:16], data[16:18], data[18:-10], data[-10:]
def dec(pw):
    k = hashlib.pbkdf2_hmac('sha1', pw, salt, 1000, 66)
    if k[64:66] != pv: return None
    assert hmac.new(k[32:64], ct, hashlib.sha1).digest()[:10] == auth, 'HMAC mismatch'
    ecb = Cipher(algorithms.AES(k[:32]), modes.ECB()).encryptor(); out = bytearray()
    for i in range(0, len(ct), 16):
        ks = ecb.update(((i//16)+1).to_bytes(16, 'little'))
        out += bytes(a ^ b for a, b in zip(ct[i:i+16], ks))
    return bytes(out)
assert dec(b'wrong-password') is None, 'wrong password accepted'
assert dec(b'Strong-Pass-123') == plain, 'decrypted content differs'
assert b'sensitive' not in raw, 'plaintext visible in zip'
print('encrypted zip: OK (structure, password check, HMAC, content)')
