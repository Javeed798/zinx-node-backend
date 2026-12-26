import {
  type BusyInterval,
  CalendarEventGoneError,
  type CalendarEventInput,
  type CalendarEventRef,
  type CalendarProvider,
  type FetchLike,
  type OAuthTokens,
  providerError,
  send,
} from './calendar-provider.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = ['offline_access', 'openid', 'email', 'User.Read', 'Calendars.ReadWrite'];
const BUSY_STATES = new Set(['busy', 'oof', 'tentative', 'workingElsewhere']);
const MAX_PAGES = 20;

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
type GraphEvent = { start: { dateTime: string }; end: { dateTime: string }; showAs?: string; isCancelled?: boolean };

/** Microsoft 365 / Outlook adapter over Microsoft Graph (default calendar). */
export class MicrosoftCalendarProvider implements CalendarProvider {
  readonly id = 'microsoft' as const;
  readonly label = 'Microsoft Outlook';

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly tenant = 'common',
    private readonly fetcher: FetchLike = fetch,
  ) {}

  private get authority() {
    return `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0`;
  }

  authorizeUrl(input: { state: string; codeChallenge: string; redirectUri: string; loginHint?: string | null }): string {
    const url = new URL(`${this.authority}/authorize`);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: input.redirectUri,
      scope: SCOPES.join(' '),
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
      ...(input.loginHint ? { login_hint: input.loginHint } : {}),
    }).toString();
    return url.toString();
  }

  async exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }) {
    const tokens = this.tokens(await this.token({ grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri }));
    const me = (await (await this.api(tokens.accessToken, 'GET', '/me?$select=mail,userPrincipalName')).json()) as { mail?: string | null; userPrincipalName?: string };
    return { ...tokens, accountEmail: me.mail ?? me.userPrincipalName ?? null };
  }

  /** Microsoft rotates refresh tokens: the caller must persist the returned one. */
  async refresh(refreshToken: string): Promise<OAuthTokens> {
    return this.tokens(await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken }));
  }

  async freeBusy(accessToken: string, from: Date, to: Date): Promise<BusyInterval[]> {
    const out: BusyInterval[] = [];
    let next: string | null =
      `${GRAPH}/me/calendarView?` +
      new URLSearchParams({ startDateTime: from.toISOString(), endDateTime: to.toISOString(), $select: 'start,end,showAs,isCancelled', $top: '200' }).toString();
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const res = await send(this.fetcher, 'microsoft', next, { headers: { authorization: `Bearer ${accessToken}`, prefer: 'outlook.timezone="UTC"' } });
      if (!res.ok) throw await providerError('microsoft', res);
      const body = (await res.json()) as { value: GraphEvent[]; '@odata.nextLink'?: string };
      for (const e of body.value) {
        if (e.isCancelled || !BUSY_STATES.has(e.showAs ?? 'busy')) continue;
        out.push({ start: utc(e.start.dateTime), end: utc(e.end.dateTime) });
      }
      next = body['@odata.nextLink'] ?? null;
    }
    return out;
  }

  async upsertEvent(accessToken: string, input: { key: string; existingId: string | null; event: CalendarEventInput }): Promise<CalendarEventRef> {
    const payload = toGraphEvent(input.event);
    if (input.existingId) {
      try {
        await this.api(accessToken, 'PATCH', `/me/events/${encodeURIComponent(input.existingId)}`, payload);
        return { id: input.existingId };
      } catch (error) {
        if (!(error instanceof CalendarEventGoneError)) throw error;
      }
    }
    // Graph de-duplicates creates that carry the same transactionId, so retries are safe.
    const res = await this.api(accessToken, 'POST', '/me/events', { ...payload, transactionId: input.existingId ? `${input.key}-${Date.now()}` : input.key });
    const created = (await res.json()) as { id: string };
    return { id: created.id };
  }

  async deleteEvent(accessToken: string, eventId: string): Promise<void> {
    try {
      await this.api(accessToken, 'DELETE', `/me/events/${encodeURIComponent(eventId)}`);
    } catch (error) {
      if (!(error instanceof CalendarEventGoneError)) throw error;
    }
  }

  private async token(params: Record<string, string>): Promise<TokenResponse> {
    const res = await send(this.fetcher, 'microsoft', `${this.authority}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: this.clientId, client_secret: this.clientSecret, scope: SCOPES.join(' ') }).toString(),
    });
    if (!res.ok) throw await providerError('microsoft', res);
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
    const res = await send(this.fetcher, 'microsoft', `${GRAPH}${path}`, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw await providerError('microsoft', res);
    return res;
  }
}

/** Graph returns UTC wall time without an offset when `outlook.timezone="UTC"` is requested. */
function utc(dateTime: string): Date {
  return new Date(/[zZ]|[+-]\d\d:\d\d$/.test(dateTime) ? dateTime : `${dateTime}Z`);
}

function toGraphEvent(event: CalendarEventInput) {
  return {
    subject: event.title,
    body: { contentType: 'text', content: event.joinUrl ? `${event.description}\n\nJoin: ${event.joinUrl}` : event.description },
    start: { dateTime: event.start.toISOString().replace('Z', ''), timeZone: 'UTC' },
    end: { dateTime: event.end.toISOString().replace('Z', ''), timeZone: 'UTC' },
    location: { displayName: event.location ?? (event.joinUrl ? 'Holqen interview room' : '') },
    showAs: 'busy',
    isReminderOn: true,
  };
}
