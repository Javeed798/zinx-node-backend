import { randomUUID } from 'node:crypto';

import type { PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type BalanceRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  leaveTypeId: string;
  leaveTypeCode: string;
  leaveTypeName: string;
  leaveTypeColor: string;
  isPaid: boolean;
  year: number;
  allocated: number;
  used: number;
  pending: number;
  encashed: number;
  expired: number;
  carriedOut: number;
  available: number;
};

export type BalanceDelta = Partial<{
  allocated: number;
  used: number;
  pending: number;
  encashed: number;
  expired: number;
  carriedOut: number;
}>;

export type LedgerEntryType =
  | 'allocation'
  | 'accrual'
  | 'adjustment'
  | 'carry_in'
  | 'carry_out'
  | 'comp_off'
  | 'request_reserved'
  | 'request_released'
  | 'request_used'
  | 'request_restored'
  | 'encashment_reserved'
  | 'encashment_released'
  | 'encashment_paid'
  | 'expiry';

export type LedgerRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  leaveTypeId: string;
  leaveTypeName: string;
  year: number;
  entryType: LedgerEntryType;
  delta: number;
  balanceAfter: number;
  referenceType: string | null;
  referenceId: string | null;
  note: string | null;
  actorName: string | null;
  createdAt: Date;
};

export type BalanceFilter = {
  year: number;
  employeeId?: string;
  leaveTypeId?: string;
  departmentId?: string;
  search?: string;
  /** Restrict to this manager's direct reports. */
  managerId?: string;
};

const AVAILABLE = `(b.allocated - b.used - b.pending - b.encashed - b.expired - b.carried_out)`;

const SELECT = `
  SELECT b.id, b.workspace_id AS "workspaceId", b.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         d.name AS "departmentName",
         b.leave_type_id AS "leaveTypeId", t.code AS "leaveTypeCode", t.name AS "leaveTypeName",
         t.color AS "leaveTypeColor", t.is_paid AS "isPaid", b.year,
         b.allocated::float8 AS allocated, b.used::float8 AS used, b.pending::float8 AS pending,
         b.encashed::float8 AS encashed, b.expired::float8 AS expired,
         b.carried_out::float8 AS "carriedOut", ${AVAILABLE}::float8 AS available
    FROM peo_leave_balances b
    JOIN peo_leave_types t ON t.id = b.leave_type_id
    JOIN peo_employees e ON e.id = b.employee_id
    LEFT JOIN cfg_options d ON d.id = e.department_id`;

const COLUMN: Record<keyof BalanceDelta, string> = {
  allocated: 'allocated',
  used: 'used',
  pending: 'pending',
  encashed: 'encashed',
  expired: 'expired',
  carriedOut: 'carried_out',
};

