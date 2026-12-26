import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Standard Webhooks signing (https://www.standardwebhooks.com):
 *   webhook-id, webhook-timestamp (unix seconds), webhook-signature: "v1,<base64 HMAC-SHA256>"
 * over `${id}.${timestamp}.${body}`, keyed with the base64 part of a `whsec_` secret.
 * Off-the-shelf verifiers (svix, standardwebhooks) accept these signatures unchanged.
 */

const PREFIX = 'whsec_';

export function generateWebhookSecret(): string {
  return `${PREFIX}${randomBytes(24).toString('base64')}`;
}

export function isWebhookSecret(value: string): boolean {
  return value.startsWith(PREFIX) && Buffer.from(value.slice(PREFIX.length), 'base64').length >= 16;
}

function key(secret: string): Buffer {
  if (!secret.startsWith(PREFIX)) throw new Error('Webhook secret must start with whsec_');
  return Buffer.from(secret.slice(PREFIX.length), 'base64');
}

export function signWebhook(secret: string, id: string, timestampSeconds: number, body: string): string {
  const digest = createHmac('sha256', key(secret)).update(`${id}.${timestampSeconds}.${body}`).digest('base64');
  return `v1,${digest}`;
}

export function webhookHeaders(secret: string, id: string, body: string, now: Date = new Date()): Record<string, string> {
  const timestamp = Math.floor(now.getTime() / 1000);
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signWebhook(secret, id, timestamp, body),
  };
}

/**
 * Receiver-side verification (used in tests and documented for integrators). Accepts any
 * of several space-separated signatures so secrets can be rotated without downtime.
 */
export function verifyWebhook(
  secrets: readonly string[],
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  options: { now?: Date; toleranceSeconds?: number } = {},
): boolean {
  const timestamp = Number(headers.timestamp);
  if (!Number.isInteger(timestamp)) return false;
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - timestamp) > (options.toleranceSeconds ?? 300)) return false;
  const offered = headers.signature.split(' ').filter((s) => s.startsWith('v1,'));
  for (const secret of secrets) {
    const expected = Buffer.from(signWebhook(secret, headers.id, timestamp, body));
    for (const candidate of offered) {
      const got = Buffer.from(candidate);
      if (got.length === expected.length && timingSafeEqual(got, expected)) return true;
    }
  }
  return false;
}

export function maskSecret(secret: string): string {
  return `${PREFIX}…${secret.slice(-4)}`;
}
