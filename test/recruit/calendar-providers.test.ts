import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  CalendarAuthError,
  CalendarEventGoneError,
  type CalendarEventInput,
  CalendarTransientError,
  type FetchLike,
  mergeIntervals,
  pkcePair,
  providerError,
} from '../../src/recruit/calendar/calendar-provider.js';
import { eventKey, safeReturnPath } from '../../src/recruit/calendar/calendar-sync.service.js';
import { GoogleCalendarProvider } from '../../src/recruit/calendar/google-calendar.provider.js';
import { MicrosoftCalendarProvider } from '../../src/recruit/calendar/microsoft-calendar.provider.js';

type Call = { url: string; method: string; headers: Record<string, string>; body: string | null };

/** Scripted fetch: replies in order and records every request. */
function scripted(...replies: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { fetcher, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const empty = (status: number) => new Response(null, { status });

const event: CalendarEventInput = {
  title: 'Interview: Ada · Platform Engineer',
  description: 'System design',
  start: new Date('2027-01-05T10:00:00Z'),
  end: new Date('2027-01-05T11:00:00Z'),
  timezone: 'Europe/London',
  location: null,
  joinUrl: 'https://app.test/interview/1',
};

const idToken = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

describe('calendar provider helpers', () => {
  it('pkcePair produces an S256 challenge of its verifier', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  });

  it('maps provider failures onto the sync error taxonomy', async () => {
    expect(await providerError('g', new Response('{"error":"invalid_grant"}', { status: 400 }))).toBeInstanceOf(CalendarAuthError);
    expect(await providerError('g', empty(401))).toBeInstanceOf(CalendarAuthError);
    expect(await providerError('g', empty(404))).toBeInstanceOf(CalendarEventGoneError);
    expect(await providerError('g', empty(410))).toBeInstanceOf(CalendarEventGoneError);
    const limited = await providerError('g', new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }));
    expect(limited).toBeInstanceOf(CalendarTransientError);
    expect((limited as CalendarTransientError).retryAfterMs).toBe(30_000);
    expect(await providerError('g', new Response('{"reason":"rateLimitExceeded"}', { status: 403 }))).toBeInstanceOf(CalendarTransientError);
    expect(await providerError('g', empty(503))).toBeInstanceOf(CalendarTransientError);
    const bad = await providerError('g', new Response('bad request', { status: 400 }));
    expect(bad).not.toBeInstanceOf(CalendarAuthError);
    expect(bad).not.toBeInstanceOf(CalendarTransientError);
  });

  it('merges overlapping and touching intervals and drops empty ones', () => {
    const at = (h: number) => new Date(Date.UTC(2027, 0, 5, h));
    const merged = mergeIntervals([
      { start: at(13), end: at(14) },
      { start: at(9), end: at(10) },
      { start: at(10), end: at(11) },
      { start: at(9), end: at(9) },
      { start: at(13), end: at(13.5) },
    ]);
    expect(merged.map((m) => [m.start.getUTCHours(), m.end.getUTCHours()])).toEqual([
      [9, 11],
      [13, 14],
    ]);
  });

  it('event keys are stable, distinct and valid Google event ids', () => {
    const key = eventKey('c1', 'i1');
    expect(key).toBe(eventKey('c1', 'i1'));
    expect(key).not.toBe(eventKey('c1', 'i2'));
    expect(key).toMatch(/^[a-v0-9]{5,1024}$/);
  });

  it('only same-origin relative return paths survive', () => {
    expect(safeReturnPath('/org/1/w/2/people/recruiting/interviews?view=week')).toBe('/org/1/w/2/people/recruiting/interviews?view=week');
    for (const bad of ['https://evil.test/', '//evil.test/x', '/\\evil.test', 'javascript:alert(1)', '/ok\r\nLocation: x', `/${'a'.repeat(600)}`, '', null, undefined]) {
      expect(safeReturnPath(bad)).toBeNull();
    }
  });
});

