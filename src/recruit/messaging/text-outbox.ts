import { randomUUID } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { type BackoffPolicy, retryDecision } from '../../platform/jobs/backoff.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { maskPhone, normalizePhone, parseKeyword, PermanentTextError, type TextChannel } from './text-channel.js';

/** One-time codes: the body is wiped once delivered or abandoned. */
export const SENSITIVE_TEXT_CATEGORY = 'auth';

/** 30s, 1m, 2m … capped at 1h: texts are time-sensitive, a day-old reminder is noise. */
export const TEXT_BACKOFF: BackoffPolicy = { baseMs: 30_000, capMs: 3_600_000, jitter: 0.2 };

export type OutboundTextRow = {
  workspaceId: string | null;
  accountId: string;
  communicationId?: string | null;
  applicationId?: string | null;
  category: string;
  to: string;
  body: string;
  sendAt?: Date | null;
};

type Claimed = { id: string; accountId: string | null; communicationId: string | null; category: string; to: string; body: string; attempts: number; maxAttempts: number };

export type TextDrainResult = { sent: number; retried: number; failed: number; cancelled: number };

export type TextOutboxStats = { pending: number; scheduled: number; failed24h: number; undelivered24h: number; delivered24h: number };

/**
 * Transactional outbox for text messages (see `MailOutbox` for the delivery model: enqueue in
 * the caller's transaction, SKIP LOCKED claims with a lease, exponential backoff).
 * Texts add three rules:
 * - Consent is re-checked when a text is sent, not only when it is queued: a text held by quiet
 *   hours must not go out after the candidate replied STOP or turned texts off.
 * - Provider delivery receipts move `sent` to `delivered` or `undelivered`.
 * - Inbound STOP / START keywords opt the number out or back in.
 */
export class TextOutbox {
  private nudgeTimer: NodeJS.Timeout | null = null;
  private draining: Promise<TextDrainResult> | null = null;

  constructor(
    private readonly sql: UnitOfWork,
    readonly channel: TextChannel,
    private readonly logger: Logger,
    private readonly options: { statusCallbackUrl: string | null; batchSize?: number; lockMs?: number; maxBatchesPerDrain?: number },
  ) {}

