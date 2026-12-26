import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import { audit, RECRUIT_SLUGS } from './common.js';
import { isWebhookEventType, WEBHOOK_EVENTS, WEBHOOK_EVENT_TYPES, WEBHOOK_SCHEMA_VERSION } from './domain/webhook-events.js';
import type { SecretBox } from './infra/secret-box.js';
import type { WebhookDispatcher } from './infra/webhook-dispatcher.js';
import { generateWebhookSecret, maskSecret } from './infra/webhook-signature.js';
import { assertWebhookUrl, type UrlPolicy, WebhookUrlError } from './infra/webhook-transport.js';
import type { RecruitAccess } from './recruit-access.js';
import type { webhookBody, webhookDeliveriesQuery } from './schemas.js';

const MAX_WEBHOOKS_PER_WORKSPACE = 10;

const WEBHOOK_SELECT = `
  SELECT w.id, w.name, w.url, w.events, w.secret_hint AS "secretHint", w.active, w.disabled_reason AS "disabledReason",
         w.failure_streak AS "failureStreak", w.last_success_at AS "lastSuccessAt", w.last_failure_at AS "lastFailureAt",
         w.created_at AS "createdAt", w.updated_at AS "updatedAt",
         (SELECT count(*)::int FROM ats_webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'delivered' AND d.delivered_at > now() - interval '24 hours') AS "delivered24h",
         (SELECT count(*)::int FROM ats_webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed' AND d.created_at > now() - interval '24 hours') AS "failed24h",
         (SELECT count(*)::int FROM ats_webhook_deliveries d WHERE d.webhook_id = w.id AND d.status IN ('pending','sending')) AS "pending"
    FROM ats_webhooks w`;

export type WebhookInput = z.infer<typeof webhookBody>;

