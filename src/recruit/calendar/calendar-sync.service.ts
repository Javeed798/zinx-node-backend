import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { Actor } from '../../types/actor.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { SecretBox } from '../infra/secret-box.js';
import type { RecruitAccess } from '../recruit-access.js';
import {
  CalendarAuthError,
  type CalendarEventInput,
  type CalendarProvider,
  type CalendarProviderId,
  CalendarTransientError,
  mergeIntervals,
  pkcePair,
} from './calendar-provider.js';

const STATE_TTL_MS = 10 * 60_000;
const SYNC_INTERVAL_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const REFRESH_SKEW_MS = 2 * 60_000;
const BUSY_HORIZON_DAYS = 60;
const EVENT_HORIZON_DAYS = 180;
const MAX_EVENTS_PER_SYNC = 200;
const CLAIM_BATCH = 20;

type ConnectionRow = {
  id: string;
  workspaceId: string;
  userId: string;
  provider: CalendarProviderId;
  accessToken: string;
  refreshToken: string | null;
  tokenExpiresAt: string;
  syncBusy: boolean;
  pushEvents: boolean;
  consecutiveFailures: number;
};

type DesiredInterview = {
  id: string;
  title: string;
  type: string;
  format: string;
  status: string;
  startsAt: string;
  endsAt: string;
  timezone: string | null;
  location: string | null;
  jobTitle: string;
  candidateName: string;
  organizerName: string;
};

const CONNECTION_COLUMNS = `id, workspace_id AS "workspaceId", user_id AS "userId", provider, access_token AS "accessToken", refresh_token AS "refreshToken",
  token_expires_at AS "tokenExpiresAt", sync_busy AS "syncBusy", push_events AS "pushEvents", consecutive_failures AS "consecutiveFailures"`;

const PUBLIC_COLUMNS = `id, provider, account_email AS "accountEmail", status, sync_busy AS "syncBusy", push_events AS "pushEvents",
  busy_synced_at AS "busySyncedAt", events_synced_at AS "eventsSyncedAt", next_sync_at AS "nextSyncAt", last_error AS "lastError",
  consecutive_failures AS "consecutiveFailures", created_at AS "createdAt"`;

const hashState = (state: string) => createHash('sha256').update(state).digest('hex');

export type CalendarSyncOptions = {
  /** Public origin of this API (OAuth redirect URIs are registered against it). */
  apiPublicUrl: string;
  frontendUrl: string;
  now?: () => number;
};

export type SyncOutcome = { status: 'synced' | 'reauth_required' | 'retrying'; created: number; updated: number; deleted: number; busyBlocks: number };

/**
 * Two-way calendar sync for interviewers.
 * - Read side: provider free/busy is imported into `ats_busy_blocks` (a local read model), so
 *   slot search and conflict checks never call a provider on the request path.
 * - Write side: a level-triggered reconciler compares the interviews a user is on with what was
 *   last written (fingerprints) and creates, updates or deletes remote events. Missed triggers,
 *   crashes and manual edits all converge on the next pass.
 * - Provider calls never run inside a database transaction.
 */
