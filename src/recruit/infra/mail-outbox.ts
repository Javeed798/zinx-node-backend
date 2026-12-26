import { randomUUID } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { type BackoffPolicy, exponentialBackoff, retryDecision } from '../../platform/jobs/backoff.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { MailMessage, Mailer } from '../../ports/mailer.port.js';

export type IcsPayload = { method: 'REQUEST' | 'CANCEL'; content: string };

export type OutboundMail = {
  to: string;
  subject: string;
  text: string;
  html?: string | null;
  ics?: IcsPayload | null;
  /** Also attach the invite as `invite.ics` (some clients ignore the calendar part). */
  attachIcs?: boolean;
  workspaceId?: string | null;
  /** Business record in `ats_communications` whose status mirrors delivery. */
  communicationId?: string | null;
  applicationId?: string | null;
  category?: string | null;
  /** Earliest delivery time — scheduled sends survive restarts. */
  sendAt?: Date | null;
  maxAttempts?: number;
  /** Display name for the sender (the address stays the platform's verified sender). */
  fromName?: string | null;
  replyTo?: string | null;
};

export type OutboxStats = {
  pending: number;
  scheduled: number;
  sending: number;
  failed24h: number;
  sent24h: number;
  oldestDueAt: string | null;
};

type ClaimedRow = {
  id: string;
  communicationId: string | null;
  to: string;
  subject: string;
  text: string;
  html: string | null;
  ics: IcsPayload | string | null;
  attachIcs: boolean;
  attempts: number;
  maxAttempts: number;
  fromName?: string | null;
  replyTo?: string | null;
};

export type DrainResult = { sent: number; retried: number; failed: number };

/** One-time links (verify / reset): bodies are wiped once delivered or abandoned. */
export const SENSITIVE_MAIL_CATEGORY = 'auth';

/** 30s, 1m, 2m, 4m … capped at 6h, ±20% jitter. */
export const MAIL_BACKOFF: BackoffPolicy = { baseMs: 30_000, capMs: 6 * 3_600_000, jitter: 0.2 };

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  return exponentialBackoff(attempt, MAIL_BACKOFF, random);
}

/** What to do with a row after a failed attempt. */
export function nextAfterFailure(attempts: number, maxAttempts: number, random?: () => number): { status: 'failed' } | { status: 'pending'; delayMs: number } {
  return retryDecision(attempts, maxAttempts, MAIL_BACKOFF, random);
}

export function toMailMessage(row: Pick<ClaimedRow, 'to' | 'subject' | 'text' | 'html' | 'ics' | 'attachIcs' | 'fromName' | 'replyTo'>): MailMessage {
  const ics = typeof row.ics === 'string' ? (JSON.parse(row.ics) as IcsPayload) : row.ics;
  return {
    to: row.to,
    subject: row.subject,
    text: row.text,
    ...(row.fromName ? { fromName: row.fromName } : {}),
    ...(row.replyTo ? { replyTo: row.replyTo } : {}),
    ...(row.html ? { html: row.html } : {}),
    ...(ics
      ? {
          icalEvent: ics,
          ...(row.attachIcs ? { attachments: [{ filename: 'invite.ics', content: ics.content, contentType: `text/calendar; method=${ics.method}` }] } : {}),
        }
      : {}),
  };
}

/**
 * Transactional outbox for outbound email.
 *
 * `enqueue` writes inside the caller's transaction, so a rolled-back action never
 * emails and a committed one always will (at-least-once). Any number of instances
 * can `drain` concurrently: rows are claimed with `FOR UPDATE SKIP LOCKED` and a
 * claim lease, so a crashed sender's rows are retried after `lockMs`.
 */
