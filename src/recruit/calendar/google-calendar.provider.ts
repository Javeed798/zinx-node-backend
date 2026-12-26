import {
  type BusyInterval,
  CalendarEventGoneError,
  type CalendarEventInput,
  type CalendarEventRef,
  type CalendarProvider,
  CalendarTransientError,
  type FetchLike,
  type OAuthTokens,
  providerError,
  send,
} from './calendar-provider.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3';
const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.freebusy'];

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number; scope?: string; id_token?: string };

/** Google Calendar v3 adapter (primary calendar). */
export class GoogleCalendarProvider implements CalendarProvider {
  readonly id = 'google' as const;
  readonly label = 'Google Calendar';

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetcher: FetchLike = fetch,
  ) {}

  authorizeUrl(input: { state: string; codeChallenge: string; redirectUri: string; loginHint?: string | null }): string {
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: input.redirectUri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      // Offline + consent so Google always returns a refresh token, even on reconnect.
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
      ...(input.loginHint ? { login_hint: input.loginHint } : {}),
    }).toString();
    return url.toString();
  }

  async exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }) {
    const body = await this.token({ grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri });
    return { ...this.tokens(body), accountEmail: emailFromIdToken(body.id_token) };
  }

  async refresh(refreshToken: string): Promise<OAuthTokens> {
    return this.tokens(await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken }));
  }

  async freeBusy(accessToken: string, from: Date, to: Date): Promise<BusyInterval[]> {
    const res = await this.api(accessToken, 'POST', '/freeBusy', { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] });
    const body = (await res.json()) as { calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason: string }[] }> };
    const primary = body.calendars?.primary;
    if (primary?.errors?.length) throw new CalendarTransientError(`google: free/busy ${primary.errors.map((e) => e.reason).join(', ')}`);
    return (primary?.busy ?? []).map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
  }

  async upsertEvent(accessToken: string, input: { key: string; existingId: string | null; event: CalendarEventInput }): Promise<CalendarEventRef> {
    const payload = toGoogleEvent(input.event);
    if (input.existingId) {
      try {
        await this.api(accessToken, 'PUT', `/calendars/primary/events/${encodeURIComponent(input.existingId)}?sendUpdates=none`, payload);
        return { id: input.existingId };
      } catch (error) {
        if (!(error instanceof CalendarEventGoneError)) throw error;
      }
    }
    // Client-chosen ids make creation idempotent: a retry after a lost response gets 409.
    // A deleted event keeps its id reserved, so a recreate after deletion uses a fresh suffix.
    const id = input.existingId === input.key ? `${input.key}r${Date.now().toString(32)}` : input.key;
    const res = await send(this.fetcher, 'google', `${API}/calendars/primary/events?sendUpdates=none`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, id }),
    });
    if (res.status === 409) {
      await this.api(accessToken, 'PUT', `/calendars/primary/events/${id}?sendUpdates=none`, payload);
      return { id };
    }
    if (!res.ok) throw await providerError('google', res);
    return { id };
  }

  async deleteEvent(accessToken: string, eventId: string): Promise<void> {
    try {
      await this.api(accessToken, 'DELETE', `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=none`);
    } catch (error) {
      if (!(error instanceof CalendarEventGoneError)) throw error;
    }
  }

  async revoke(token: string): Promise<void> {
    await send(this.fetcher, 'google', `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => undefined);
  }

  private async token(params: Record<string, string>): Promise<TokenResponse> {
    const res = await send(this.fetcher, 'google', TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: this.clientId, client_secret: this.clientSecret }).toString(),
    });
    if (!res.ok) throw await providerError('google', res);
    return (await res.json()) as TokenResponse;
  }

  private tokens(body: TokenResponse): OAuthTokens {
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? null,
      expiresAt: new Date(Date.now() + body.expires_in * 1000),
      scopes: (body.scope ?? '').split(' ').filter(Boolean),
    };
  }

  private async api(accessToken: string, method: string, path: string, body?: unknown): Promise<Response> {
    const res = await send(this.fetcher, 'google', `${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw await providerError('google', res);
    return res;
  }
}

function toGoogleEvent(event: CalendarEventInput) {
  return {
    summary: event.title,
    description: event.joinUrl ? `${event.description}\n\nJoin: ${event.joinUrl}` : event.description,
    location: event.location ?? event.joinUrl ?? undefined,
    start: { dateTime: event.start.toISOString(), timeZone: event.timezone },
    end: { dateTime: event.end.toISOString(), timeZone: event.timezone },
    // A deleted event keeps its id; writing `confirmed` revives it instead of leaving it cancelled.
    status: 'confirmed',
    transparency: 'opaque',
    source: event.joinUrl ? { title: 'Holqen interview room', url: event.joinUrl } : undefined,
  };
}

/** The id_token comes straight from the token endpoint over TLS, so its claims are trusted (OIDC §3.1.3.7). */
function emailFromIdToken(idToken: string | undefined): string | null {
  const payload = idToken?.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: string };
    return typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}
