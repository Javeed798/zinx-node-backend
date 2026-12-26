import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { OutboxMessageBuilder, Topics } from '../../platform/messaging/message.js';
import type { OutboxRelay } from '../../platform/messaging/outbox.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

/**
 * In-process fan-out for the SSE stream. It only says "user X has something new";
 * the client then refetches, so a ping that races ahead of the commit is harmless
 * (we also delay it slightly). The outbox bus delivers the same signal in-process after commit.
 */
export const peopleNotificationBus = new EventEmitter();
peopleNotificationBus.setMaxListeners(0);

export type PeopleNotice = {
  userId: string;
  workspaceId: string;
  title: string;
  body?: string;
  /** info | success | warning | error | or a domain kind such as `leave.approved`. */
  kind?: string;
  /** Frontend path, e.g. `/org/<orgId>/w/<wid>/people/leave`. Optional deep link. */
  actionUrl?: string | null;
  metadata?: Record<string, unknown> | null;
  actorId?: string | null;
};

/**
 * Writes rows into `peo_notifications`. Call it with the *same* transaction as the
 * change that caused it, so a rolled-back approval never leaves a stray notice.
 * Skips the actor themselves (nobody needs a ping for their own click).
 */
export class PeopleNotifier {
  constructor(private readonly outbox: OutboxRelay | null = null) {}

  async notify(tx: SqlExecutor, notice: PeopleNotice): Promise<void> {
    if (notice.actorId && notice.actorId === notice.userId) return;
    await tx.query(
      `INSERT INTO peo_notifications
         (id, user_id, workspace_id, kind, title, body, action_url, metadata, actor_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        randomUUID(),
        notice.userId,
        notice.workspaceId,
        notice.kind ?? 'info',
        notice.title,
        notice.body ?? '',
        notice.actionUrl ?? null,
        notice.metadata === undefined || notice.metadata === null ? null : JSON.stringify(notice.metadata),
        notice.actorId ?? null,
      ],
    );

    const at = new Date().toISOString();
    const kind = notice.kind ?? 'info';

    if (this.outbox !== null) {
      await this.outbox.enqueue(
        tx,
        new OutboxMessageBuilder()
          .topic(Topics.notifications)
          .key(notice.userId)
          .payload({ userId: notice.userId, workspaceId: notice.workspaceId, at })
          .build(),
      );
      await this.outbox.enqueue(
        tx,
        new OutboxMessageBuilder()
          .topic(Topics.domain)
          .key(notice.userId)
          .payload({
            type: 'people.notice.created',
            at,
            userId: notice.userId,
            workspaceId: notice.workspaceId,
            kind,
          })
          .build(),
      );
    }

    setTimeout(() => {
      peopleNotificationBus.emit(notice.userId, notice.workspaceId);
      void this.outbox?.flush();
    }, 300).unref();
  }

  async notifyMany(
    tx: SqlExecutor,
    userIds: readonly string[],
    notice: Omit<PeopleNotice, 'userId'>,
  ): Promise<void> {
    for (const userId of new Set(userIds)) {
      await this.notify(tx, { ...notice, userId });
    }
  }

  /** Everyone in the workspace who can administer a module (HR inbox). */
  async hrRecipients(tx: SqlExecutor, workspaceId: string, slug: string): Promise<string[]> {
    const rows = await tx.query<{ userId: string }>(
      `SELECT DISTINCT u.id AS "userId"
         FROM core_members m
         JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
        WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
          AND (
            m.role = 'admin'
            OR EXISTS (
              SELECT 1 FROM core_role_nav_grants g
                JOIN core_user_roles ur ON ur.role_id = g.role_id AND ur.user_id = u.id
                JOIN core_roles rl ON rl.id = g.role_id AND rl.deleted_at IS NULL
                JOIN core_nav_nodes n ON n.id = g.nav_node_id AND n.deleted_at IS NULL
               WHERE n.slug = $2 AND g.level >= 500)
            OR EXISTS (
              SELECT 1 FROM core_user_nav_grants g
                JOIN core_nav_nodes n ON n.id = g.nav_node_id AND n.deleted_at IS NULL
               WHERE g.user_id = u.id AND n.slug = $2 AND g.level >= 500)
          )`,
      [workspaceId, slug],
    );
    return rows.map((row) => row.userId);
  }
}