describe('GoogleCalendarProvider', () => {
  it('builds an offline, consented, PKCE authorization URL', () => {
    const url = new URL(new GoogleCalendarProvider('cid', 'secret').authorizeUrl({ state: 's1', codeChallenge: 'ch', redirectUri: 'https://api.test/cb', loginHint: 'a@b.test' }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'cid',
      redirect_uri: 'https://api.test/cb',
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      state: 's1',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      login_hint: 'a@b.test',
    });
    expect(url.searchParams.get('scope')).toContain('calendar.events');
  });

  it('exchanges the code with the verifier and reads the email from the id_token', async () => {
    const { fetcher, calls } = scripted(json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'openid email', id_token: idToken({ email: 'ada@x.test' }) }));
    const tokens = await new GoogleCalendarProvider('cid', 'secret', fetcher).exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'https://api.test/cb' });
    expect(tokens).toMatchObject({ accessToken: 'at', refreshToken: 'rt', accountEmail: 'ada@x.test', scopes: ['openid', 'email'] });
    expect(tokens.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
    const form = new URLSearchParams(calls[0]!.body ?? '');
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: 'authorization_code', code: 'c', code_verifier: 'v', client_id: 'cid', client_secret: 'secret' });
  });

  it('treats a revoked refresh token as an auth error', async () => {
    const { fetcher } = scripted(new Response('{"error":"invalid_grant","error_description":"Token has been expired or revoked."}', { status: 400 }));
    await expect(new GoogleCalendarProvider('cid', 'secret', fetcher).refresh('rt')).rejects.toBeInstanceOf(CalendarAuthError);
  });

  it('treats network failures as transient', async () => {
    const { fetcher } = scripted(new TypeError('fetch failed'));
    await expect(new GoogleCalendarProvider('cid', 'secret', fetcher).freeBusy('at', new Date(), new Date())).rejects.toBeInstanceOf(CalendarTransientError);
  });

  it('reads busy intervals of the primary calendar', async () => {
    const { fetcher, calls } = scripted(json({ calendars: { primary: { busy: [{ start: '2027-01-05T09:00:00Z', end: '2027-01-05T09:30:00Z' }] } } }));
    const busy = await new GoogleCalendarProvider('cid', 'secret', fetcher).freeBusy('at', new Date('2027-01-05T00:00:00Z'), new Date('2027-01-06T00:00:00Z'));
    expect(busy).toEqual([{ start: new Date('2027-01-05T09:00:00Z'), end: new Date('2027-01-05T09:30:00Z') }]);
    expect(calls[0]!.headers.authorization).toBe('Bearer at');
    expect(JSON.parse(calls[0]!.body ?? '{}')).toMatchObject({ items: [{ id: 'primary' }] });
  });

  it('surfaces per-calendar free/busy errors as transient', async () => {
    const { fetcher } = scripted(json({ calendars: { primary: { errors: [{ reason: 'backendError' }] } } }));
    await expect(new GoogleCalendarProvider('cid', 'secret', fetcher).freeBusy('at', new Date(), new Date())).rejects.toBeInstanceOf(CalendarTransientError);
  });

  it('creates with the client-chosen id and never notifies attendees', async () => {
    const { fetcher, calls } = scripted(json({ id: 'key1' }));
    const ref = await new GoogleCalendarProvider('cid', 'secret', fetcher).upsertEvent('at', { key: 'key1', existingId: null, event });
    expect(ref).toEqual({ id: 'key1' });
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toContain('sendUpdates=none');
    const body = JSON.parse(calls[0]!.body ?? '{}');
    expect(body).toMatchObject({ id: 'key1', summary: event.title, status: 'confirmed', start: { dateTime: '2027-01-05T10:00:00.000Z', timeZone: 'Europe/London' } });
    expect(body.description).toContain('https://app.test/interview/1');
  });

  it('a retried create that already landed (409) becomes an update', async () => {
    const { fetcher, calls } = scripted(json({ error: 'duplicate' }, 409), json({ id: 'key1' }));
    const ref = await new GoogleCalendarProvider('cid', 'secret', fetcher).upsertEvent('at', { key: 'key1', existingId: null, event });
    expect(ref).toEqual({ id: 'key1' });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT']);
    expect(calls[1]!.url).toContain('/calendars/primary/events/key1');
  });

  it('updates in place and recreates under a fresh id when the event is gone', async () => {
    const ok = scripted(json({ id: 'key1' }));
    expect(await new GoogleCalendarProvider('cid', 'secret', ok.fetcher).upsertEvent('at', { key: 'key1', existingId: 'key1', event })).toEqual({ id: 'key1' });
    expect(ok.calls.map((c) => c.method)).toEqual(['PUT']);

    const gone = scripted(empty(404), json({ id: 'x' }));
    const ref = await new GoogleCalendarProvider('cid', 'secret', gone.fetcher).upsertEvent('at', { key: 'key1', existingId: 'key1', event });
    expect(gone.calls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(ref.id).not.toBe('key1');
    expect(ref.id.startsWith('key1')).toBe(true);
    expect(ref.id.slice('key1'.length)).toMatch(/^[a-v0-9]+$/);
  });

  it('deleting an already-deleted event succeeds', async () => {
    const { fetcher } = scripted(empty(410));
    await expect(new GoogleCalendarProvider('cid', 'secret', fetcher).deleteEvent('at', 'key1')).resolves.toBeUndefined();
  });
});

