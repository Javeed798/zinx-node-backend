import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type UserPinRow = { href: string; label: string; hint: string | null };

export class UserPinRepository {
  async list(sql: SqlExecutor, userId: string, workspaceId: string): Promise<UserPinRow[]> {
    return sql.query<UserPinRow>(
      `SELECT href, label, hint
         FROM core_user_pins
        WHERE user_id = $1 AND workspace_id = $2
        ORDER BY position, created_at`,
      [userId, workspaceId],
    );
  }

  async replace(sql: SqlExecutor, userId: string, workspaceId: string, pins: UserPinRow[]): Promise<void> {
    await sql.query(`DELETE FROM core_user_pins WHERE user_id = $1 AND workspace_id = $2`, [userId, workspaceId]);
    if (pins.length === 0) return;
    await sql.query(
      `INSERT INTO core_user_pins (user_id, workspace_id, href, label, hint, position)
       SELECT $1, $2, p.href, p.label, p.hint, p.ord - 1
         FROM unnest($3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS p(href, label, hint, ord)`,
      [userId, workspaceId, pins.map((pin) => pin.href), pins.map((pin) => pin.label), pins.map((pin) => pin.hint)],
    );
  }
}
