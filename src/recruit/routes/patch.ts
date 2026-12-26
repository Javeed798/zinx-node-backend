import type { z } from 'zod';

import { parse } from '../../controllers/people/leave-parse.js';

/**
 * Parses a PATCH body against a `.partial()` schema, keeping only the top-level keys the client sent.
 * Zod v4 still applies `.default()` inside `.partial()`, which would otherwise overwrite stored values
 * (e.g. reset `status` or `lastName`) on every partial update.
 */
export function parsePatch<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const parsed = parse(schema, data) as Record<string, unknown>;
  const sent = data && typeof data === 'object' ? new Set(Object.keys(data as object)) : new Set<string>();
  for (const key of Object.keys(parsed)) if (!sent.has(key)) delete parsed[key];
  return parsed as z.output<S>;
}
