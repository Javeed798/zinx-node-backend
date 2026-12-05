import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type NotificationRow = {
  id: string;
  workspaceId: string;
  kind: string;
  title: string;
  body: string;
  actionUrl: string | null;
  metadata: Record<string, unknown> | null;
  actorId: string | null;
  actorName: string | null;
  readAt: string | null;
  createdAt: string;
};

export class NotificationRepository {
  async list(
    sql: SqlExecutor,
    userId: string,
    workspaceId: string,
    unreadOnly: boolean,
    kind: string | undefined,
    limit: number,
    offset: number,
  ) {
    const where = `
      WHERE n.user_id = $1 AND n.workspace_id = $2
        AND ($3::boolean IS FALSE OR n.read_at IS NULL)
        AND ($4::text IS NULL OR n.kind = $4)`;
    const params = [userId, workspaceId, unreadOnly, kind ?? null];
    const items = await sql.query<NotificationRow>(
      `SELECT n.id, n.workspace_id AS "workspaceId", n.kind, n.title, n.body,
              n.action_url AS "actionUrl", n.metadata, n.actor_id AS "actorId",
              NULLIF(trim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), '') AS "actorName",
              n.read_at AS "readAt", n.created_at AS "createdAt"
         FROM peo_notifications n
         LEFT JOIN core_users a ON a.id = n.actor_id
         ${where}
        ORDER BY n.created_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_notifications n ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async unreadCount(sql: SqlExecutor, userId: string, workspaceId: string): Promise<number> {
    const rows = await sql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM peo_notifications
        WHERE user_id = $1 AND workspace_id = $2 AND read_at IS NULL`,
      [userId, workspaceId],
    );
    return rows[0]?.count ?? 0;
  }

  async markRead(sql: SqlExecutor, userId: string, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_notifications SET read_at = coalesce(read_at, now())
        WHERE id = $1 AND user_id = $2 AND workspace_id = $3 RETURNING id`,
      [id, userId, workspaceId],
    );
    return rows.length > 0;
  }

  async markAllRead(sql: SqlExecutor, userId: string, workspaceId: string): Promise<number> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_notifications SET read_at = now()
        WHERE user_id = $1 AND workspace_id = $2 AND read_at IS NULL RETURNING id`,
      [userId, workspaceId],
    );
    return rows.length;
  }

  async remove(sql: SqlExecutor, userId: string, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM peo_notifications WHERE id = $1 AND user_id = $2 AND workspace_id = $3 RETURNING id`,
      [id, userId, workspaceId],
    );
    return rows.length > 0;
  }

  async clearRead(sql: SqlExecutor, userId: string, workspaceId: string): Promise<number> {
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM peo_notifications
        WHERE user_id = $1 AND workspace_id = $2 AND read_at IS NOT NULL RETURNING id`,
      [userId, workspaceId],
    );
    return rows.length;
  }
}