  async enqueue(tx: SqlExecutor, text: OutboundTextRow): Promise<string> {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO ats_text_outbox (id, channel, workspace_id, account_id, communication_id, application_id, category, to_address, body, next_attempt_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, COALESCE($10::timestamptz, now()))`,
      [id, this.channel.id, text.workspaceId, text.accountId, text.communicationId ?? null, text.applicationId ?? null, text.category, text.to, text.body, text.sendAt?.toISOString() ?? null],
    );
    if (!text.sendAt || text.sendAt.getTime() <= Date.now() + 1_000) this.nudge();
    return id;
  }

  nudge(delayMs = 300): void {
    if (this.nudgeTimer) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      void this.drain().catch((error: unknown) => this.logger.warn({ err: errorMessage(error) }, 'text outbox drain failed'));
    }, delayMs);
    this.nudgeTimer.unref();
  }

  drain(): Promise<TextDrainResult> {
    if (this.draining) return this.draining;
    this.draining = this.drainBatches().finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  /** Staff retry of a failed or undelivered text; consent is checked again when it is sent. */
  async retry(tx: SqlExecutor, workspaceId: string, communicationId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE ats_text_outbox SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, locked_until = NULL, provider_message_id = NULL
        WHERE communication_id = $1 AND workspace_id = $2 AND status IN ('failed','undelivered') AND category <> $3
        RETURNING id`,
      [communicationId, workspaceId, SENSITIVE_TEXT_CATEGORY],
    );
    if (rows.length) {
      await tx.query(`UPDATE ats_communications SET status = 'queued', error = NULL WHERE id = $1`, [communicationId]);
      this.nudge();
    }
    return rows.length > 0;
  }

  // --- Provider webhooks ---------------------------------------------------------------

  /** Applies a delivery receipt. Receipts can arrive out of order; `delivered` is final. */
  async applyReceipt(params: Record<string, string>): Promise<boolean> {
    const receipt = this.channel.parseReceipt(params);
    if (!receipt) return false;
    return this.sql.run(async (tx) => {
      const rows = await tx.query<{ communicationId: string | null }>(
        `UPDATE ats_text_outbox
            SET status = $2, last_error = $3, delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END
          WHERE provider_message_id = $1 AND status IN ('sending','sent','undelivered') AND NOT (status = 'undelivered' AND $2 = 'sent')
          RETURNING communication_id AS "communicationId"`,
        [receipt.providerMessageId, receipt.status, receipt.error],
      );
      const commId = rows[0]?.communicationId;
      if (commId && receipt.status === 'undelivered') {
        await tx.query(`UPDATE ats_communications SET status = 'failed', error = $2 WHERE id = $1`, [commId, receipt.error ?? 'undelivered']);
      } else if (commId && receipt.status === 'delivered') {
        await tx.query(`UPDATE ats_communications SET status = 'sent', error = NULL WHERE id = $1`, [commId]);
      }
      return rows.length > 0;
    });
  }

  /** STOP / START replies. Other replies are ignored: this is a notification-only number. */
  async handleInbound(params: Record<string, string>): Promise<'opted_out' | 'opted_in' | 'ignored'> {
    const inbound = this.channel.parseInbound(params);
    const from = inbound ? normalizePhone(inbound.from) : null;
    const keyword = inbound ? parseKeyword(inbound.body) : null;
    if (!from || !keyword) return 'ignored';
    return this.sql.run(async (tx) => {
      if (keyword === 'stop') {
        await optOut(tx, { phone: from }, 'keyword');
        this.logger.info({ to: maskPhone(from) }, 'sms: opted out by keyword');
        return 'opted_out';
      }
      const rows = await tx.query(
        `UPDATE ats_candidate_phones SET sms_opt_in = true, opted_in_at = now(), opted_out_at = NULL, opt_out_source = NULL, updated_at = now()
          WHERE phone_e164 = $1 AND verified_at IS NOT NULL RETURNING account_id`,
        [from],
      );
      return rows.length ? 'opted_in' : 'ignored';
    });
  }

  // --- Retention and health --------------------------------------------------------------

  async purge(keepDays = 30): Promise<{ deleted: number; redacted: number }> {
    return this.sql.run(async (tx) => {
      const deleted = await tx.query(
        `DELETE FROM ats_text_outbox
          WHERE (status IN ('sent','delivered','cancelled','undelivered') AND created_at < now() - ($1::int * interval '1 day'))
             OR (status = 'failed' AND created_at < now() - ($1::int * 3 * interval '1 day'))
          RETURNING id`,
        [keepDays],
      );
      const redacted = await tx.query(
        `UPDATE ats_text_outbox SET body = '[redacted]' WHERE category = $1 AND status IN ('failed','cancelled') AND body <> '[redacted]' RETURNING id`,
        [SENSITIVE_TEXT_CATEGORY],
      );
      return { deleted: deleted.length, redacted: redacted.length };
    });
  }

  async stats(): Promise<TextOutboxStats> {
    const [row] = await this.sql.read((tx) =>
      tx.query<TextOutboxStats>(
        `SELECT count(*) FILTER (WHERE status = 'pending' AND next_attempt_at <= now())::int AS pending,
                count(*) FILTER (WHERE status = 'pending' AND next_attempt_at > now())::int AS scheduled,
                count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '24 hours')::int AS "failed24h",
                count(*) FILTER (WHERE status = 'undelivered' AND created_at > now() - interval '24 hours')::int AS "undelivered24h",
                count(*) FILTER (WHERE status = 'delivered' AND created_at > now() - interval '24 hours')::int AS "delivered24h"
           FROM ats_text_outbox`,
      ),
    );
    return row ?? { pending: 0, scheduled: 0, failed24h: 0, undelivered24h: 0, delivered24h: 0 };
  }

  // --- Delivery ------------------------------------------------------------------------------

  private async drainBatches(): Promise<TextDrainResult> {
    const total: TextDrainResult = { sent: 0, retried: 0, failed: 0, cancelled: 0 };
    const batchSize = this.options.batchSize ?? 20;
    for (let i = 0; i < (this.options.maxBatchesPerDrain ?? 10); i += 1) {
      const batch = await this.claim(batchSize);
      for (const row of batch) total[await this.deliver(row)] += 1;
      if (batch.length < batchSize) break;
    }
    return total;
  }

  private claim(limit: number): Promise<Claimed[]> {
    return this.sql.run((tx) =>
      tx.query<Claimed>(
        `UPDATE ats_text_outbox o
            SET status = 'sending', attempts = o.attempts + 1, locked_until = now() + ($2::int * interval '1 millisecond')
          WHERE o.id IN (
                SELECT id FROM ats_text_outbox
                 WHERE (status = 'pending' AND next_attempt_at <= now()) OR (status = 'sending' AND locked_until < now())
                 ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING o.id, o.account_id AS "accountId", o.communication_id AS "communicationId", o.category, o.to_address AS "to", o.body,
                  o.attempts, o.max_attempts AS "maxAttempts"`,
        [limit, this.options.lockMs ?? 120_000],
      ),
    );
  }

  /** Verification codes go to the number being verified; everything else needs current consent. */
  private async consentHolds(row: Claimed): Promise<boolean> {
    if (!row.accountId) return false;
    const [phone] = await this.sql.read((tx) =>
      tx.query<{ phone: string; optIn: boolean }>(`SELECT phone_e164 AS phone, sms_opt_in AS "optIn" FROM ats_candidate_phones WHERE account_id = $1`, [row.accountId]),
    );
    if (!phone || phone.phone !== row.to) return false;
    return row.category === SENSITIVE_TEXT_CATEGORY || phone.optIn;
  }

  private async deliver(row: Claimed): Promise<'sent' | 'retried' | 'failed' | 'cancelled'> {
    if (!(await this.consentHolds(row))) {
      await this.finish(row, 'cancelled', 'Consent withdrawn or number changed before sending', 'skipped');
      return 'cancelled';
    }
    let providerMessageId: string;
    try {
      ({ providerMessageId } = await this.channel.send({ to: row.to, body: row.body, statusCallbackUrl: this.options.statusCallbackUrl }));
    } catch (error) {
      const reason = errorMessage(error).slice(0, 500);
      const permanent = error instanceof PermanentTextError;
      const next = permanent ? ({ status: 'failed' } as const) : retryDecision(row.attempts, row.maxAttempts, TEXT_BACKOFF);
      this.logger.warn({ id: row.id, to: maskPhone(row.to), attempt: row.attempts, err: reason, final: next.status === 'failed' }, 'sms delivery failed');
      if (next.status === 'failed') {
        await this.finish(row, 'failed', reason, 'failed');
        if (permanent && error.optedOut && row.accountId) {
          await this.sql.run((tx) => optOut(tx, { accountId: row.accountId! }, 'provider')).catch(() => undefined);
        }
        return 'failed';
      }
      await this.sql
        .run((tx) =>
          tx.query(
            `UPDATE ats_text_outbox SET status = 'pending', last_error = $2, locked_until = NULL, next_attempt_at = now() + ($3::int * interval '1 millisecond')
              WHERE id = $1 AND status = 'sending'`,
            [row.id, reason, next.delayMs],
          ),
        )
        .catch((e: unknown) => this.logger.error({ id: row.id, err: errorMessage(e) }, 'text outbox state update failed'));
      return 'retried';
    }
    await this.sql
      .run(async (tx) => {
        await tx.query(
          `UPDATE ats_text_outbox SET status = 'sent', provider_message_id = $2, sent_at = now(), locked_until = NULL, last_error = NULL,
                  body = CASE WHEN category = $3 THEN '[redacted]' ELSE body END
            WHERE id = $1`,
          [row.id, providerMessageId, SENSITIVE_TEXT_CATEGORY],
        );
        if (row.communicationId) await tx.query(`UPDATE ats_communications SET status = 'sent', sent_at = now(), error = NULL WHERE id = $1`, [row.communicationId]);
      })
      .catch((e: unknown) => this.logger.error({ id: row.id, err: errorMessage(e) }, 'text outbox state update failed after send'));
    return 'sent';
  }

  private async finish(row: Claimed, status: 'failed' | 'cancelled', reason: string, commStatus: 'failed' | 'skipped'): Promise<void> {
    await this.sql
      .run(async (tx) => {
        await tx.query(
          `UPDATE ats_text_outbox SET status = $2, last_error = $3, locked_until = NULL,
                  body = CASE WHEN category = $4 THEN '[redacted]' ELSE body END
            WHERE id = $1 AND status = 'sending'`,
          [row.id, status, reason, SENSITIVE_TEXT_CATEGORY],
        );
        if (row.communicationId) await tx.query(`UPDATE ats_communications SET status = $2, error = $3 WHERE id = $1`, [row.communicationId, commStatus, reason]);
      })
      .catch((e: unknown) => this.logger.error({ id: row.id, err: errorMessage(e) }, 'text outbox state update failed'));
  }
}

