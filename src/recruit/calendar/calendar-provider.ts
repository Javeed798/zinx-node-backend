import { createHash, randomBytes } from 'node:crypto';

export type CalendarProviderId = 'google' | 'microsoft';

export type OAuthTokens = {
  accessToken: string;
  /** Providers may omit it on refresh; callers keep the previous one. */
  refreshToken: string | null;
  expiresAt: Date;
  scopes: string[];
};

export type BusyInterval = { start: Date; end: Date };

export type CalendarEventInput = {
  title: string;
  description: string;
  start: Date;
  end: Date;
  timezone: string;
  location: string | null;
  joinUrl: string | null;
};

/** Remote event written by the reconciler; `id` is ours to choose where the provider allows. */
export type CalendarEventRef = { id: string };

/** The refresh token was revoked or expired: the user must reconnect. Never retried. */
export class CalendarAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalendarAuthError';
  }
}

/** Rate limits, 5xx and network failures: retried with backoff. */
export class CalendarTransientError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'CalendarTransientError';
  }
}

/** The remote event no longer exists (deleted by the user). Updates recreate it. */
export class CalendarEventGoneError extends Error {
  constructor() {
    super('Calendar event not found');
    this.name = 'CalendarEventGoneError';
  }
}

/**
 * Port for an external calendar (adapter per provider). Implementations are stateless:
 * tokens are passed in, persisted and refreshed by `CalendarSyncService`.
 */
export interface CalendarProvider {
  readonly id: CalendarProviderId;
  readonly label: string;
  authorizeUrl(input: { state: string; codeChallenge: string; redirectUri: string; loginHint?: string | null }): string;
  exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<OAuthTokens & { accountEmail: string | null }>;
  refresh(refreshToken: string): Promise<OAuthTokens>;
  freeBusy(accessToken: string, from: Date, to: Date): Promise<BusyInterval[]>;
  /** Creates or replaces the event. `key` is stable per (connection, interview) for idempotent retries. */
  upsertEvent(accessToken: string, input: { key: string; existingId: string | null; event: CalendarEventInput }): Promise<CalendarEventRef>;
  deleteEvent(accessToken: string, eventId: string): Promise<void>;
  revoke?(token: string): Promise<void>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** PKCE (RFC 7636, S256). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** Maps a provider HTTP failure onto the sync error taxonomy. */
export async function providerError(provider: string, res: Response): Promise<Error> {
  const text = await res.text().catch(() => '');
  const detail = text.slice(0, 300);
  if (res.status === 401 || (res.status === 400 && /invalid_grant|interaction_required|consent_required/.test(text))) {
    return new CalendarAuthError(`${provider}: authorization is no longer valid`);
  }
  if (res.status === 404 || res.status === 410) return new CalendarEventGoneError();
  if (res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimit|quota/i.test(text))) {
    const retryAfter = Number(res.headers.get('retry-after'));
    return new CalendarTransientError(`${provider}: ${res.status} ${detail}`, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null);
  }
  return new Error(`${provider}: ${res.status} ${detail}`);
}

/** Network errors (DNS, reset, timeout) are transient by definition. */
export async function send(fetcher: FetchLike, provider: string, url: string, init: RequestInit, timeoutMs = 15_000): Promise<Response> {
  try {
    return await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new CalendarTransientError(`${provider}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Merges overlapping or touching intervals (providers may return them split per calendar). */
export function mergeIntervals(intervals: readonly BusyInterval[]): BusyInterval[] {
  const sorted = [...intervals].filter((i) => i.end > i.start).sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: BusyInterval[] = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && item.start.getTime() <= last.end.getTime()) {
      if (item.end > last.end) last.end = item.end;
    } else out.push({ start: new Date(item.start), end: new Date(item.end) });
  }
  return out;
}
