// Object storage behind one interface: S3-compatible storage in the Saudi region in staging and
// production in a cloud, the local disk in development and on-premises (STORAGE_DIR on an
// encrypted volume, backed up with the database — see deploy/onprem). Every key starts with the tenant id, and
// downloads use short-lived signed URLs, never public buckets.

import { Inject, Injectable } from '@nestjs/common';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { CONFIG, type AppConfig } from '../config.ts';

export interface Storage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  signedDownloadUrl(key: string, fileName: string, seconds?: number): Promise<string>;
}

export function tenantKey(tenantId: string, ...parts: string[]): string {
  for (const p of parts) if (p.includes('..') || p.startsWith('/')) throw new Error('unsafe storage key');
  return [tenantId, ...parts].join('/');
}

@Injectable()
export class StorageService implements Storage {
  private impl: Storage | undefined;
  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  private async backend(): Promise<Storage> {
    if (this.impl) return this.impl;
    this.impl = this.config.STORAGE_ENDPOINT ? await S3Storage.create(this.config) : new DiskStorage(resolve(this.config.STORAGE_DIR ?? '.local-storage'));
    return this.impl;
  }
  async put(k: string, b: Buffer, t: string) { return (await this.backend()).put(k, b, t); }
  async get(k: string) { return (await this.backend()).get(k); }
  async delete(k: string) { return (await this.backend()).delete(k); }
  async signedDownloadUrl(k: string, n: string, s = 300) { return (await this.backend()).signedDownloadUrl(k, n, s); }
}

class DiskStorage implements Storage {
  constructor(private readonly root: string) {}
  private path(key: string) {
    const p = resolve(join(this.root, key));
    // root + separator: "/data/.local-storage-evil" must not pass as inside "/data/.local-storage".
    if (!p.startsWith(this.root + sep)) throw new Error('unsafe storage key');
    return p;
  }
  async put(key: string, body: Buffer) { await mkdir(dirname(this.path(key)), { recursive: true }); await writeFile(this.path(key), body); }
  async get(key: string) { return readFile(this.path(key)); }
  async delete(key: string) { await rm(this.path(key), { force: true }); }
  async signedDownloadUrl(key: string) { return `/dev-files/${encodeURIComponent(key)}`; }   // dev only
}

class S3Storage implements Storage {
  private constructor(private readonly s3: import('@aws-sdk/client-s3').S3Client, private readonly bucket: string) {}
  static async create(c: AppConfig) {
    const { S3Client } = await import('@aws-sdk/client-s3');
    return new S3Storage(new S3Client({ endpoint: c.STORAGE_ENDPOINT, region: c.STORAGE_REGION, forcePathStyle: true }), c.STORAGE_BUCKET);
  }
  async put(key: string, body: Buffer, contentType: string) {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: 'AES256' }));
  }
  async get(key: string) {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }
  async delete(key: string) {
    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
  async signedDownloadUrl(key: string, fileName: string, seconds = 300) {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    return getSignedUrl(this.s3, new GetObjectCommand({
      Bucket: this.bucket, Key: key,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    }), { expiresIn: seconds });
  }
}
