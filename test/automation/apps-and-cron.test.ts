import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { AUTOMATION_APPS, findApp, publicAppCatalog } from '../../src/catalog/automation-apps.js';
import { buildAppRequest, isAppNode, resolveParams, runAppNode } from '../../src/services/automation-app-connectors.js';
import { nextCronRun, nextCronRuns, parseCron, scheduleRuleFromGraph, scheduleRuleFromNode } from '../../src/services/automation-cron.js';

function req(appKey: string, opKey: string, params: Record<string, unknown>, cred: Record<string, unknown> | null = { apiKey: 'k' }, json = {}) {
  const app = findApp(appKey)!;
  const op = app.operations.find((o) => o.key === opKey)!;
  return buildAppRequest(app, op, resolveParams(op, params, json), cred);
}

describe('app catalog integrity', () => {
  it('has unique app and operation keys', () => {
    const keys = AUTOMATION_APPS.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const app of AUTOMATION_APPS) {
      const ops = app.operations.map((o) => o.key);
      expect(new Set(ops).size, app.key).toBe(ops.length);
    }
    expect(AUTOMATION_APPS.length).toBeGreaterThanOrEqual(50);
    expect(publicAppCatalog().reduce((n, a) => n + a.operations.length, 0)).toBeGreaterThanOrEqual(180);
  });

  it('every path placeholder is fed by a param or derived value', () => {
    for (const app of AUTOMATION_APPS) {
      for (const op of app.operations) {
        const placeholders = [...op.path.matchAll(/\{([A-Za-z0-9_]+)\*?\}/g)].map((m) => m[1]!);
        const derived = Object.keys(op.pathValues?.({ email_address: 'a@b.c' }) ?? {});
        for (const ph of placeholders) {
          expect(op.params.some((p) => p.key === ph) || derived.includes(ph), `${app.key}.${op.key} {${ph}}`).toBe(true);
        }
      }
    }
  });

  it('builds a request for every operation with placeholder values', () => {
    const cred = { apiKey: 'k', apiSecret: 's', username: 'u', password: 'p', baseUrl: 'https://example.test' };
    for (const app of AUTOMATION_APPS) {
      for (const op of app.operations) {
        const params: Record<string, unknown> = {};
        for (const p of op.params) {
          params[p.key] =
            p.type === 'json' ? '{"a":1}' : p.type === 'number' ? '1' : p.type === 'boolean' ? 'true' : p.key.toLowerCase().includes('url') ? 'https://hooks.example.test/x' : 'x';
        }
        const r = buildAppRequest(app, op, resolveParams(op, params, {}), cred);
        expect(r.url, `${app.key}.${op.key}`).toMatch(/^https?:\/\//);
        expect(r.url).not.toMatch(/\{[A-Za-z.|]+\}/);
      }
    }
  });
});