export class MailOutbox {
  private nudgeTimer: NodeJS.Timeout | null = null;
  private draining: Promise<DrainResult> | null = null;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly mailer: Mailer,
    private readonly logger: Logger,
    private readonly options: { batchSize?: number; lockMs?: number; maxBatchesPerDrain?: number } = {},
  ) {}

  async enqueue(tx: SqlExecutor, mail: OutboundMail): Promise<string> {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO ats_mail_outbox
         (id, workspace_id, communication_id, application_id, category, to_address, subject, text_body, html_body, ics, attach_ics, max_attempts, next_attempt_at, from_name, reply_to)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12, COALESCE($13::timestamptz, now()), $14, $15)`,
      [
        id,
        mail.workspaceId ?? null,
        mail.communicationId ?? null,
        mail.applicationId ?? null,
        mail.category ?? null,
        mail.to,
        mail.subject,
        mail.text,
        mail.html ?? null,
        mail.ics ? JSON.stringify(mail.ics) : null,
        Boolean(mail.ics && mail.attachIcs),
        mail.maxAttempts ?? 6,
        mail.sendAt ? mail.sendAt.toISOString() : null,
        mail.fromName ?? null,
        mail.replyTo ?? null,
      ],
    );
    if (!mail.sendAt || mail.sendAt.getTime() <= Date.now() + 1_000) this.nudge();
    return id;
  }

  /** Cancels not-yet-sent mail, e.g. a delayed rejection when the candidate is moved back. */
  async cancelPending(tx: SqlExecutor, filter: { applicationId: string; category: string }, reason: string): Promise<number> {
    const rows = await tx.query<{ communicationId: string | null }>(
      `UPDATE ats_mail_outbox SET status = 'cancelled', last_error = $3, locked_until = NULL
        WHERE application_id = $1 AND category = $2 AND status = 'pending'
        RETURNING communication_id AS "communicationId"`,
      [filter.applicationId, filter.category, reason.slice(0, 500)],
    );
    const comms = rows.map((r) => r.communicationId).filter((v): v is string => Boolean(v));
    if (comms.length) {
      await tx.query(`UPDATE ats_communications SET status = 'skipped', error = $2 WHERE id = ANY($1::uuid[]) AND status = 'queued'`, [comms, reason.slice(0, 500)]);
    }
    return rows.length;
  }

  /** Re-queues a failed message for an immediate attempt. */
  async retry(tx: SqlExecutor, workspaceId: string, communicationId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE ats_mail_outbox SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, locked_until = NULL
        WHERE communication_id = $1 AND workspace_id = $2 AND status = 'failed'
        RETURNING id`,
      [communicationId, workspaceId],
    );
    if (rows.length) {
      await tx.query(`UPDATE ats_communications SET status = 'queued', error = NULL WHERE id = $1`, [communicationId]);
      this.nudge();
    }
    return rows.length > 0;
  }

  /** Debounced best-effort fast path; the periodic drain is the guarantee. */
  nudge(delayMs = 400): void {
    if (this.nudgeTimer) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      void this.drain().catch((error: unknown) => this.logger.warn({ err: errorMessage(error) }, 'mail outbox drain failed'));
    }, delayMs);
    this.nudgeTimer.unref();
  }

  /** Delivers due mail until the queue is empty or the per-drain budget is spent. Re-entrant safe. */
  drain(): Promise<DrainResult> {
    if (this.draining) return this.draining;
    this.draining = this.drainBatches().finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  /** Retention: drops delivered/cancelled mail after `keepDays`, failed after 3×, and wipes stale sensitive bodies. */
  async purge(keepDays = 30): Promise<{ deleted: number; redacted: number }> {
    return this.sql.run(async (tx) => {
      const deleted = await tx.query<{ id: string }>(
        `DELETE FROM ats_mail_outbox
          WHERE (status IN ('sent','cancelled') AND created_at < now() - ($1::int * interval '1 day'))
             OR (status = 'failed' AND created_at < now() - ($1::int * 3 * interval '1 day'))
          RETURNING id`,
        [keepDays],
      );
      const redacted = await tx.query<{ id: string }>(
        `UPDATE ats_mail_outbox SET text_body = '[redacted]', html_body = NULL
          WHERE category = $1 AND status IN ('failed','cancelled') AND text_body <> '[redacted]'
          RETURNING id`,
        [SENSITIVE_MAIL_CATEGORY],
      );
      return { deleted: deleted.length, redacted: redacted.length };
    });
  }

  async stats(workspaceId?: string | null): Promise<OutboxStats> {
    const rows = await this.sql.read((tx) =>
      tx.query<Record<keyof OutboxStats, string | number | null>>(
        `SELECT count(*) FILTER (WHERE status = 'pending' AND next_attempt_at <= now()) AS pending,
                count(*) FILTER (WHERE status = 'pending' AND next_attempt_at > now()) AS scheduled,
                count(*) FILTER (WHERE status = 'sending') AS sending,
                count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '24 hours') AS "failed24h",
                count(*) FILTER (WHERE status = 'sent' AND sent_at > now() - interval '24 hours') AS "sent24h",
                min(next_attempt_at) FILTER (WHERE status = 'pending' AND next_attempt_at <= now()) AS "oldestDueAt"
           FROM ats_mail_outbox
          WHERE ($1::uuid IS NULL OR workspace_id = $1)`,
        [workspaceId ?? null],
      ),
    );
    const r = rows[0];
    return {
      pending: Number(r?.pending ?? 0),
      scheduled: Number(r?.scheduled ?? 0),
      sending: Number(r?.sending ?? 0),
      failed24h: Number(r?.failed24h ?? 0),
      sent24h: Number(r?.sent24h ?? 0),
      oldestDueAt: r?.oldestDueAt ? new Date(String(r.oldestDueAt)).toISOString() : null,
    };
  }

  private async drainBatches(): Promise<DrainResult> {
    const total: DrainResult = { sent: 0, retried: 0, failed: 0 };
    const batchSize = this.options.batchSize ?? 20;
    for (let i = 0; i < (this.options.maxBatchesPerDrain ?? 10); i += 1) {
      const batch = await this.claim(batchSize);
      for (const row of batch) {
        const result = await this.deliver(row);
        total[result] += 1;
      }
      if (batch.length < batchSize) break;
    }
    return total;
  }

  private claim(limit: number): Promise<ClaimedRow[]> {
    return this.sql.run((tx) =>
      tx.query<ClaimedRow>(
        `UPDATE ats_mail_outbox o
            SET status = 'sending', attempts = o.attempts + 1, locked_until = now() + ($2::int * interval '1 millisecond')
          WHERE o.id IN (
                SELECT id FROM ats_mail_outbox
                 WHERE (status = 'pending' AND next_attempt_at <= now())
                    OR (status = 'sending' AND locked_until < now())
                 ORDER BY next_attempt_at
                 LIMIT $1
                 FOR UPDATE SKIP LOCKED)
        RETURNING o.id, o.communication_id AS "communicationId", o.to_address AS "to", o.subject, o.text_body AS "text",
                  o.html_body AS html, o.ics, o.attach_ics AS "attachIcs", o.attempts, o.max_attempts AS "maxAttempts",
                  o.from_name AS "fromName", o.reply_to AS "replyTo"`,
        [limit, this.options.lockMs ?? 120_000],
      ),
    );
  }

  private async deliver(row: ClaimedRow): Promise<'sent' | 'retried' | 'failed'> {
    try {
      await this.mailer.send(toMailMessage(row));
    } catch (error) {
      const reason = errorMessage(error).slice(0, 500);
      const next = nextAfterFailure(row.attempts, row.maxAttempts);
      this.logger.warn({ id: row.id, attempt: row.attempts, err: reason, final: next.status === 'failed' }, 'recruit: email delivery failed');
      await this.sql
        .run(async (tx) => {
          if (next.status === 'failed') {
            await tx.query(`UPDATE ats_mail_outbox SET status = 'failed', last_error = $2, locked_until = NULL WHERE id = $1 AND status = 'sending'`, [row.id, reason]);
            if (row.communicationId) await tx.query(`UPDATE ats_communications SET status = 'failed', error = $2 WHERE id = $1`, [row.communicationId, reason]);
          } else {
            await tx.query(
              `UPDATE ats_mail_outbox SET status = 'pending', last_error = $2, locked_until = NULL,
                      next_attempt_at = now() + ($3::int * interval '1 millisecond')
                WHERE id = $1 AND status = 'sending'`,
              [row.id, reason, next.delayMs],
            );
          }
        })
        .catch((e: unknown) => this.logger.error({ id: row.id, err: errorMessage(e) }, 'mail outbox state update failed'));
      return next.status === 'failed' ? 'failed' : 'retried';
    }
    await this.sql
      .run(async (tx) => {
        await tx.query(
          `UPDATE ats_mail_outbox SET status = 'sent', sent_at = now(), locked_until = NULL, last_error = NULL,
                  text_body = CASE WHEN category = $2 THEN '[redacted]' ELSE text_body END,
                  html_body = CASE WHEN category = $2 THEN NULL ELSE html_body END
            WHERE id = $1`,
          [row.id, SENSITIVE_MAIL_CATEGORY],
        );
        if (row.communicationId) await tx.query(`UPDATE ats_communications SET status = 'sent', sent_at = now(), error = NULL WHERE id = $1`, [row.communicationId]);
      })
      .catch((e: unknown) => this.logger.error({ id: row.id, err: errorMessage(e) }, 'mail outbox state update failed after send'));
    return 'sent';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
