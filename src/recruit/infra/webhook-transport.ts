import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * Outbound HTTP for webhooks with SSRF protection.
 *
 * Destination checks run inside the socket's DNS `lookup`, i.e. against the address that
 * is actually dialled, so DNS rebinding between validation and connect cannot reach
 * loopback, private networks or cloud metadata endpoints. Redirects are never followed.
 */

export type WebhookResponse = { status: number; durationMs: number; body: string };

export interface WebhookTransport {
  post(url: string, body: string, headers: Record<string, string>, timeoutMs: number): Promise<WebhookResponse>;
}

export class WebhookUrlError extends Error {
  constructor(
    readonly code: 'WEBHOOK_URL_INVALID' | 'WEBHOOK_URL_INSECURE' | 'WEBHOOK_URL_PRIVATE',
    message: string,
  ) {
    super(message);
  }
}

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv6');
}

/** True for loopback, private, link-local (incl. 169.254.169.254 metadata), CGNAT, reserved and multicast ranges. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1]) return BLOCKED.check(mapped[1], 'ipv4');
    return BLOCKED.check(address, 'ipv6');
  }
  return BLOCKED.check(address, 'ipv4');
}

export type UrlPolicy = { allowHttp: boolean; allowPrivate: boolean };

/** Static checks (scheme, credentials, literal IPs). Name resolution is enforced at connect time. */
export function assertWebhookUrl(raw: string, policy: UrlPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError('WEBHOOK_URL_INVALID', 'Enter a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new WebhookUrlError('WEBHOOK_URL_INVALID', 'Only http(s) URLs are supported');
  if (url.protocol === 'http:' && !policy.allowHttp) throw new WebhookUrlError('WEBHOOK_URL_INSECURE', 'Webhook URLs must use https');
  if (url.username || url.password) throw new WebhookUrlError('WEBHOOK_URL_INVALID', 'URLs with embedded credentials are not allowed; verify the webhook signature instead');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!policy.allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
      throw new WebhookUrlError('WEBHOOK_URL_PRIVATE', 'Webhook URLs must point to a public host');
    }
    if (isIP(host) && isPrivateAddress(host)) throw new WebhookUrlError('WEBHOOK_URL_PRIVATE', 'Webhook URLs must point to a public host');
  }
  return url;
}

function guardedLookup(allowPrivate: boolean): LookupFunction {
  return ((hostname: string, options: unknown, callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
    dnsLookup(hostname, { ...(options as object), all: true }, (err, addresses: LookupAddress[]) => {
      if (err) return callback(err, '', 0);
      const usable = allowPrivate ? addresses : addresses.filter((a) => !isPrivateAddress(a.address));
      if (!usable.length) {
        const blocked = Object.assign(new Error(`Refusing to connect to non-public address for ${hostname}`), { code: 'WEBHOOK_URL_PRIVATE' });
        return callback(blocked, '', 0);
      }
      if ((options as { all?: boolean } | undefined)?.all) return callback(null, usable);
      const first = usable[0] as LookupAddress;
      callback(null, first.address, first.family);
    });
  }) as LookupFunction;
}

const MAX_RESPONSE_BYTES = 4_096;

export class HttpWebhookTransport implements WebhookTransport {
  constructor(
    private readonly policy: UrlPolicy,
    private readonly userAgent = 'Holqen-Webhooks/1.0',
  ) {}

  async post(rawUrl: string, body: string, headers: Record<string, string>, timeoutMs: number): Promise<WebhookResponse> {
    const url = assertWebhookUrl(rawUrl, this.policy);
    const client = url.protocol === 'https:' ? https : http;
    const started = Date.now();
    return new Promise<WebhookResponse>((resolve, reject) => {
      const req = client.request(
        url,
        {
          method: 'POST',
          lookup: guardedLookup(this.policy.allowPrivate),
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'user-agent': this.userAgent,
            ...headers,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            if (size < MAX_RESPONSE_BYTES) chunks.push(chunk.subarray(0, MAX_RESPONSE_BYTES - size));
            size += chunk.length;
          });
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, durationMs: Date.now() - started, body: Buffer.concat(chunks).toString('utf8') }),
          );
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)));
      req.on('error', reject);
      req.end(body);
    });
  }
}