export class CalendarSyncService {
  private readonly providers: Map<CalendarProviderId, CalendarProvider>;
  private readonly now: () => number;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    providers: readonly CalendarProvider[],
    private readonly secrets: SecretBox,
    private readonly logger: Logger,
    private readonly options: CalendarSyncOptions,
  ) {
    this.providers = new Map(providers.map((p) => [p.id, p]));
    this.now = options.now ?? Date.now;
  }

  redirectUri(provider: CalendarProviderId): string {
    return `${this.options.apiPublicUrl.replace(/\/$/, '')}/api/v1/integrations/calendar/${provider}/callback`;
  }

  // --- Staff API --------------------------------------------------------------------

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const connections = await tx.query(
        `SELECT ${PUBLIC_COLUMNS} FROM ats_calendar_connections WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at`,
        [workspaceId, actor.userId],
      );
      return { providers: [...this.providers.values()].map((p) => ({ id: p.id, label: p.label })), connections };
    });
  }

  async connect(actor: Actor, workspaceId: string, body: { provider: CalendarProviderId; returnTo?: string | null }) {
    const provider = this.provider(body.provider);
    const returnTo = safeReturnPath(body.returnTo);
    const state = randomBytes(32).toString('hex');
    const { verifier, challenge } = pkcePair();
    const email = await this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      await tx.query(`DELETE FROM ats_calendar_oauth_states WHERE expires_at < now()`);
      await tx.query(
        `INSERT INTO ats_calendar_oauth_states (state_hash, workspace_id, user_id, provider, code_verifier, return_to, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [hashState(state), workspaceId, actor.userId, provider.id, this.secrets.seal(verifier), returnTo, new Date(this.now() + STATE_TTL_MS).toISOString()],
      );
      const [user] = await tx.query<{ email: string }>(`SELECT email FROM core_users WHERE id = $1`, [actor.userId]);
      return user?.email ?? null;
    });
    return { url: provider.authorizeUrl({ state, codeChallenge: challenge, redirectUri: this.redirectUri(provider.id), loginHint: email }) };
  }

  /**
   * OAuth redirect target. The `state` is the only credential here: single-use (deleted on
   * read), hashed at rest, bound to user + workspace + provider and valid for 10 minutes.
   * Always resolves to a frontend URL so the browser never lands on an API error page.
   */
  async completeConnect(providerId: string, query: { code?: string; state?: string; error?: string }): Promise<string> {
    const fallback = `${this.options.frontendUrl.replace(/\/$/, '')}/`;
    const state = query.state;
    if (!state || !/^[a-f0-9]{64}$/.test(state)) return `${fallback}?calendar=invalid`;
    const [pending] = await this.sql.run((tx) =>
      tx.query<{ workspaceId: string; userId: string; provider: string; codeVerifier: string; returnTo: string | null; expiresAt: string; organizationId: string }>(
        `DELETE FROM ats_calendar_oauth_states s USING core_workspaces w
          WHERE s.state_hash = $1 AND w.id = s.workspace_id
          RETURNING s.workspace_id AS "workspaceId", s.user_id AS "userId", s.provider, s.code_verifier AS "codeVerifier",
                    s.return_to AS "returnTo", s.expires_at AS "expiresAt", w.organization_id AS "organizationId"`,
        [hashState(state)],
      ),
    );
    if (!pending || pending.provider !== providerId || new Date(pending.expiresAt).getTime() < this.now()) return `${fallback}?calendar=expired`;
    const back = (outcome: string) => {
      const path = pending.returnTo ?? `/org/${pending.organizationId}/w/${pending.workspaceId}/people/recruiting/interviews`;
      return `${this.options.frontendUrl.replace(/\/$/, '')}${path}${path.includes('?') ? '&' : '?'}calendar=${outcome}&provider=${providerId}`;
    };
    const code = query.code;
    if (query.error || !code) return back(query.error === 'access_denied' ? 'denied' : 'error');

    const provider = this.providers.get(providerId as CalendarProviderId);
    if (!provider) return back('error');
    try {
      const tokens = await provider.exchangeCode({ code, codeVerifier: this.secrets.open(pending.codeVerifier), redirectUri: this.redirectUri(provider.id) });
      await this.sql.run((tx) =>
        tx.query(
          `INSERT INTO ats_calendar_connections (id, workspace_id, user_id, provider, account_email, access_token, refresh_token, token_expires_at, scopes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (workspace_id, user_id, provider) DO UPDATE
              SET account_email = EXCLUDED.account_email, access_token = EXCLUDED.access_token,
                  refresh_token = COALESCE(EXCLUDED.refresh_token, ats_calendar_connections.refresh_token),
                  token_expires_at = EXCLUDED.token_expires_at, scopes = EXCLUDED.scopes, status = 'active',
                  consecutive_failures = 0, last_error = NULL, next_sync_at = now(), updated_at = now()`,
          [
            randomUUID(),
            pending.workspaceId,
            pending.userId,
            provider.id,
            tokens.accountEmail,
            this.secrets.seal(tokens.accessToken),
            tokens.refreshToken ? this.secrets.seal(tokens.refreshToken) : null,
            tokens.expiresAt.toISOString(),
            tokens.scopes,
          ],
        ),
      );
      return back('connected');
    } catch (error) {
      this.logger.warn({ provider: providerId, err: message(error) }, 'calendar connect failed');
      return back('error');
    }
  }

  async update(actor: Actor, workspaceId: string, id: string, body: { syncBusy?: boolean; pushEvents?: boolean }) {
    await this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      await this.own(tx, workspaceId, actor.userId, id);
      await tx.query(
        `UPDATE ats_calendar_connections SET sync_busy = COALESCE($2, sync_busy), push_events = COALESCE($3, push_events), next_sync_at = now(), updated_at = now() WHERE id = $1`,
        [id, body.syncBusy ?? null, body.pushEvents ?? null],
      );
      if (body.syncBusy === false) await tx.query(`DELETE FROM ats_busy_blocks WHERE connection_id = $1`, [id]);
    });
    if (body.pushEvents === false) await this.removeRemoteEvents(id).catch((error: unknown) => this.logger.warn({ id, err: message(error) }, 'calendar event cleanup failed'));
    return this.syncNow(actor, workspaceId, id);
  }

  async syncNow(actor: Actor, workspaceId: string, id: string): Promise<SyncOutcome & { connection: unknown }> {
    const connection = await this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.own(tx, workspaceId, actor.userId, id);
      if (row.status !== 'active') throw new ConflictError('CALENDAR_REAUTH_REQUIRED', 'Reconnect this calendar to resume syncing');
      return (await tx.query<ConnectionRow>(`SELECT ${CONNECTION_COLUMNS} FROM ats_calendar_connections WHERE id = $1`, [id]))[0]!;
    });
    const outcome = await this.syncConnection(connection);
    const [view] = await this.sql.read((tx) => tx.query(`SELECT ${PUBLIC_COLUMNS} FROM ats_calendar_connections WHERE id = $1`, [id]));
    return { ...outcome, connection: view };
  }

  /** Removes events we created (best effort), revokes the grant and deletes the connection. */
  async disconnect(actor: Actor, workspaceId: string, id: string) {
    const row = await this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      await this.own(tx, workspaceId, actor.userId, id);
      return (await tx.query<ConnectionRow>(`SELECT ${CONNECTION_COLUMNS} FROM ats_calendar_connections WHERE id = $1`, [id]))[0]!;
    });
    await this.removeRemoteEvents(id).catch((error: unknown) => this.logger.warn({ id, err: message(error) }, 'calendar event cleanup failed'));
    const provider = this.providers.get(row.provider);
    if (provider?.revoke) await provider.revoke(this.secrets.open(row.refreshToken ?? row.accessToken)).catch(() => undefined);
    await this.sql.run((tx) => tx.query(`DELETE FROM ats_calendar_connections WHERE id = $1`, [id]));
    return { ok: true };
  }

  // --- Background ---------------------------------------------------------------------

  /**
   * One scheduler pass: marks connections whose interviews changed since their last event
   * sync as due, then claims up to a batch of due connections (SKIP LOCKED lease: every
   * instance can run this concurrently) and syncs them.
   */
  async tick(): Promise<{ claimed: number; failed: number }> {
    if (this.providers.size === 0) return { claimed: 0, failed: 0 };
    const claimed = await this.sql.run(async (tx) => {
      await tx.query(
        `UPDATE ats_calendar_connections c SET next_sync_at = now()
          WHERE c.status = 'active' AND c.push_events AND c.next_sync_at > now() AND c.consecutive_failures = 0
            AND EXISTS (SELECT 1 FROM ats_interview_participants p JOIN ats_interviews i ON i.id = p.interview_id
                         WHERE p.user_id = c.user_id AND i.workspace_id = c.workspace_id
                           AND i.updated_at > COALESCE(c.events_synced_at, 'epoch'::timestamptz))`,
      );
      return tx.query<ConnectionRow>(
        `UPDATE ats_calendar_connections SET next_sync_at = now() + interval '5 minutes'
          WHERE id IN (SELECT id FROM ats_calendar_connections
                        WHERE status = 'active' AND next_sync_at <= now() AND provider = ANY($1::text[])
                        ORDER BY next_sync_at LIMIT ${CLAIM_BATCH} FOR UPDATE SKIP LOCKED)
          RETURNING ${CONNECTION_COLUMNS}`,
        [[...this.providers.keys()]],
      );
    });
    let failed = 0;
    for (const connection of claimed) {
      const outcome = await this.syncConnection(connection);
      if (outcome.status !== 'synced') failed += 1;
    }
    return { claimed: claimed.length, failed };
  }

  async stats(): Promise<{ active: number; reauthRequired: number; failing: number }> {
    const [row] = await this.sql.read((tx) =>
      tx.query<{ active: number; reauthRequired: number; failing: number }>(
        `SELECT count(*) FILTER (WHERE status = 'active')::int AS active, count(*) FILTER (WHERE status = 'reauth_required')::int AS "reauthRequired",
                count(*) FILTER (WHERE status = 'active' AND consecutive_failures > 0)::int AS failing
           FROM ats_calendar_connections`,
      ),
    );
    return row ?? { active: 0, reauthRequired: 0, failing: 0 };
  }

  // --- Sync ---------------------------------------------------------------------------

  async syncConnection(connection: ConnectionRow): Promise<SyncOutcome> {
    const outcome: SyncOutcome = { status: 'synced', created: 0, updated: 0, deleted: 0, busyBlocks: 0 };
    const provider = this.providers.get(connection.provider);
    if (!provider) return { ...outcome, status: 'retrying' };
    try {
      // Watermark for the change-driven tick: on the database clock (it is compared with
      // `ats_interviews.updated_at`) and kept as text, since a JS Date drops microseconds.
      const [{ startedAt }] = (await this.sql.read((tx) => tx.query<{ startedAt: string }>(`SELECT now()::text AS "startedAt"`))) as [{ startedAt: string }];
      const token = await this.accessToken(provider, connection);
      if (connection.pushEvents) await this.reconcileEvents(provider, connection, token, outcome);
      if (connection.syncBusy) outcome.busyBlocks = await this.importBusy(provider, connection, token);
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE ats_calendar_connections
              SET consecutive_failures = 0, last_error = NULL, next_sync_at = $2::timestamptz + interval '5 minutes', updated_at = now(),
                  busy_synced_at = CASE WHEN sync_busy THEN $2::timestamptz ELSE busy_synced_at END,
                  events_synced_at = CASE WHEN push_events THEN $2::timestamptz ELSE events_synced_at END
            WHERE id = $1`,
          [connection.id, startedAt],
        ),
      );
      return outcome;
    } catch (error) {
      if (error instanceof CalendarAuthError) {
        await this.sql.run((tx) =>
          tx.query(`UPDATE ats_calendar_connections SET status = 'reauth_required', last_error = $2, updated_at = now() WHERE id = $1`, [connection.id, error.message]),
        );
        this.logger.warn({ connectionId: connection.id, provider: connection.provider }, 'calendar authorization revoked; reconnect required');
        return { ...outcome, status: 'reauth_required' };
      }
      const failures = connection.consecutiveFailures + 1;
      const retryAfter = error instanceof CalendarTransientError && error.retryAfterMs ? error.retryAfterMs : 0;
      const backoff = Math.min(MAX_BACKOFF_MS, Math.max(retryAfter, 60_000 * 2 ** Math.min(failures - 1, 6)));
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE ats_calendar_connections SET consecutive_failures = $2, last_error = $3, next_sync_at = $4, updated_at = now() WHERE id = $1`,
          [connection.id, failures, message(error).slice(0, 500), new Date(this.now() + backoff).toISOString()],
        ),
      );
      const log = error instanceof CalendarTransientError ? this.logger.warn : this.logger.error;
      log.call(this.logger, { connectionId: connection.id, provider: connection.provider, failures, err: message(error) }, 'calendar sync failed');
      return { ...outcome, status: 'retrying' };
    }
  }

  /** Returns a usable access token, refreshing (and persisting the rotation) shortly before expiry. */
  private async accessToken(provider: CalendarProvider, connection: ConnectionRow): Promise<string> {
    if (new Date(connection.tokenExpiresAt).getTime() - REFRESH_SKEW_MS > this.now()) return this.secrets.open(connection.accessToken);
    if (!connection.refreshToken) throw new CalendarAuthError(`${provider.id}: no refresh token`);
    const tokens = await provider.refresh(this.secrets.open(connection.refreshToken));
    const sealedAccess = this.secrets.seal(tokens.accessToken);
    const sealedRefresh = tokens.refreshToken ? this.secrets.seal(tokens.refreshToken) : connection.refreshToken;
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_calendar_connections SET access_token = $2, refresh_token = $3, token_expires_at = $4, updated_at = now() WHERE id = $1`, [
        connection.id,
        sealedAccess,
        sealedRefresh,
        tokens.expiresAt.toISOString(),
      ]),
    );
    Object.assign(connection, { accessToken: sealedAccess, refreshToken: sealedRefresh, tokenExpiresAt: tokens.expiresAt.toISOString() });
    return tokens.accessToken;
  }

  private async reconcileEvents(provider: CalendarProvider, connection: ConnectionRow, token: string, outcome: SyncOutcome): Promise<void> {
    const { desired, mapped } = await this.sql.read(async (tx) => {
      const desired = await tx.query<DesiredInterview>(
        `SELECT i.id, i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone, i.location,
                j.title AS "jobTitle", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName",
                trim(concat_ws(' ', ou.first_name, ou.last_name)) AS "organizerName"
           FROM ats_interview_participants p
           JOIN ats_interviews i ON i.id = p.interview_id
           JOIN ats_jobs j ON j.id = i.job_id
           JOIN ats_candidates c ON c.id = i.candidate_id
           JOIN core_users ou ON ou.id = i.organizer_id
          WHERE p.user_id = $1 AND i.workspace_id = $2 AND i.status IN ('scheduled', 'in_progress', 'completed')
            AND i.starts_at IS NOT NULL AND i.ends_at > now() - interval '1 day' AND i.starts_at < now() + interval '${EVENT_HORIZON_DAYS} days'
            AND c.erased_at IS NULL
          ORDER BY i.starts_at LIMIT ${MAX_EVENTS_PER_SYNC}`,
        [connection.userId, connection.workspaceId],
      );
      const mapped = await tx.query<{ interviewId: string; externalEventId: string; fingerprint: string; endsAt: string; stillRelevant: boolean }>(
        `SELECT e.interview_id AS "interviewId", e.external_event_id AS "externalEventId", e.fingerprint, e.ends_at AS "endsAt",
                (i.id IS NOT NULL AND i.status <> 'cancelled' AND c.erased_at IS NULL
                 AND EXISTS (SELECT 1 FROM ats_interview_participants p WHERE p.interview_id = i.id AND p.user_id = $2)) AS "stillRelevant"
           FROM ats_calendar_events e
           LEFT JOIN ats_interviews i ON i.id = e.interview_id
           LEFT JOIN ats_candidates c ON c.id = i.candidate_id
          WHERE e.connection_id = $1`,
        [connection.id, connection.userId],
      );
      return { desired, mapped };
    });

    const byInterview = new Map(mapped.map((m) => [m.interviewId, m]));
    const wanted = new Set(desired.map((d) => d.id));
    for (const interview of desired) {
      const event = this.eventFor(interview);
      const fingerprint = createHash('sha256').update(JSON.stringify(event)).digest('hex');
      const existing = byInterview.get(interview.id);
      if (existing?.fingerprint === fingerprint) continue;
      const ref = await provider.upsertEvent(token, { key: eventKey(connection.id, interview.id), existingId: existing?.externalEventId ?? null, event });
      await this.sql.run((tx) =>
        tx.query(
          `INSERT INTO ats_calendar_events (connection_id, interview_id, external_event_id, fingerprint, starts_at, ends_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (connection_id, interview_id) DO UPDATE
              SET external_event_id = EXCLUDED.external_event_id, fingerprint = EXCLUDED.fingerprint,
                  starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, synced_at = now()`,
          [connection.id, interview.id, ref.id, fingerprint, interview.startsAt, interview.endsAt],
        ),
      );
      if (existing) outcome.updated += 1;
      else outcome.created += 1;
    }

    for (const row of mapped) {
      if (wanted.has(row.interviewId)) continue;
      // Past interviews that simply aged out of the window stay on the user's calendar as history.
      if (row.stillRelevant) {
        if (new Date(row.endsAt).getTime() < this.now() - 86_400_000) {
          await this.sql.run((tx) => tx.query(`DELETE FROM ats_calendar_events WHERE connection_id = $1 AND interview_id = $2`, [connection.id, row.interviewId]));
        }
        continue;
      }
      await provider.deleteEvent(token, row.externalEventId);
      await this.sql.run((tx) => tx.query(`DELETE FROM ats_calendar_events WHERE connection_id = $1 AND interview_id = $2`, [connection.id, row.interviewId]));
      outcome.deleted += 1;
    }
  }

  /**
   * Replaces the connection's imported busy blocks. Remote events that are our own interview
   * events are dropped: those interviews are already counted locally (with their buffers), and
   * keeping them would block rescheduling an interview into its own slot.
   */
  private async importBusy(provider: CalendarProvider, connection: ConnectionRow, token: string): Promise<number> {
    const from = new Date(this.now());
    const to = new Date(this.now() + BUSY_HORIZON_DAYS * 86_400_000);
    const remote = await provider.freeBusy(token, from, to);
    return this.sql.run(async (tx) => {
      const own = await tx.query<{ start: string; end: string }>(
        `SELECT starts_at AS start, ends_at AS "end" FROM ats_calendar_events WHERE connection_id = $1 AND ends_at > $2`,
        [connection.id, from.toISOString()],
      );
      const ownKeys = new Set(own.map((o) => `${new Date(o.start).getTime()}|${new Date(o.end).getTime()}`));
      const blocks = mergeIntervals(remote.filter((b) => !ownKeys.has(`${b.start.getTime()}|${b.end.getTime()}`))).slice(0, 2000);
      await tx.query(`DELETE FROM ats_busy_blocks WHERE connection_id = $1`, [connection.id]);
      if (blocks.length) {
        await tx.query(
          `INSERT INTO ats_busy_blocks (id, workspace_id, user_id, starts_at, ends_at, reason, source, connection_id)
           SELECT gen_random_uuid(), $1, $2, b.s, b.e, $3, $4, $5 FROM unnest($6::timestamptz[], $7::timestamptz[]) AS b(s, e)`,
          [
            connection.workspaceId,
            connection.userId,
            `Busy (${provider.label})`,
            provider.id,
            connection.id,
            blocks.map((b) => b.start.toISOString()),
            blocks.map((b) => b.end.toISOString()),
          ],
        );
      }
      return blocks.length;
    });
  }

  private eventFor(interview: DesiredInterview): CalendarEventInput {
    const joinUrl = interview.format === 'video' ? `${this.options.frontendUrl.replace(/\/$/, '')}/interview/${interview.id}` : null;
    return {
      title: `Interview: ${interview.candidateName} · ${interview.jobTitle}`,
      description: [
        `${interview.title} (${interview.type}, ${interview.format}) for ${interview.jobTitle}.`,
        `Candidate: ${interview.candidateName}`,
        `Organizer: ${interview.organizerName}`,
        'Scorecard and candidate details are in Holqen recruiting.',
      ].join('\n'),
      start: new Date(interview.startsAt),
      end: new Date(interview.endsAt),
      timezone: interview.timezone || 'UTC',
      location: interview.location,
      joinUrl,
    };
  }

  private async removeRemoteEvents(connectionId: string): Promise<void> {
    const connection = (await this.sql.read((tx) => tx.query<ConnectionRow>(`SELECT ${CONNECTION_COLUMNS} FROM ats_calendar_connections WHERE id = $1`, [connectionId])))[0];
    const provider = connection ? this.providers.get(connection.provider) : undefined;
    if (!connection || !provider) return;
    const events = await this.sql.read((tx) =>
      tx.query<{ interviewId: string; externalEventId: string }>(
        `SELECT interview_id AS "interviewId", external_event_id AS "externalEventId" FROM ats_calendar_events
          WHERE connection_id = $1 AND ends_at > now() ORDER BY starts_at LIMIT ${MAX_EVENTS_PER_SYNC}`,
        [connectionId],
      ),
    );
    const token = await this.accessToken(provider, connection);
    for (const event of events) {
      await provider.deleteEvent(token, event.externalEventId);
      await this.sql.run((tx) => tx.query(`DELETE FROM ats_calendar_events WHERE connection_id = $1 AND interview_id = $2`, [connectionId, event.interviewId]));
    }
  }

  private provider(id: string): CalendarProvider {
    const provider = this.providers.get(id as CalendarProviderId);
    if (!provider) throw new ValidationError({ provider: 'This calendar provider is not configured' });
    return provider;
  }

  private async own(tx: SqlExecutor, workspaceId: string, userId: string, id: string): Promise<{ status: string }> {
    const [row] = await tx.query<{ status: string }>(`SELECT status FROM ats_calendar_connections WHERE id = $1 AND workspace_id = $2 AND user_id = $3`, [
      id,
      workspaceId,
      userId,
    ]);
    if (!row) throw new NotFoundError('Calendar connection', id);
    return row;
  }
}

/** Stable per (connection, interview); hex is valid as a Google event id (base32hex alphabet). */
export function eventKey(connectionId: string, interviewId: string): string {
  return createHash('sha256').update(`${connectionId}:${interviewId}`).digest('hex').slice(0, 40);
}

/** Only same-origin relative paths: the callback must never become an open redirect. */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\r\n]/.test(value) || value.length > 500) return null;
  return value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
