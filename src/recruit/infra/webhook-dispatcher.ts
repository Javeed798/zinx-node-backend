import { randomUUID } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { type BackoffPolicy, retryDecision } from '../../platform/jobs/backoff.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { WEBHOOK_TEST_EVENT, webhookEnvelope } from '../domain/webhook-events.js';
import type { SecretBox } from './secret-box.js';
import { webhookHeaders } from './webhook-signature.js';
import type { WebhookResponse, WebhookTransport } from './webhook-transport.js';

/** 1m, 2m, 4m … capped at 12h, ±20% jitter; 8 attempts span roughly four hours. */
export const WEBHOOK_BACKOFF: BackoffPolicy = { baseMs: 60_000, capMs: 12 * 3_600_000, jitter: 0.2 };

/** Consecutive failed attempts after which an endpoint is switched off. */
export const DISABLE_AFTER_FAILURES = 30;

export type DeliveryOutcome =
  | { kind: 'delivered' }
  | { kind: 'retry'; delayMs: number; error: string }
  | { kind: 'failed'; error: string }
  | { kind: 'gone'; error: string };

/** Classifies one attempt. 2xx succeeds; 410 Gone retires the endpoint; everything else retries. */
export function classifyAttempt(
  attempt: { attempts: number; maxAttempts: number },
  result: { response: WebhookResponse } | { error: string },
  random?: () => number,
): DeliveryOutcome {
  if ('response' in result) {
    const { status } = result.response;
    if (status >= 200 && status < 300) return { kind: 'delivered' };
    if (status === 410) return { kind: 'gone', error: 'Endpoint returned 410 Gone' };
    return next(attempt, `HTTP ${status}`, random);
  }
  return next(attempt, result.error, random);
}

function next(attempt: { attempts: number; maxAttempts: number }, error: string, random?: () => number): DeliveryOutcome {
  const decision = retryDecision(attempt.attempts, attempt.maxAttempts, WEBHOOK_BACKOFF, random);
  return decision.status === 'failed' ? { kind: 'failed', error } : { kind: 'retry', delayMs: decision.delayMs, error };
}

export const GONE_REASON = 'The endpoint returned 410 Gone';
export const STREAK_REASON = `Disabled after ${DISABLE_AFTER_FAILURES} consecutive failed attempts`;

export type WebhookStats = {
  endpoints: number;
  disabled: number;
  pending: number;
  failed24h: number;
  delivered24h: number;
  undispatched: number;
  oldestDueAt: string | null;
};

type ClaimedDelivery = {
  id: string;
  attempts: number;
  maxAttempts: number;
  webhookId: string;
  url: string;
  secretCiphertext: string;
  active: boolean;
  eventId: string;
  eventType: string;
  payload: Record<string, unknown> | string;
  occurredAt: Date | string;
  workspaceId: string;
};

export type DispatchResult = { events: number; fannedOut: number; delivered: number; retried: number; failed: number; cancelled: number };

/**
 * Delivers recruiting domain events to subscribed endpoints, at least once.
 *
 * Two stages, both safe to run on every instance concurrently:
 * 1. fan-out: claim undispatched `ats_event_outbox` rows (SKIP LOCKED) and create one
 *    delivery per matching active endpoint (idempotent via a unique key);
 * 2. delivery: claim due deliveries with a lease, sign (Standard Webhooks), POST, then
 *    record the outcome and endpoint health in one transaction.
 * `webhook-id` is the event id and is identical across retries so receivers can dedupe.
 * Ordering is not guaranteed; receivers should use `timestamp` and re-fetch state.
 */
