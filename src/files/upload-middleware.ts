import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';

import { ValidationError } from '../errors/validation-error.js';
import { MIME_RULES, baseMime } from '../storage/mime-catalog.js';

export function createUploadMiddleware(opts: {
  maxBytes: number;
  allowedMimes?: Set<string>;
  field?: string;
}) {
  const field = opts.field ?? 'file';
  const allowed =
    opts.allowedMimes ??
    new Set([...MIME_RULES.keys()]);

  return (req: Request, res: Response, next: NextFunction): void => {
    multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: opts.maxBytes, files: 1, fields: 30 },
      fileFilter(_req, file, callback) {
        const mime = baseMime(file.mimetype);
        file.mimetype = mime;
        if (!allowed.has(mime)) {
          callback(new Error('Unsupported file type'));
          return;
        }
        callback(null, true);
      },
    }).single(field)(req, res, (error: unknown) => {
      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        next(new ValidationError({ file: `File must be ${Math.floor(opts.maxBytes / 1024 / 1024)} MB or smaller` }));
      } else if (error instanceof Error) {
        next(new ValidationError({ file: error.message }));
      } else {
        next();
      }
    });
  };
}

export const docImageUpload = createUploadMiddleware({
  maxBytes: 8 * 1024 * 1024,
  allowedMimes: new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
});

export const workspaceFileUpload = createUploadMiddleware({
  maxBytes: 100 * 1024 * 1024,
});
