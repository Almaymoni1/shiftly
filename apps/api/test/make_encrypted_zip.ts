import { encryptedZip } from '../src/excel/encrypted-zip.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('/tmp/ziptest', { recursive: true });
import { randomBytes } from 'node:crypto';
const content = Buffer.concat([Buffer.from('بيانات الموظفين — sensitive content\n'), randomBytes(5000)]);
writeFileSync('/tmp/ziptest/plain.bin', content);
writeFileSync('/tmp/ziptest/out.zip', await encryptedZip('الموظفون.xlsx', content, 'Strong-Pass-123'));
