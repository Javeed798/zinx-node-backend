import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type SwapRow = {
  id: string;
  requesterId: string;
  requesterName: string;
  requesterAvatarUrl: string | null;
  approverId: string | null;
  approverName: string | null;
  shiftId: string;
  shiftName: string;
  shiftStart: string;
  shiftEnd: string;
  swapDate: string;
  reason: string | null;
  status: string;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
};

const SELECT = `
  SELECT w.id,
         w.requester_id AS "requesterId",
         trim(r.first_name || ' ' || r.last_name) AS "requesterName",
         r.avatar_url AS "requesterAvatarUrl",
         w.approver_id AS "approverId",
         NULLIF(trim(coalesce(a.first_name, '') || ' ' || coalesce(a.last_name, '')), '') AS "approverName",
         w.shift_id AS "shiftId",
         s.name AS "shiftName",
         to_char(s.start_time, 'HH24:MI') AS "shiftStart",
         to_char(s.end_time, 'HH24:MI') AS "shiftEnd",
         to_char(w.swap_date, 'YYYY-MM-DD') AS "swapDate",
         w.reason,
         w.status,
         w.decided_at AS "decidedAt",
         w.decision_note AS "decisionNote",
         w.created_at AS "createdAt"
    FROM peo_shift_swaps w
    JOIN peo_employees r ON r.id = w.requester_id
    LEFT JOIN peo_employees a ON a.id = w.approver_id
    JOIN peo_shifts s ON s.id = w.shift_id`;

export class ShiftSwapRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ids: readonly string[] | null; status?: string; employeeId?: string },
    page: PageQuery,
  ): Promise<{ items: SwapRow[]; total: number }> {
    const where = `
      WHERE w.workspace_id = $1
        AND ($2::uuid[] IS NULL OR w.requester_id = ANY($2::uuid[]))
        AND ($3::text IS NULL OR w.status = $3)
        AND ($4::uuid IS NULL OR w.requester_id = $4)`;
    const params = [workspaceId, filter.ids, filter.status ?? null, filter.employeeId ?? null];
    const items = await sql.query<SwapRow>(
      `${SELECT} ${where} ORDER BY (w.status = 'pending') DESC, w.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const total = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_shift_swaps w ${where}`,
      params,
    );
    return { items, total: total[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<SwapRow | null> {
    const rows = await sql.query<SwapRow>(`${SELECT} WHERE w.workspace_id = $1 AND w.id = $2`, [workspaceId, id]);
    return rows[0] ?? null;
  }

  async hasPending(sql: SqlExecutor, requesterId: string, swapDate: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok FROM peo_shift_swaps
        WHERE requester_id = $1 AND swap_date = $2::date AND status = 'pending'`,
      [requesterId, swapDate],
    );
    return rows.length > 0;
  }

  async insert(
    sql: SqlExecutor,
    input: {
      workspaceId: string;
      requesterId: string;
      approverId: string | null;
      shiftId: string;
      swapDate: string;
      reason: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO peo_shift_swaps (id, workspace_id, requester_id, approver_id, shift_id, swap_date, reason)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7)`,
      [id, input.workspaceId, input.requesterId, input.approverId, input.shiftId, input.swapDate, input.reason],
    );
    return id;
  }

  async decide(
    sql: SqlExecutor,
    id: string,
    status: 'approved' | 'rejected' | 'cancelled',
    userId: string,
    note: string | null,
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_shift_swaps
          SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4, updated_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING id`,
      [id, status, userId, note],
    );
    return rows.length > 0;
  }
}