describe('app request builder', () => {
  it('slack: bearer + json body with expressions', () => {
    const r = req('slack', 'postMessage', { channel: '#sales', text: 'Deal {{ $json.name }} won' }, { apiKey: 'xoxb-1' }, { name: 'Acme' });
    expect(r.url).toBe('https://slack.com/api/chat.postMessage');
    expect(r.headers.Authorization).toBe('Bearer xoxb-1');
    expect(JSON.parse(r.body!)).toEqual({ channel: '#sales', text: 'Deal Acme won' });
  });

  it('stripe: form encoding with bracket keys', () => {
    const r = req('stripe', 'paymentLink', { price: 'price_1', quantity: '2' });
    expect(r.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(decodeURIComponent(r.body!)).toBe('line_items[0][price]=price_1&line_items[0][quantity]=2');
  });

  it('twilio: credential in base URL + basic auth', () => {
    const r = req('twilio', 'sendSms', { To: '+1', From: '+2', Body: 'hi' }, { username: 'AC123', password: 'tok' });
    expect(r.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
    expect(r.headers.Authorization).toBe(`Basic ${Buffer.from('AC123:tok').toString('base64')}`);
  });

  it('mailchimp: derived md5 email hash, email not leaked to query', () => {
    const r = req('mailchimp', 'getMember', { listId: 'L1', email_address: 'Ada@Example.com ' }, { apiKey: 'k', username: 'x', baseUrl: 'https://us1.api.mailchimp.com' });
    const hash = createHash('md5').update('ada@example.com').digest('hex');
    expect(r.url).toBe(`https://us1.api.mailchimp.com/3.0/lists/L1/members/${hash}`);
  });

  it('hubspot: properties.$ merges extra properties', () => {
    const r = req('hubspot', 'createContact', { email: 'a@b.co', firstname: 'Ada', extra: '{"lifecyclestage":"lead"}' });
    expect(JSON.parse(r.body!)).toEqual({ properties: { email: 'a@b.co', firstname: 'Ada', lifecyclestage: 'lead' } });
  });

  it('linear + monday: graphql documents keep the query', () => {
    const linear = JSON.parse(req('linear', 'createIssue', { teamId: 'T', title: 'Bug' }).body!);
    expect(linear.query).toContain('issueCreate');
    expect(linear.variables).toEqual({ input: { teamId: 'T', title: 'Bug' } });
    const monday = JSON.parse(req('monday', 'createItem', { board: 42, name: 'Row', cols: '{"status":"Done"}' }).body!);
    expect(monday.query).toContain('create_item');
    expect(monday.variables).toEqual({ board: '42', name: 'Row', cols: '{"status":"Done"}' });
  });

  it('supabase: raw filter + query params, auth headers', () => {
    const r = req('supabase', 'select', { table: 'leads', filter: 'status=eq.open' }, { apiKey: 'srv', baseUrl: 'https://p.supabase.co' });
    expect(r.url).toBe('https://p.supabase.co/rest/v1/leads?status=eq.open&select=*');
    expect(r.headers.apikey).toBe('srv');
  });

  it('ntfy: optional token omitted, text body and header params', () => {
    const r = req('ntfy', 'publish', { topic: 'alerts', message: 'Server down', Title: 'Ops' }, null);
    expect(r.url).toBe('https://ntfy.sh/alerts');
    expect(r.headers.Authorization).toBeUndefined();
    expect(r.headers.Title).toBe('Ops');
    expect(r.body).toBe('Server down');
  });

  it('query-key auth and missing required params', () => {
    const r = req('pipedrive', 'searchPersons', { term: 'ada' }, { apiKey: 'tok' });
    expect(r.url).toBe('https://api.pipedrive.com/v1/persons/search?term=ada&api_token=tok');
    expect(() => req('github', 'createIssue', { owner: 'o', repo: 'r' })).toThrow(/Title/);
  });

  it('runAppNode: simplify, targetKey, ok:false and HTTP errors', async () => {
    expect(isAppNode('app.slack')).toBe(true);
    expect(isAppNode('app.nope')).toBe(false);
    const node = { id: 'n', type: 'app.slack', position: { x: 0, y: 0 }, data: { operation: 'postMessage', credentialId: 'c', params: { channel: 'C1', text: 'hi' } } };
    const deps = (body: unknown, status = 200) => ({
      resolveCredential: async () => ({ apiKey: 'xoxb' }),
      fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
    });
    const ok = await runAppNode(node as never, 'app.slack', { keep: 1 }, deps({ ok: true, ts: '1.2', channel: 'C1', extra: true }));
    expect(ok.json).toEqual({ keep: 1, slack: { ts: '1.2', channel: 'C1' } });
    await expect(runAppNode(node as never, 'app.slack', {}, deps({ ok: false, error: 'channel_not_found' }))).rejects.toThrow(/channel_not_found/);
    await expect(runAppNode(node as never, 'app.slack', {}, deps({ error: { message: 'nope' } }, 401))).rejects.toThrow(/401.*nope/);
    const raw = await runAppNode({ ...node, data: { ...node.data, simplify: false, targetKey: 'res' } } as never, 'app.slack', {}, deps({ ok: true, ts: '9' }));
    expect(raw.json.res).toEqual({ ok: true, ts: '9' });
    await expect(runAppNode({ ...node, data: { operation: 'postMessage', params: {} } } as never, 'app.slack', {}, deps({}))).rejects.toThrow(/pick a connection/);
  });
});

describe('cron schedules', () => {
  it('parses fields, names, steps and macros', () => {
    const c = parseCron('*/15 9-17 * JAN-MAR MON-FRI');
    expect([...c.minute.values]).toEqual([0, 15, 30, 45]);
    expect(c.hour.values.has(17)).toBe(true);
    expect([...c.month.values]).toEqual([1, 2, 3]);
    expect([...c.dow.values]).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron('@daily').hour.values.has(0)).toBe(true);
    expect(() => parseCron('61 * * * *')).toThrow();
    expect(() => parseCron('* * *')).toThrow();
  });

  it('computes next runs in a time zone', () => {
    const after = new Date('2026-03-02T00:00:00Z'); // Monday
    expect(nextCronRun('0 9 * * *', 'UTC', after)!.toISOString()).toBe('2026-03-02T09:00:00.000Z');
    expect(nextCronRun('0 9 * * *', 'Asia/Kolkata', after)!.toISOString()).toBe('2026-03-02T03:30:00.000Z');
    expect(nextCronRun('30 8 * * 1-5', 'America/New_York', new Date('2026-03-06T20:00:00Z'))!.toISOString()).toBe('2026-03-09T12:30:00.000Z');
    expect(nextCronRun('0 0 1 * *', 'UTC', after)!.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    const five = nextCronRuns('0 */6 * * *', 'UTC', 5, after);
    expect(five.map((d) => d.getUTCHours())).toEqual([6, 12, 18, 0, 6]);
  });

  it('handles day-of-month OR day-of-week like standard cron', () => {
    const d = nextCronRun('0 12 13 * 5', 'UTC', new Date('2026-02-01T00:00:00Z'))!;
    expect(d.toISOString()).toBe('2026-02-06T12:00:00.000Z');
  });

  it('builds rules from schedule trigger settings', () => {
    expect(scheduleRuleFromNode({ mode: 'daily', time: '07:45', timezone: 'Europe/Berlin' })).toEqual({ cron: '45 7 * * *', timezone: 'Europe/Berlin' });
    expect(scheduleRuleFromNode({ mode: 'daily', time: '9:00', weekdaysOnly: true })!.cron).toBe('0 9 * * 1-5');
    expect(scheduleRuleFromNode({ mode: 'weekly', time: '10:00', days: [5, 1, 1] })!.cron).toBe('0 10 * * 1,5');
    expect(scheduleRuleFromNode({ mode: 'monthly', time: '06:00', dayOfMonth: 40 })!.cron).toBe('0 6 31 * *');
    expect(scheduleRuleFromNode({ mode: 'hourly', minute: 5 })!.cron).toBe('5 * * * *');
    expect(scheduleRuleFromNode({ mode: 'interval' })).toBeNull();
    expect(scheduleRuleFromNode({ mode: 'daily', timezone: 'Mars/Base' })!.timezone).toBe('UTC');
    expect(() => scheduleRuleFromNode({ mode: 'cron', cron: 'bad' })).toThrow();
    const graph = { nodes: [{ id: 't', type: 'automation', data: { nodeType: 'trigger.schedule', mode: 'cron', cron: '0 8 * * MON' } }], edges: [] };
    expect(scheduleRuleFromGraph(graph)).toEqual({ cron: '0 8 * * MON', timezone: 'UTC' });
    expect(scheduleRuleFromGraph({ nodes: [{ id: 't', type: 'trigger.schedule', data: { mode: 'cron', cron: 'nope' } }] })).toBeNull();
  });
});

describe('map filter', () => {
  it('plucks a field from each item', async () => {
    const { renderTemplate } = await import('../../src/services/automation-expressions.js');
    expect(renderTemplate("{{ $json.items | map:'title' | join:' / ' }}", { items: [{ title: 'A' }, { title: 'B' }] })).toBe('A / B');
    expect(renderTemplate("{{ $json.items | map:'user.name' | first }}", { items: [{ user: { name: 'Ada' } }] })).toBe('Ada');
  });
});
