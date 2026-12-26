import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { exponentialBackoff } from '../../src/platform/jobs/backoff.js';
import {
  isWebhookEventType,
  subscribes,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_EVENTS,
  WEBHOOK_TEST_EVENT,
  webhookData,
  webhookEnvelope,
  webhookEventFor,
} from '../../src/recruit/domain/webhook-events.js';
import { SecretBox } from '../../src/recruit/infra/secret-box.js';
import { classifyAttempt, WEBHOOK_BACKOFF } from '../../src/recruit/infra/webhook-dispatcher.js';
import { generateWebhookSecret, isWebhookSecret, maskSecret, signWebhook, verifyWebhook, webhookHeaders } from '../../src/recruit/infra/webhook-signature.js';
import { assertWebhookUrl, HttpWebhookTransport, isPrivateAddress, WebhookUrlError } from '../../src/recruit/infra/webhook-transport.js';

describe('webhook event catalog', () => {
  it('maps every internal source to exactly one public event', () => {
    const seen = new Map<string, string>();
    for (const type of WEBHOOK_EVENT_TYPES) {
      for (const source of WEBHOOK_EVENTS[type].sources) {
        expect(seen.get(source), `${source} is mapped twice`).toBeUndefined();
        seen.set(source, type);
        expect(webhookEventFor(source)).toBe(type);
      }
    }
    expect(webhookEventFor('note_added')).toBeNull();
    expect(webhookEventFor('ai_match')).toBeNull();
  });

  it('names follow resource.action', () => {
    for (const type of WEBHOOK_EVENT_TYPES) expect(type).toMatch(/^[a-z]+\.[a-z_]+$/);
    expect(isWebhookEventType('offer.accepted')).toBe(true);
    expect(isWebhookEventType('constructor')).toBe(false);
  });

  it('keeps payloads thin: allow-listed scalars only, no free text', () => {
    const data = webhookData('application.rejected', {
      applicationId: 'a1',
      candidateId: 'c1',
      actor: { type: 'user', id: 'u1' },
      data: { reasonId: 'r1', note: 'Private recruiter note', notified: true, nested: { x: 1 } },
    });
    expect(data).toEqual({ applicationId: 'a1', candidateId: 'c1', fromStageId: null, toStageId: null, actor: { type: 'user', id: 'u1' }, reasonId: 'r1', notified: true });
    expect(JSON.stringify(data)).not.toContain('Private');
  });

  it('drops non-scalar and prototype keys', () => {
    const data = webhookData('application.stage_changed', {
      applicationId: 'a1',
      candidateId: null,
      actor: { type: 'system', id: null },
      data: { stageName: { evil: true }, automatic: true },
    });
    expect(data.stageName).toBeUndefined();
    expect(data.automatic).toBe(true);
  });

  it('subscription filter: empty means all; test pings always pass', () => {
    expect(subscribes([], 'offer.sent')).toBe(true);
    expect(subscribes(['offer.sent'], 'offer.sent')).toBe(true);
    expect(subscribes(['offer.sent'], 'offer.accepted')).toBe(false);
    expect(subscribes(['offer.sent'], WEBHOOK_TEST_EVENT)).toBe(true);
  });

  it('wraps data in a versioned envelope', () => {
    const env = webhookEnvelope({ id: 'e1', type: 'offer.sent', occurredAt: '2026-01-01T00:00:00.000Z', workspaceId: 'w1', payload: { offerId: 'o1' } });
    expect(env).toMatchObject({ id: 'e1', type: 'offer.sent', timestamp: '2026-01-01T00:00:00.000Z', workspaceId: 'w1', data: { offerId: 'o1' } });
    expect(env.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('Standard Webhooks signatures', () => {
  it('matches the published reference vector', () => {
    const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    expect(signWebhook(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('round-trips, rejects tampering, stale timestamps and wrong secrets', () => {
    const secret = generateWebhookSecret();
    expect(isWebhookSecret(secret)).toBe(true);
    const now = new Date('2026-06-01T12:00:00Z');
    const body = '{"hello":"world"}';
    const h = webhookHeaders(secret, 'evt_1', body, now);
    const headers = { id: h['webhook-id'] as string, timestamp: h['webhook-timestamp'] as string, signature: h['webhook-signature'] as string };
    expect(verifyWebhook([secret], headers, body, { now })).toBe(true);
    expect(verifyWebhook([secret], headers, '{"hello":"there"}', { now })).toBe(false);
    expect(verifyWebhook([secret], { ...headers, id: 'evt_2' }, body, { now })).toBe(false);
    expect(verifyWebhook([secret], headers, body, { now: new Date(now.getTime() + 10 * 60_000) })).toBe(false);
    expect(verifyWebhook([generateWebhookSecret()], headers, body, { now })).toBe(false);
  });

  it('supports rotation by accepting any listed secret', () => {
    const [oldSecret, newSecret] = [generateWebhookSecret(), generateWebhookSecret()];
    const now = new Date();
    const h = webhookHeaders(newSecret, 'evt_9', '{}', now);
    expect(verifyWebhook([oldSecret, newSecret], { id: 'evt_9', timestamp: h['webhook-timestamp'] as string, signature: h['webhook-signature'] as string }, '{}', { now })).toBe(true);
  });

  it('masks secrets for display', () => {
    const secret = generateWebhookSecret();
    expect(maskSecret(secret)).toBe(`whsec_…${secret.slice(-4)}`);
  });
});

describe('SecretBox', () => {
  it('seals and opens, and ciphertexts differ per seal', () => {
    const box = new SecretBox({ jwtAccessSecret: 'x'.repeat(32) }, '');
    const a = box.seal('whsec_abc');
    expect(box.open(a)).toBe('whsec_abc');
    expect(box.seal('whsec_abc')).not.toBe(a);
    expect(() => new SecretBox({ jwtAccessSecret: 'y'.repeat(32) }, '').open(a)).toThrow();
  });
});

describe('SSRF guard', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('allows public %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });

  const strict = { allowHttp: false, allowPrivate: false };
  it.each([
    ['ftp://example.com/x', 'WEBHOOK_URL_INVALID'],
    ['not a url', 'WEBHOOK_URL_INVALID'],
    ['http://example.com/hook', 'WEBHOOK_URL_INSECURE'],
    ['https://user:pass@example.com/hook', 'WEBHOOK_URL_INVALID'],
    ['https://localhost/hook', 'WEBHOOK_URL_PRIVATE'],
    ['https://metadata.google.internal/', 'WEBHOOK_URL_PRIVATE'],
    ['https://169.254.169.254/latest/meta-data', 'WEBHOOK_URL_PRIVATE'],
    ['https://[::1]/hook', 'WEBHOOK_URL_PRIVATE'],
  ])('rejects %s', (url, code) => {
    try {
      assertWebhookUrl(url, strict);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(WebhookUrlError);
      expect((error as WebhookUrlError).code).toBe(code);
    }
  });

  it('accepts public https and, in development, local http', () => {
    expect(assertWebhookUrl('https://hooks.example.com/zinx', strict).hostname).toBe('hooks.example.com');
    expect(assertWebhookUrl('http://localhost:4000/hook', { allowHttp: true, allowPrivate: true }).port).toBe('4000');
  });
});

describe('delivery policy', () => {
  it('2xx delivers, 410 retires the endpoint, others retry until the budget is spent', () => {
    const r = (status: number) => ({ response: { status, durationMs: 5, body: '' } });
    expect(classifyAttempt({ attempts: 1, maxAttempts: 8 }, r(204)).kind).toBe('delivered');
    expect(classifyAttempt({ attempts: 1, maxAttempts: 8 }, r(410)).kind).toBe('gone');
    expect(classifyAttempt({ attempts: 1, maxAttempts: 8 }, r(500)).kind).toBe('retry');
    expect(classifyAttempt({ attempts: 1, maxAttempts: 8 }, r(400)).kind).toBe('retry');
    expect(classifyAttempt({ attempts: 8, maxAttempts: 8 }, r(503)).kind).toBe('failed');
    expect(classifyAttempt({ attempts: 2, maxAttempts: 8 }, { error: 'ECONNREFUSED' })).toMatchObject({ kind: 'retry', error: 'ECONNREFUSED' });
  });

  it('backs off exponentially within jitter bounds and caps', () => {
    expect(exponentialBackoff(1, WEBHOOK_BACKOFF, () => 0.5)).toBe(60_000);
    expect(exponentialBackoff(3, WEBHOOK_BACKOFF, () => 0.5)).toBe(240_000);
    expect(exponentialBackoff(30, WEBHOOK_BACKOFF, () => 1)).toBe(Math.round(12 * 3_600_000 * 1.2));
    expect(exponentialBackoff(1, WEBHOOK_BACKOFF, () => 0)).toBe(48_000);
  });
});

describe('HttpWebhookTransport', () => {
  let server: http.Server | null = null;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it('POSTs a signed body that a receiver can verify, without following redirects', async () => {
    const secret = generateWebhookSecret();
    const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        if (req.url === '/redirect') {
          res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const transport = new HttpWebhookTransport({ allowHttp: true, allowPrivate: true });
    const body = JSON.stringify({ id: 'evt_1', type: WEBHOOK_TEST_EVENT });
    const res = await transport.post(`http://127.0.0.1:${port}/hook`, body, webhookHeaders(secret, 'evt_1', body), 2_000);
    expect(res.status).toBe(200);
    expect(res.body).toBe('ok');
    const got = received[0];
    expect(got?.body).toBe(body);
    expect(got?.headers['content-type']).toBe('application/json');
    expect(
      verifyWebhook(
        [secret],
        { id: String(got?.headers['webhook-id']), timestamp: String(got?.headers['webhook-timestamp']), signature: String(got?.headers['webhook-signature']) },
        got?.body ?? '',
      ),
    ).toBe(true);

    const redirected = await transport.post(`http://127.0.0.1:${port}/redirect`, body, {}, 2_000);
    expect(redirected.status).toBe(302);
    expect(received).toHaveLength(2);
  });

  it('refuses private destinations when the policy forbids them', async () => {
    const transport = new HttpWebhookTransport({ allowHttp: true, allowPrivate: false });
    await expect(transport.post('http://127.0.0.1:9/hook', '{}', {}, 1_000)).rejects.toBeInstanceOf(WebhookUrlError);
  });

  it('times out slow receivers', async () => {
    server = http.createServer(() => {
      /* never responds */
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const transport = new HttpWebhookTransport({ allowHttp: true, allowPrivate: true });
    await expect(transport.post(`http://127.0.0.1:${port}/`, '{}', {}, 150)).rejects.toThrow(/Timed out/);
    server.closeAllConnections();
  });
});