export class WebhookDispatcher {
  private running: Promise<DispatchResult> | null = null;
  private nudgeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly transport: WebhookTransport,
    private readonly secrets: SecretBox,
    private readonly logger: Logger,
    private readonly options: { batchSize?: number; concurrency?: number; lockMs?: number; timeoutMs?: number; maxBatches?: number } = {},
  ) {}

  /** Debounced fast path after an explicit action (test ping, redelivery); the job is the guarantee. */
  nudge(delayMs = 300): void {
    if (this.nudgeTimer) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      void this.run().catch((error: unknown) => this.logger.warn({ err: message(error) }, 'webhook dispatch failed'));
    }, delayMs);
    this.nudgeTimer.unref();
  }

  run(): Promise<DispatchResult> {
    if (this.running) return this.running;
    this.running = this.dispatch().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Test ping that bypasses the event filter and goes to exactly one endpoint. */
  async enqueueTest(tx: SqlExecutor, workspaceId: string, webhookId: string, actor: { id: string | null }): Promise<string> {
    const eventId = randomUUID();
    await tx.query(
      `INSERT INTO ats_event_outbox (id, workspace_id, type, payload, dispatched_at) VALUES ($1, $2, $3, $4::jsonb, now())`,
      [eventId, workspaceId, WEBHOOK_TEST_EVENT, JSON.stringify({ message: 'Test event from Holqen Recruiting', webhookId, actor: { type: 'user', id: actor.id } })],
    );
    const deliveryId = randomUUID();
    await tx.query(
      `INSERT INTO ats_webhook_deliveries (id, webhook_id, event_id, workspace_id, event_type, max_attempts) VALUES ($1, $2, $3, $4, $5, 1)`,
      [deliveryId, webhookId, eventId, workspaceId, WEBHOOK_TEST_EVENT],
    );
    this.nudge();
    return deliveryId;
  }

  /** Re-queues any finished delivery for an immediate attempt. */
  async redeliver(tx: SqlExecutor, workspaceId: string, deliveryId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE ats_webhook_deliveries
          SET status = 'pending', attempts = 0, max_attempts = GREATEST(max_attempts, 1), next_attempt_at = now(),
              locked_until = NULL, last_error = NULL
        WHERE id = $1 AND workspace_id = $2 AND status IN ('failed','cancelled','delivered')
        RETURNING id`,
      [deliveryId, workspaceId],
    );
    if (rows.length) this.nudge();
    return rows.length > 0;
  }

  async purge(keepDays = 30): Promise<{ deliveries: number; events: number }> {
    return this.sql.run(async (tx) => {
      const deliveries = await tx.query<{ id: string }>(
        `DELETE FROM ats_webhook_deliveries
          WHERE (status IN ('delivered','cancelled') AND created_at < now() - ($1::int * interval '1 day'))
             OR (status = 'failed' AND created_at < now() - ($1::int * 3 * interval '1 day'))
          RETURNING id`,
        [keepDays],
      );
      const events = await tx.query<{ id: string }>(
        `DELETE FROM ats_event_outbox e
          WHERE e.dispatched_at < now() - ($1::int * interval '1 day')
            AND NOT EXISTS (SELECT 1 FROM ats_webhook_deliveries d WHERE d.event_id = e.id)
          RETURNING e.id`,
        [keepDays],
      );
      return { deliveries: deliveries.length, events: events.length };
    });
  }

  async stats(workspaceId?: string | null): Promise<WebhookStats> {
    const rows = await this.sql.read((tx) =>
      tx.query<Record<keyof WebhookStats, string | number | null>>(
        `SELECT (SELECT count(*) FROM ats_webhooks WHERE ($1::uuid IS NULL OR workspace_id = $1)) AS endpoints,
                (SELECT count(*) FROM ats_webhooks WHERE NOT active AND disabled_reason IS NOT NULL AND ($1::uuid IS NULL OR workspace_id = $1)) AS disabled,
                (SELECT count(*) FROM ats_event_outbox WHERE dispatched_at IS NULL AND ($1::uuid IS NULL OR workspace_id = $1)) AS undispatched,
                count(*) FILTER (WHERE d.status = 'pending' AND d.next_attempt_at <= now()) AS pending,
                count(*) FILTER (WHERE d.status = 'failed' AND d.created_at > now() - interval '24 hours') AS "failed24h",
                count(*) FILTER (WHERE d.status = 'delivered' AND d.delivered_at > now() - interval '24 hours') AS "delivered24h",
                min(d.next_attempt_at) FILTER (WHERE d.status = 'pending' AND d.next_attempt_at <= now()) AS "oldestDueAt"
           FROM ats_webhook_deliveries d
          WHERE ($1::uuid IS NULL OR d.workspace_id = $1)`,
        [workspaceId ?? null],
      ),
    );
    const r = rows[0];
    return {
      endpoints: Number(r?.endpoints ?? 0),
      disabled: Number(r?.disabled ?? 0),
      pending: Number(r?.pending ?? 0),
      failed24h: Number(r?.failed24h ?? 0),
      delivered24h: Number(r?.delivered24h ?? 0),
      undispatched: Number(r?.undispatched ?? 0),
      oldestDueAt: r?.oldestDueAt ? new Date(String(r.oldestDueAt)).toISOString() : null,
    };
  }

  private async dispatch(): Promise<DispatchResult> {
    const total: DispatchResult = { events: 0, fannedOut: 0, delivered: 0, retried: 0, failed: 0, cancelled: 0 };
    const batchSize = this.options.batchSize ?? 25;
    for (let i = 0; i < (this.options.maxBatches ?? 8); i += 1) {
      const fan = await this.fanOut(batchSize * 8);
      total.events += fan.events;
      total.fannedOut += fan.deliveries;
      const batch = await this.claim(batchSize);
      const outcomes = await mapLimit(batch, this.options.concurrency ?? 5, (row) => this.deliver(row));
      for (const o of outcomes) total[o] += 1;
      if (batch.length < batchSize && fan.events < batchSize * 8) break;
    }
    return total;
  }

  private async fanOut(limit: number): Promise<{ events: number; deliveries: number }> {
    const rows = await this.sql.run((tx) =>
      tx.query<{ events: number; deliveries: number }>(
        `WITH claimed AS (
           SELECT id, workspace_id, type FROM ats_event_outbox
            WHERE dispatched_at IS NULL
            ORDER BY occurred_at
            LIMIT $1
            FOR UPDATE SKIP LOCKED
         ), fan AS (
           INSERT INTO ats_webhook_deliveries (id, webhook_id, event_id, workspace_id, event_type)
           SELECT gen_random_uuid(), w.id, c.id, c.workspace_id, c.type
             FROM claimed c
             JOIN ats_webhooks w ON w.workspace_id = c.workspace_id AND w.active
            WHERE cardinality(w.events) = 0 OR c.type = ANY(w.events)
           ON CONFLICT (webhook_id, event_id) DO NOTHING
           RETURNING 1
         ), done AS (
           UPDATE ats_event_outbox e SET dispatched_at = now() FROM claimed c WHERE e.id = c.id RETURNING 1
         )
         SELECT (SELECT count(*) FROM done)::int AS events, (SELECT count(*) FROM fan)::int AS deliveries`,
        [limit],
      ),
    );
    return rows[0] ?? { events: 0, deliveries: 0 };
  }

  private claim(limit: number): Promise<ClaimedDelivery[]> {
    return this.sql.run((tx) =>
      tx.query<ClaimedDelivery>(
        `UPDATE ats_webhook_deliveries d
            SET status = 'sending', attempts = d.attempts + 1, locked_until = now() + ($2::int * interval '1 millisecond')
           FROM ats_webhooks w, ats_event_outbox e
          WHERE d.id IN (
                SELECT id FROM ats_webhook_deliveries
                 WHERE (status = 'pending' AND next_attempt_at <= now())
                    OR (status = 'sending' AND locked_until < now())
                 ORDER BY next_attempt_at
                 LIMIT $1
                 FOR UPDATE SKIP LOCKED)
            AND w.id = d.webhook_id AND e.id = d.event_id
        RETURNING d.id, d.attempts, d.max_attempts AS "maxAttempts", d.webhook_id AS "webhookId",
                  w.url, w.secret_ciphertext AS "secretCiphertext", w.active,
                  e.id AS "eventId", e.type AS "eventType", e.payload, e.occurred_at AS "occurredAt", e.workspace_id AS "workspaceId"`,
        [limit, this.options.lockMs ?? 60_000],
      ),
    );
  }

  private async deliver(row: ClaimedDelivery): Promise<'delivered' | 'retried' | 'failed' | 'cancelled'> {
    if (!row.active) {
      await this.sql
        .run((tx) => tx.query(`UPDATE ats_webhook_deliveries SET status = 'cancelled', locked_until = NULL, last_error = 'Endpoint disabled' WHERE id = $1`, [row.id]))
        .catch((e: unknown) => this.logger.error({ id: row.id, err: message(e) }, 'webhook delivery cancel failed'));
      return 'cancelled';
    }
    const payload = typeof row.payload === 'string' ? (JSON.parse(row.payload) as Record<string, unknown>) : row.payload;
    const body = JSON.stringify(
      webhookEnvelope({ id: row.eventId, type: row.eventType, occurredAt: new Date(row.occurredAt).toISOString(), workspaceId: row.workspaceId, payload }),
    );
    let result: { response: WebhookResponse } | { error: string };
    try {
      const secret = this.secrets.open(row.secretCiphertext);
      const headers = {
        ...webhookHeaders(secret, row.eventId, body),
        'x-zinx-event': row.eventType,
        'x-zinx-delivery': row.id,
        'x-zinx-attempt': String(row.attempts),
      };
      result = { response: await this.transport.post(row.url, body, headers, this.options.timeoutMs ?? 10_000) };
    } catch (error) {
      result = { error: message(error).slice(0, 500) };
    }
    const outcome = classifyAttempt(row, result);
    const response = 'response' in result ? result.response : null;
    let disabled: string | null = null;
    if (outcome.kind !== 'delivered') {
      this.logger.warn({ deliveryId: row.id, webhookId: row.webhookId, attempt: row.attempts, outcome: outcome.kind, err: outcome.error }, 'recruit: webhook delivery failed');
    }
    await this.sql
      .run(async (tx) => {
        const status = outcome.kind === 'delivered' ? 'delivered' : outcome.kind === 'retry' ? 'pending' : 'failed';
        await tx.query(
          `UPDATE ats_webhook_deliveries
              SET status = $2, locked_until = NULL, response_status = $3, response_ms = $4, response_body = $5,
                  last_error = $6, delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END,
                  next_attempt_at = CASE WHEN $2 = 'pending' THEN now() + ($7::int * interval '1 millisecond') ELSE next_attempt_at END
            WHERE id = $1 AND status = 'sending'`,
          [
            row.id,
            status,
            response?.status ?? null,
            response?.durationMs ?? null,
            response ? response.body.slice(0, 1_000) : null,
            outcome.kind === 'delivered' ? null : outcome.error,
            outcome.kind === 'retry' ? outcome.delayMs : 0,
          ],
        );
        if (outcome.kind === 'delivered') {
          await tx.query(`UPDATE ats_webhooks SET failure_streak = 0, last_success_at = now() WHERE id = $1`, [row.webhookId]);
        } else {
          // Evaluated atomically so concurrent failures for one endpoint see the true streak.
          const rows = await tx.query<{ reason: string | null }>(
            `UPDATE ats_webhooks w
                SET failure_streak = w.failure_streak + 1, last_failure_at = now(),
                    active = CASE WHEN w.active AND ($2 OR w.failure_streak + 1 >= $3) THEN false ELSE w.active END,
                    disabled_reason = CASE WHEN w.active AND $2 THEN $4
                                           WHEN w.active AND w.failure_streak + 1 >= $3 THEN $5
                                           ELSE w.disabled_reason END,
                    updated_at = CASE WHEN w.active AND ($2 OR w.failure_streak + 1 >= $3) THEN now() ELSE w.updated_at END
              WHERE w.id = $1
              RETURNING CASE WHEN NOT w.active THEN w.disabled_reason END AS reason`,
            [row.webhookId, outcome.kind === 'gone', DISABLE_AFTER_FAILURES, GONE_REASON, STREAK_REASON],
          );
          disabled = rows[0]?.reason ?? null;
        }
      })
      .catch((e: unknown) => this.logger.error({ id: row.id, err: message(e) }, 'webhook delivery state update failed'));
    if (disabled && row.active) this.logger.warn({ webhookId: row.webhookId, reason: disabled }, 'recruit: webhook endpoint disabled');
    return outcome.kind === 'delivered' ? 'delivered' : outcome.kind === 'retry' ? 'retried' : 'failed';
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
