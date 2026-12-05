import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';

import { ValidationError } from '../errors/validation-error.js';

/**
 * Local disk for document images. `storage_key` is a relative key
 * (`{workspaceId}/{file}`), not an absolute path, so a later S3 store can
 * keep the same key and only change where the bytes are written and read.
 */
export const DOC_STORAGE_ROOT = path.resolve(process.cwd(), 'storage/docs');

const ALLOWED = new Map<string, string>([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

export function uploadDocImage(req: Request, res: Response, next: NextFunction): void {
  documentUploader().single('file')(req, res, (error: unknown) => {
    if (error instanceof Error) {
      next(new ValidationError({ file: error.message }));
      return;
    }
    next();
  });
}

export function resolveStoredFile(storageKey: string): string | null {
  if (storageKey.includes('..') || path.isAbsolute(storageKey)) return null;
  const root = path.resolve(DOC_STORAGE_ROOT);
  const full = path.resolve(root, storageKey);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) return null;
  return full;
}

function documentUploader() {
  return multer({
    storage: multer.diskStorage({
      destination(req, _file, callback) {
        const workspaceId = String(req.params.workspaceId ?? '');
        if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) {
          callback(new Error('Invalid workspace'), '');
          return;
        }
        const dir = path.join(DOC_STORAGE_ROOT, workspaceId);
        fs.mkdirSync(dir, { recursive: true });
        callback(null, dir);
      },
      filename(_req, file, callback) {
        const ext = ALLOWED.get(file.mimetype) ?? '';
        callback(null, `${randomUUID()}${ext}`);
      },
    }),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter(_req, file, callback) {
      if (!ALLOWED.has(file.mimetype)) {
        callback(new Error('Upload a PNG, JPEG, GIF, or WebP image'));
        return;
      }
      callback(null, true);
    },
  });
}