export class RecruitWebhooksService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly dispatcher: WebhookDispatcher,
    private readonly secrets: SecretBox,
    private readonly urlPolicy: UrlPolicy,
  ) {}

  catalog() {
    return {
      version: WEBHOOK_SCHEMA_VERSION,
      signing: { scheme: 'standard-webhooks', headers: ['webhook-id', 'webhook-timestamp', 'webhook-signature'], algorithm: 'HMAC-SHA256', toleranceSeconds: 300 },
      events: WEBHOOK_EVENT_TYPES.map((type) => ({ type, group: WEBHOOK_EVENTS[type].group, description: WEBHOOK_EVENTS[type].description, fields: WEBHOOK_EVENTS[type].fields })),
    };
  }

  async list(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.READ);
      return tx.query(`${WEBHOOK_SELECT} WHERE w.workspace_id = $1 ORDER BY w.created_at`, [workspaceId]);
    });
  }

  /** Returns the signing secret exactly once; afterwards only a hint is shown. */
  async create(actor: Actor, workspaceId: string, body: WebhookInput) {
    const input = this.validate(body);
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.UPDATE);
      const [{ count } = { count: 0 }] = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM ats_webhooks WHERE workspace_id = $1`, [workspaceId]);
      if (count >= MAX_WEBHOOKS_PER_WORKSPACE) throw new ConflictError('WEBHOOK_LIMIT', `A workspace can have at most ${MAX_WEBHOOKS_PER_WORKSPACE} webhooks`);
      const id = randomUUID();
      const secret = generateWebhookSecret();
      await tx.query(
        `INSERT INTO ats_webhooks (id, workspace_id, name, url, events, secret_ciphertext, secret_hint, active, created_by)
         VALUES ($1,$2,$3,$4,$5::text[],$6,$7,$8,$9)`,
        [id, workspaceId, input.name, input.url, input.events, this.secrets.seal(secret), maskSecret(secret), input.active, actor.userId],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'webhook', entityId: id, action: 'created', data: { url: input.url, events: input.events } });
      const [row] = await tx.query(`${WEBHOOK_SELECT} WHERE w.id = $1`, [id]);
      return { ...row, secret };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, patch: Partial<WebhookInput>) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.UPDATE);
      const current = await this.load(tx, workspaceId, id, { lock: true });
      const input = this.validate({ name: patch.name ?? current.name, url: patch.url ?? current.url, events: patch.events ?? current.events, active: patch.active ?? current.active });
      const reactivating = input.active && !current.active;
      await tx.query(
        `UPDATE ats_webhooks
            SET name = $3, url = $4, events = $5::text[], active = $6,
                disabled_reason = CASE WHEN $6 THEN NULL ELSE disabled_reason END,
                failure_streak = CASE WHEN $7 THEN 0 ELSE failure_streak END,
                updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, input.name, input.url, input.events, input.active, reactivating],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'webhook', entityId: id, action: 'updated', data: { url: input.url, events: input.events, active: input.active } });
      const [row] = await tx.query(`${WEBHOOK_SELECT} WHERE w.id = $1`, [id]);
      return row;
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.DELETE);
      const rows = await tx.query<{ url: string }>(`DELETE FROM ats_webhooks WHERE id = $1 AND workspace_id = $2 RETURNING url`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Webhook', id);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'webhook', entityId: id, action: 'deleted', data: { url: rows[0].url } });
      return { ok: true };
    });
  }

  /** Issues a new secret immediately; receivers should accept both while they roll over. */
  async rotateSecret(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.UPDATE);
      await this.load(tx, workspaceId, id);
      const secret = generateWebhookSecret();
      await tx.query(`UPDATE ats_webhooks SET secret_ciphertext = $3, secret_hint = $4, updated_at = now() WHERE id = $1 AND workspace_id = $2`, [
        id,
        workspaceId,
        this.secrets.seal(secret),
        maskSecret(secret),
      ]);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'webhook', entityId: id, action: 'secret_rotated' });
      return { secret, secretHint: maskSecret(secret) };
    });
  }

  async test(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.UPDATE);
      const hook = await this.load(tx, workspaceId, id);
      if (!hook.active) throw new ConflictError('WEBHOOK_DISABLED', 'Enable the webhook before sending a test event');
      const deliveryId = await this.dispatcher.enqueueTest(tx, workspaceId, id, { id: actor.userId });
      return { deliveryId };
    });
  }

  async deliveries(actor: Actor, workspaceId: string, id: string, query: z.infer<typeof webhookDeliveriesQuery>) {
    return this.sql.read(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.READ);
      await this.load(tx, workspaceId, id);
      return tx.query(
        `SELECT d.id, d.event_id AS "eventId", d.event_type AS "eventType", d.status, d.attempts, d.max_attempts AS "maxAttempts",
                d.next_attempt_at AS "nextAttemptAt", d.response_status AS "responseStatus", d.response_ms AS "responseMs",
                d.response_body AS "responseBody", d.last_error AS "lastError", d.delivered_at AS "deliveredAt", d.created_at AS "createdAt",
                e.payload
           FROM ats_webhook_deliveries d JOIN ats_event_outbox e ON e.id = d.event_id
          WHERE d.webhook_id = $1 AND d.workspace_id = $2 AND ($3::text IS NULL OR d.status = $3)
          ORDER BY d.created_at DESC
          LIMIT $4`,
        [id, workspaceId, query.status ?? null, query.limit ?? 50],
      );
    });
  }

  async redeliver(actor: Actor, workspaceId: string, deliveryId: string) {
    return this.sql.run(async (tx) => {
      await this.authorize(tx, actor, workspaceId, AccessLevel.UPDATE);
      const ok = await this.dispatcher.redeliver(tx, workspaceId, deliveryId);
      if (!ok) throw new ConflictError('DELIVERY_IN_FLIGHT', 'This delivery is still queued or being sent');
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'webhook_delivery', entityId: deliveryId, action: 'redelivered' });
      return { ok: true };
    });
  }

  private validate(body: WebhookInput): WebhookInput {
    try {
      assertWebhookUrl(body.url, this.urlPolicy);
    } catch (error) {
      if (error instanceof WebhookUrlError) throw new ValidationError({ url: error.message, code: error.code });
      throw error;
    }
    const events = [...new Set(body.events)];
    const unknown = events.filter((e) => !isWebhookEventType(e));
    if (unknown.length) throw new ValidationError({ events: `Unknown event type(s): ${unknown.join(', ')}` });
    return { ...body, events };
  }

  private async load(tx: SqlExecutor, workspaceId: string, id: string, options: { lock?: boolean } = {}) {
    const rows = await tx.query<{ id: string; name: string; url: string; events: string[]; active: boolean }>(
      `SELECT id, name, url, events, active FROM ats_webhooks WHERE id = $1 AND workspace_id = $2${options.lock ? ' FOR UPDATE' : ''}`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Webhook', id);
    return rows[0];
  }

  private async authorize(tx: SqlExecutor, actor: Actor, workspaceId: string, level: number) {
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
    this.access.require(scope, RECRUIT_SLUGS.settings, level, 'You cannot manage recruiting integrations');
  }
}