/** Opts a number (or an account's number) out and cancels its queued texts. */
export async function optOut(tx: SqlExecutor, who: { phone: string } | { accountId: string }, source: 'candidate' | 'keyword' | 'provider'): Promise<number> {
  const rows = await tx.query<{ accountId: string; phone: string }>(
    `UPDATE ats_candidate_phones SET sms_opt_in = false, opted_out_at = now(), opt_out_source = $2, updated_at = now()
      WHERE ${'phone' in who ? 'phone_e164' : 'account_id'} = $1 AND (sms_opt_in OR opted_out_at IS NULL)
      RETURNING account_id AS "accountId", phone_e164 AS phone`,
    ['phone' in who ? who.phone : who.accountId, source],
  );
  for (const row of rows) {
    const cancelled = await tx.query<{ communicationId: string | null }>(
      `UPDATE ats_text_outbox SET status = 'cancelled', last_error = 'Recipient opted out', locked_until = NULL
        WHERE account_id = $1 AND status = 'pending' AND category <> $2
        RETURNING communication_id AS "communicationId"`,
      [row.accountId, SENSITIVE_TEXT_CATEGORY],
    );
    const ids = cancelled.map((c) => c.communicationId).filter((v): v is string => Boolean(v));
    if (ids.length) await tx.query(`UPDATE ats_communications SET status = 'skipped', error = 'Recipient opted out' WHERE id = ANY($1::uuid[]) AND status = 'queued'`, [ids]);
  }
  return rows.length;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
