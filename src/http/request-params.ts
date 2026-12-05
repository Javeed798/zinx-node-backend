import type { Request } from 'express';
import { z } from 'zod';

import { ValidationError } from '../errors/validation-error.js';

const uuidSchema = z.string().uuid();

export function parseUuidParam(
  value: string | string[] | undefined,
  field = 'id',
): string {
  const parsed = uuidSchema.safeParse(Array.isArray(value) ? value[0] : value);

  if (!parsed.success) {
    throw new ValidationError({ [field]: 'Must be a UUID' });
  }

  return parsed.data;
}

export function parseIfMatch(req: Request): number | undefined {
  const header = req.get('if-match')?.trim();

  if (header === undefined || header.length === 0) {
    return undefined;
  }

  const version = Number(header.replaceAll('"', ''));

  if (!Number.isInteger(version) || version < 1) {
    throw new ValidationError({ ifMatch: 'If-Match must be the current version' });
  }

  return version;
}
