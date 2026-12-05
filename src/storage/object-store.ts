import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { MIME_RULES } from './mime-catalog.js';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

export type StorageDriver = 'minio' | 'local';

export type PutObjectInput = {
  namespace: string;
  workspaceId: string;
  fileName: string;
  mimeType: string;
  body: Buffer;
};

export type StoredObject = {
  objectKey: string;
  storageKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
};

export type ObjectStream = {
  stream: Readable;
  contentType: string;
  contentLength: number | undefined;
};

export interface ObjectStore {
  readonly driver: StorageDriver;
  ensureReady(): Promise<void>;
  put(input: PutObjectInput): Promise<StoredObject>;
  getStream(objectKey: string): Promise<ObjectStream | null>;
  exists(objectKey: string): Promise<boolean>;
  remove(objectKey: string): Promise<void>;
}

export type ObjectStoreConfig =
  | {
      driver: 'local';
      localRoot: string;
    }
  | {
      driver: 'minio';
      endpoint: string;
      region: string;
      bucket: string;
      accessKey: string;
      secretKey: string;
      forcePathStyle: boolean;
    };

function safeObjectKey(namespace: string, workspaceId: string, ext: string): string {
  return `${namespace}/${workspaceId}/${randomUUID()}${ext}`;
}

export class LocalObjectStore implements ObjectStore {
  readonly driver = 'local' as const;

  constructor(private readonly root: string) {}

  async ensureReady(): Promise<void> {
    await fsp.mkdir(this.root, { recursive: true });
  }

  async put(input: PutObjectInput): Promise<StoredObject> {
    const rule = MIME_RULES.get(input.mimeType);
    const ext = rule?.ext ?? extFromName(input.fileName) ?? '.bin';
    const objectKey = safeObjectKey(input.namespace, input.workspaceId, ext);
    const full = this.resolve(objectKey);
    if (full === null) throw new Error('Invalid object key');
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, input.body, { flag: 'wx' });
    const storageKey = objectKey.slice(`${input.namespace}/`.length);
    return {
      objectKey,
      storageKey,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.body.length,
    };
  }

  async getStream(objectKey: string): Promise<ObjectStream | null> {
    const full = this.resolve(objectKey);
    if (full === null || !fs.existsSync(full)) return null;
    const stat = await fsp.stat(full);
    return {
      stream: fs.createReadStream(full),
      contentType: 'application/octet-stream',
      contentLength: stat.size,
    };
  }

  async exists(objectKey: string): Promise<boolean> {
    const full = this.resolve(objectKey);
    return full !== null && fs.existsSync(full);
  }

  async remove(objectKey: string): Promise<void> {
    const full = this.resolve(objectKey);
    if (full === null) return;
    await fsp.rm(full, { force: true });
  }

  private resolve(objectKey: string): string | null {
    if (objectKey.includes('..') || path.isAbsolute(objectKey)) return null;
    const root = path.resolve(this.root);
    const full = path.resolve(root, objectKey);
    return full.startsWith(`${root}${path.sep}`) ? full : null;
  }
}

export class MinioObjectStore implements ObjectStore {
  readonly driver = 'minio' as const;
  private readonly client: S3Client;

  constructor(private readonly cfg: Extract<ObjectStoreConfig, { driver: 'minio' }>) {
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
      forcePathStyle: cfg.forcePathStyle,
    });
  }

  async ensureReady(): Promise<void> {
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.cfg.bucket }));
    } catch (error: unknown) {
      const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
        throw error;
      }
    }
  }

  async put(input: PutObjectInput): Promise<StoredObject> {
    const rule = MIME_RULES.get(input.mimeType);
    const ext = rule?.ext ?? extFromName(input.fileName) ?? '.bin';
    const objectKey = safeObjectKey(input.namespace, input.workspaceId, ext);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: objectKey,
        Body: input.body,
        ContentType: input.mimeType,
      }),
    );
    const storageKey = objectKey.slice(`${input.namespace}/`.length);
    return {
      objectKey,
      storageKey,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.body.length,
    };
  }

  async getStream(objectKey: string): Promise<ObjectStream | null> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.cfg.bucket, Key: objectKey }),
      );
      if (!out.Body) return null;
      return {
        stream: out.Body as Readable,
        contentType: out.ContentType ?? 'application/octet-stream',
        contentLength: out.ContentLength,
      };
    } catch {
      return null;
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: objectKey }));
      return true;
    } catch {
      return false;
    }
  }

  async remove(objectKey: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: objectKey }));
  }
}

export function createObjectStore(config: ObjectStoreConfig): ObjectStore {
  if (config.driver === 'minio') return new MinioObjectStore(config);
  return new LocalObjectStore(config.localRoot);
}

function extFromName(fileName: string): string | null {
  const base = fileName.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  return base.slice(dot).toLowerCase();
}

/** Legacy people/docs keys stored as `{workspaceId}/{file}` — map to full object key. */
export function legacyStorageKey(namespace: string, storageKey: string): string {
  if (storageKey.startsWith(`${namespace}/`)) return storageKey;
  return `${namespace}/${storageKey}`;
}