export class LeaveBalanceRepository {
  /** Creates the row when missing; returns true if this call created it. */
  async ensure(
    sql: SqlExecutor,
    input: { workspaceId: string; employeeId: string; leaveTypeId: string; year: number; allocated: number },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `INSERT INTO peo_leave_balances (id, workspace_id, employee_id, leave_type_id, year, allocated)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (employee_id, leave_type_id, year) DO NOTHING
       RETURNING id`,
      [randomUUID(), input.workspaceId, input.employeeId, input.leaveTypeId, input.year, input.allocated],
    );
    return rows.length > 0;
  }

  async find(
    sql: SqlExecutor,
    employeeId: string,
    leaveTypeId: string,
    year: number,
    lock = false,
  ): Promise<BalanceRow | null> {
    const rows = await sql.query<BalanceRow>(
      `${SELECT} WHERE b.employee_id = $1 AND b.leave_type_id = $2 AND b.year = $3
       ${lock ? 'FOR UPDATE OF b' : ''}`,
      [employeeId, leaveTypeId, year],
    );
    return rows[0] ?? null;
  }

  /** Applies signed deltas atomically and returns the new available balance. */
  async apply(
    sql: SqlExecutor,
    employeeId: string,
    leaveTypeId: string,
    year: number,
    delta: BalanceDelta,
  ): Promise<number> {
    const entries = Object.entries(delta).filter(([, value]) => value !== undefined && value !== 0) as [
      keyof BalanceDelta,
      number,
    ][];
    const sets = entries.map(([key], index) => `${COLUMN[key]} = ${COLUMN[key]} + $${index + 4}`);
    sets.push('updated_at = now()');
    const rows = await sql.query<{ available: number }>(
      `UPDATE peo_leave_balances b SET ${sets.join(', ')}
        WHERE b.employee_id = $1 AND b.leave_type_id = $2 AND b.year = $3
        RETURNING ${AVAILABLE}::float8 AS available`,
      [employeeId, leaveTypeId, year, ...entries.map(([, value]) => value)],
    );
    return rows[0]?.available ?? 0;
  }

  async forEmployee(sql: SqlExecutor, employeeId: string, year: number): Promise<BalanceRow[]> {
    return sql.query<BalanceRow>(
      `${SELECT} WHERE b.employee_id = $1 AND b.year = $2 AND (t.is_active OR b.allocated <> 0)
       ORDER BY t.sort_order, lower(t.name)`,
      [employeeId, year],
    );
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: BalanceFilter,
    page: PageQuery,
  ): Promise<{ items: BalanceRow[]; total: number }> {
    const where = `
      WHERE b.workspace_id = $1 AND b.year = $2 AND e.deleted_at IS NULL
        AND ($3::uuid IS NULL OR b.employee_id = $3)
        AND ($4::uuid IS NULL OR b.leave_type_id = $4)
        AND ($5::uuid IS NULL OR e.department_id = $5)
        AND ($6::text IS NULL OR (e.first_name || ' ' || e.last_name) ILIKE $6 OR e.email ILIKE $6)
        AND ($7::uuid IS NULL OR e.manager_id = $7)`;
    const params = [
      workspaceId,
      filter.year,
      filter.employeeId ?? null,
      filter.leaveTypeId ?? null,
      filter.departmentId ?? null,
      filter.search ? `%${filter.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null,
      filter.managerId ?? null,
    ];
    const items = await sql.query<BalanceRow>(
      `${SELECT} ${where}
       ORDER BY lower(e.first_name), lower(e.last_name), t.sort_order, lower(t.name)
       LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_balances b
         JOIN peo_employees e ON e.id = b.employee_id
        ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async appendLedger(
    sql: SqlExecutor,
    entry: {
      workspaceId: string;
      employeeId: string;
      leaveTypeId: string;
      year: number;
      entryType: LedgerEntryType;
      delta: number;
      balanceAfter: number;
      referenceType?: string | null;
      referenceId?: string | null;
      note?: string | null;
      actorUserId?: string | null;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_leave_ledger
         (id, workspace_id, employee_id, leave_type_id, year, entry_type, delta, balance_after,
          reference_type, reference_id, note, actor_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        randomUUID(),
        entry.workspaceId,
        entry.employeeId,
        entry.leaveTypeId,
        entry.year,
        entry.entryType,
        entry.delta,
        entry.balanceAfter,
        entry.referenceType ?? null,
        entry.referenceId ?? null,
        entry.note ?? null,
        entry.actorUserId ?? null,
      ],
    );
  }

  async ledger(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { year: number; employeeId?: string; leaveTypeId?: string; managerId?: string },
    page: PageQuery,
  ): Promise<{ items: LedgerRow[]; total: number }> {
    const where = `
      WHERE l.workspace_id = $1 AND l.year = $2
        AND ($3::uuid IS NULL OR l.employee_id = $3)
        AND ($4::uuid IS NULL OR l.leave_type_id = $4)
        AND ($5::uuid IS NULL OR e.manager_id = $5)`;
    const params = [workspaceId, filter.year, filter.employeeId ?? null, filter.leaveTypeId ?? null, filter.managerId ?? null];
    const items = await sql.query<LedgerRow>(
      `SELECT l.id, l.employee_id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName",
              l.leave_type_id AS "leaveTypeId", t.name AS "leaveTypeName", l.year,
              l.entry_type AS "entryType", l.delta::float8 AS delta,
              l.balance_after::float8 AS "balanceAfter",
              l.reference_type AS "referenceType", l.reference_id AS "referenceId", l.note,
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "actorName",
              l.created_at AS "createdAt"
         FROM peo_leave_ledger l
         JOIN peo_employees e ON e.id = l.employee_id
         JOIN peo_leave_types t ON t.id = l.leave_type_id
         LEFT JOIN core_users u ON u.id = l.actor_user_id
        ${where}
        ORDER BY l.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM peo_leave_ledger l JOIN peo_employees e ON e.id = l.employee_id ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }
}
