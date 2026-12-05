import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';

import { ValidationError } from '../../errors/validation-error.js';
import { MIME_RULES } from '../../storage/mime-catalog.js';
import type { ObjectStore } from '../../storage/object-store.js';
import { legacyStorageKey } from '../../storage/object-store.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const NAMESPACE = 'people';

const PEOPLE_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
]);

export const ALLOWED_UPLOAD_LABEL = 'PDF, JPG, PNG, WEBP, DOC, DOCX, XLS, XLSX, TXT or CSV';

export type SavedFile = {
  storageKey: string;
  objectKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
};

/** Strips paths and control characters; keeps a readable, safe display name. */
export function sanitizeFileName(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();
  const limited = cleaned.length > 150 ? cleaned.slice(-150) : cleaned;
  return limited.length > 0 ? limited : 'file';
}

export class PeopleFileStore {
  constructor(private readonly objects: ObjectStore) {}

  readonly single = (req: Request, res: Response, next: NextFunction): void => {
    uploader().single('file')(req, res, (error: unknown) => {
      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        next(new ValidationError({ file: `File must be ${MAX_UPLOAD_BYTES / 1024 / 1024} MB or smaller` }));
      } else if (error instanceof Error) {
        next(new ValidationError({ file: error.message }));
      } else {
        next();
      }
    });
  };

  async save(workspaceId: string, file: Express.Multer.File | undefined): Promise<SavedFile> {
    if (file === undefined) throw new ValidationError({ file: 'Choose a file to upload' });
    const allowed = MIME_RULES.get(file.mimetype);
    if (allowed === undefined || !PEOPLE_MIMES.has(file.mimetype)) {
      throw new ValidationError({ file: `Unsupported file type. Upload ${ALLOWED_UPLOAD_LABEL}` });
    }
    if (file.size === 0) throw new ValidationError({ file: 'The file is empty' });
    if (file.size > MAX_UPLOAD_BYTES) throw new ValidationError({ file: 'File is too large' });
    if (allowed.sniff && !allowed.sniff(file.buffer.subarray(0, 8))) {
      throw new ValidationError({ file: 'The file content does not match its type' });
    }
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) throw new ValidationError({ workspaceId: 'Invalid workspace' });

    const stored = await this.objects.put({
      namespace: NAMESPACE,
      workspaceId,
      fileName: sanitizeFileName(file.originalname),
      mimeType: file.mimetype,
      body: file.buffer,
    });
    return {
      storageKey: stored.storageKey,
      objectKey: stored.objectKey,
      fileName: stored.fileName,
      mimeType: stored.mimeType,
      sizeBytes: stored.sizeBytes,
    };
  }

  objectKeyFor(storageKey: string): string {
    return legacyStorageKey(NAMESPACE, storageKey);
  }

  async open(storageKey: string, mimeType: string) {
    const stream = await this.objects.getStream(this.objectKeyFor(storageKey));
    if (stream === null) return null;
    return { ...stream, contentType: mimeType || stream.contentType };
  }

  async exists(storageKey: string): Promise<boolean> {
    return this.objects.exists(this.objectKeyFor(storageKey));
  }

  async remove(storageKey: string): Promise<void> {
    await this.objects.remove(this.objectKeyFor(storageKey));
  }
}

function uploader() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 20 },
    fileFilter(_req, file, callback) {
      if (!PEOPLE_MIMES.has(file.mimetype)) {
        callback(new Error(`Unsupported file type. Upload ${ALLOWED_UPLOAD_LABEL}`));
        return;
      }
      callback(null, true);
    },
  });
}
