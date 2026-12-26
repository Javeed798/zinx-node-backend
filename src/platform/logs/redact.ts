const SECRET = /pass(word)?|token|secret|authorization|cookie|otp|cvv|cvc|card|refresh|pepper|api[-_]?key/i;

export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') return value.length > 400 ? `${value.slice(0, 400)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      out[key] = SECRET.test(key) ? '[redacted]' : redactValue(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function redactBody(body: unknown): Record<string, unknown> | null {
  if (body === null || body === undefined) return null;
  if (typeof body !== 'object') return { value: redactValue(body) };
  const redacted = redactValue(body);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : { value: redacted };
}
