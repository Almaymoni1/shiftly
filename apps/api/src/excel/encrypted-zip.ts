// WinZip AES-256 (AE-2) encrypted ZIP with one stored entry, using node:crypto only.
// Opens with the password in Windows Explorer (recent builds), macOS Archive Utility,
// 7-Zip, WinRAR and WinZip. Spec: https://www.winzip.com/en/support/aes-encryption/
//
//   PBKDF2-HMAC-SHA1(password, 16-byte salt, 1000 iterations) → 32B AES key | 32B HMAC key | 2B verifier
//   AES-256-CTR with a little-endian counter starting at 1, then HMAC-SHA1 (first 10 bytes) over the ciphertext.

import { createCipheriv, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

const ITERATIONS = 1000;
const SALT_LEN = 16;

function winzipCtr(key: Buffer, data: Buffer): Buffer {
  const ecb = createCipheriv('aes-256-ecb', key, null);
  ecb.setAutoPadding(false);
  const out = Buffer.alloc(data.length);
  const counter = Buffer.alloc(16);
  for (let off = 0, n = 1; off < data.length; off += 16, n++) {
    counter.fill(0);
    let v = n;
    for (let i = 0; v > 0 && i < 8; i++) { counter[i] = v & 0xff; v = Math.floor(v / 256); }   // little-endian
    const ks = ecb.update(counter);
    const end = Math.min(16, data.length - off);
    for (let i = 0; i < end; i++) out[off + i] = data[off + i]! ^ ks[i]!;
  }
  return out;
}

function dosDateTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export async function encryptedZip(fileName: string, content: Buffer, password: string, now = new Date()): Promise<Buffer> {
  if (password.length < 8) throw new Error('password too short');
  const salt = randomBytes(SALT_LEN);
  const derived = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, ITERATIONS, 66, 'sha1');
  const aesKey = derived.subarray(0, 32), macKey = derived.subarray(32, 64), verifier = derived.subarray(64, 66);
  const cipher = winzipCtr(aesKey, content);
  const auth = createHmac('sha1', macKey).update(cipher).digest().subarray(0, 10);
  const data = Buffer.concat([salt, verifier, cipher, auth]);

  const name = Buffer.from(fileName, 'utf8');
  const extra = Buffer.alloc(11);
  extra.writeUInt16LE(0x9901, 0);   // AES extra field
  extra.writeUInt16LE(7, 2);
  extra.writeUInt16LE(2, 4);        // AE-2 (CRC not stored)
  extra.write('AE', 6, 'ascii');
  extra.writeUInt8(3, 8);           // AES-256
  extra.writeUInt16LE(0, 9);        // actual method: stored
  const { time, date } = dosDateTime(now);
  const FLAGS = 0x0001 | 0x0800;    // encrypted | UTF-8 file name

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(51, 4);
  local.writeUInt16LE(FLAGS, 6);
  local.writeUInt16LE(99, 8);       // method 99 = AES
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(0, 14);       // CRC omitted (AE-2)
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(extra.length, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(51, 4);
  central.writeUInt16LE(51, 6);
  central.writeUInt16LE(FLAGS, 8);
  central.writeUInt16LE(99, 10);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(0, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(extra.length, 30);
  central.writeUInt32LE(0, 42);     // local header offset

  const localPart = Buffer.concat([local, name, extra, data]);
  const centralPart = Buffer.concat([central, name, extra]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralPart.length, 12);
  end.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, end]);
}
