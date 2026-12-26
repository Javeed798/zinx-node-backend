/** Recursively replace values whose keys match a redact list. */
export function redactValue(value: unknown, keys: string[]): unknown {
  if (keys.length === 0 || value === null || value === undefined) return value;
  const wanted = new Set(keys.map((k) => k.toLowerCase()));
  return walk(value, wanted);
}

function walk(value: unknown, keys: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => walk(item, keys));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = keys.has(k.toLowerCase()) ? '••••••••' : walk(v, keys);
    }
    return out;
  }
  return value;
}

export function headerValue(headers: Record<string, unknown>, name: string): string {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] ?? '');
  return typeof raw === 'string' ? raw : '';
}

export function clientIp(headers: Record<string, unknown>, fallback?: string): string {
  const forwarded = headerValue(headers, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  return fallback ?? '';
}