describe('MicrosoftCalendarProvider', () => {
  it('uses the tenant authority with PKCE and offline access', () => {
    const url = new URL(new MicrosoftCalendarProvider('cid', 'secret', 'contoso.onmicrosoft.com').authorizeUrl({ state: 's1', codeChallenge: 'ch', redirectUri: 'https://api.test/cb' }));
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toContain('offline_access');
    expect(url.searchParams.get('scope')).toContain('Calendars.ReadWrite');
  });

  it('exchanges the code and resolves the account email from Graph', async () => {
    const { fetcher, calls } = scripted(json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 }), json({ mail: null, userPrincipalName: 'ada@contoso.test' }));
    const tokens = await new MicrosoftCalendarProvider('cid', 'secret', 'common', fetcher).exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'https://api.test/cb' });
    expect(tokens).toMatchObject({ accessToken: 'at', refreshToken: 'rt', accountEmail: 'ada@contoso.test' });
    expect(new URLSearchParams(calls[0]!.body ?? '').get('code_verifier')).toBe('v');
    expect(calls[1]!.headers.authorization).toBe('Bearer at');
  });

  it('pages calendarView in UTC and keeps only time that blocks the user', async () => {
    const { fetcher, calls } = scripted(
      json({
        value: [
          { start: { dateTime: '2027-01-05T09:00:00.0000000' }, end: { dateTime: '2027-01-05T10:00:00.0000000' }, showAs: 'busy' },
          { start: { dateTime: '2027-01-05T11:00:00.0000000' }, end: { dateTime: '2027-01-05T12:00:00.0000000' }, showAs: 'free' },
          { start: { dateTime: '2027-01-05T12:00:00.0000000' }, end: { dateTime: '2027-01-05T13:00:00.0000000' }, showAs: 'busy', isCancelled: true },
        ],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=2',
      }),
      json({ value: [{ start: { dateTime: '2027-01-06T08:00:00.0000000' }, end: { dateTime: '2027-01-06T09:00:00.0000000' }, showAs: 'oof' }] }),
    );
    const busy = await new MicrosoftCalendarProvider('cid', 'secret', 'common', fetcher).freeBusy('at', new Date('2027-01-05T00:00:00Z'), new Date('2027-01-07T00:00:00Z'));
    expect(busy).toEqual([
      { start: new Date('2027-01-05T09:00:00Z'), end: new Date('2027-01-05T10:00:00Z') },
      { start: new Date('2027-01-06T08:00:00Z'), end: new Date('2027-01-06T09:00:00Z') },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers.prefer).toBe('outlook.timezone="UTC"');
    expect(calls[1]!.url).toContain('skiptoken=2');
  });

  it('creates with a transactionId so retries de-duplicate', async () => {
    const { fetcher, calls } = scripted(json({ id: 'AAMk1' }, 201));
    const ref = await new MicrosoftCalendarProvider('cid', 'secret', 'common', fetcher).upsertEvent('at', { key: 'key1', existingId: null, event });
    expect(ref).toEqual({ id: 'AAMk1' });
    const body = JSON.parse(calls[0]!.body ?? '{}');
    expect(body).toMatchObject({ transactionId: 'key1', subject: event.title, start: { dateTime: '2027-01-05T10:00:00.000', timeZone: 'UTC' } });
  });

  it('patches existing events and recreates them when deleted remotely', async () => {
    const { fetcher, calls } = scripted(empty(404), json({ id: 'AAMk2' }, 201));
    const ref = await new MicrosoftCalendarProvider('cid', 'secret', 'common', fetcher).upsertEvent('at', { key: 'key1', existingId: 'AAMk1', event });
    expect(ref).toEqual({ id: 'AAMk2' });
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'POST']);
    expect(JSON.parse(calls[1]!.body ?? '{}').transactionId).not.toBe('key1');
  });

  it('maps throttling with Retry-After to a transient error', async () => {
    const { fetcher } = scripted(new Response('{"error":{"code":"ApplicationThrottled"}}', { status: 429, headers: { 'retry-after': '12' } }));
    const error = await new MicrosoftCalendarProvider('cid', 'secret', 'common', fetcher).freeBusy('at', new Date(), new Date()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CalendarTransientError);
    expect((error as CalendarTransientError).retryAfterMs).toBe(12_000);
  });
});
