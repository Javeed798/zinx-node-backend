import type { Request } from 'express';
import type { z } from 'zod';

import { ValidationError } from '../../errors/validation-error.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';

/** Validates untrusted input and throws the standard 422 on failure. */
export function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) throw new ValidationError(zodDetails(result.error));
  return result.data;
}

export function workspaceParam(req: Request): string {
  return parseUuidParam(req.params.workspaceId, 'workspaceId');
}

export function idParam(req: Request, name = 'id'): string {
  return parseUuidParam(req.params[name], name);
}
