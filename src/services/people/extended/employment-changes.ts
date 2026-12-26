import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import type { PeopleNotifier } from '../people-notifier.js';

type Due = {
  kind: 'transfer' | 'promotion';
  id: string;
  workspaceId: string;
  organizationId: string;
  employeeId: string;
  employeeUserId: string | null;
  targetId: string;
  payChangePct: number | null;
  effectiveDate: string;
  reviewedBy: string | null;
  requestedBy: string;
};

/**
 * Approved transfers and promotions take effect on their effective date: the employee's
 * department / designation (and pay, for promotions with a raise) change and the request
 * becomes `completed`. Run right after approval and from the hourly People pass.
 */
export class EmploymentChanges {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly notifier: PeopleNotifier,
  ) {}

  /** Applies everything due (optionally one request). Safe to call repeatedly. */
  async applyDue(tx: SqlExecutor, only?: { kind: Due['kind']; id: string }): Promise<number> {
    const rows = await tx.query<Due>(
      `SELECT * FROM (
         SELECT 'transfer' AS kind, t.id, t.workspace_id AS "workspaceId", ws.organization_id AS "organizationId",
                t.employee_id AS "employeeId", e.user_id AS "employeeUserId", t.to_department_id AS "targetId",
                NULL::float8 AS "payChangePct", to_char(t.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
                t.reviewed_by AS "reviewedBy", t.requested_by AS "requestedBy"
           FROM peo_transfers t
           JOIN peo_employees e ON e.id = t.employee_id AND e.deleted_at IS NULL
           JOIN core_workspaces ws ON ws.id = t.workspace_id
          WHERE t.status = 'approved' AND t.deleted_at IS NULL AND t.effective_date <= current_date
         UNION ALL
         SELECT 'promotion', p.id, p.workspace_id, ws.organization_id, p.employee_id, e.user_id, p.to_designation_id,
                p.pay_change_pct::float8, to_char(p.effective_date, 'YYYY-MM-DD'), p.reviewed_by, p.requested_by
           FROM peo_promotions p
           JOIN peo_employees e ON e.id = p.employee_id AND e.deleted_at IS NULL
           JOIN core_workspaces ws ON ws.id = p.workspace_id
          WHERE p.status = 'approved' AND p.deleted_at IS NULL AND p.effective_date <= current_date
       ) due
       WHERE ($1::text IS NULL OR (due.kind = $1 AND due.id = $2::uuid))
       ORDER BY "effectiveDate", id
       LIMIT 500`,
      [only?.kind ?? null, only?.id ?? null],
    );
    for (const row of rows) await this.applyOne(tx, row);
    return rows.length;
  }

  /** Hourly pass across all workspaces. */
  async applyAllDue(): Promise<number> {
    return this.sql.run((tx) => this.applyDue(tx));
  }

  private async applyOne(tx: SqlExecutor, row: Due): Promise<void> {
    const actor = row.reviewedBy ?? row.requestedBy;
    if (row.kind === 'transfer') {
      await tx.query(`UPDATE peo_employees SET department_id = $2, updated_at = now() WHERE id = $1`, [row.employeeId, row.targetId]);
      await tx.query(`UPDATE peo_transfers SET status = 'completed', updated_at = now() WHERE id = $1 AND status = 'approved'`, [row.id]);
    } else {
      const [pay] = await tx.query<{ salary: number | null; currency: string | null }>(
        `UPDATE peo_employees
            SET designation_id = $2,
                salary = CASE WHEN $3::numeric IS NULL OR salary IS NULL THEN salary ELSE round(salary * (1 + $3::numeric / 100), 2) END,
                updated_at = now()
          WHERE id = $1
          RETURNING salary::float8 AS salary, currency`,
        [row.employeeId, row.targetId, row.payChangePct],
      );
      if (row.payChangePct !== null && pay?.salary != null) {
        await tx.query(
          `UPDATE peo_compensation_records SET status = 'superseded', updated_at = now()
            WHERE employee_id = $1 AND status = 'active' AND deleted_at IS NULL`,
          [row.employeeId],
        );
        await tx.query(
          `INSERT INTO peo_compensation_records
             (id, workspace_id, employee_id, effective_date, base_pay, currency, pay_frequency, change_reason, status, approved_by, approved_at, created_by)
           VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'USD'), 'annual', $7, 'active', $8, now(), $8)`,
          [randomUUID(), row.workspaceId, row.employeeId, row.effectiveDate, pay.salary, pay.currency, `Promotion (${row.payChangePct}% raise)`, actor],
        );
      }
      await tx.query(`UPDATE peo_promotions SET status = 'completed', updated_at = now() WHERE id = $1 AND status = 'approved'`, [row.id]);
    }
    if (row.employeeUserId) {
      await this.notifier.notify(tx, {
        userId: row.employeeUserId,
        workspaceId: row.workspaceId,
        kind: `${row.kind}.effective`,
        title: row.kind === 'transfer' ? 'Your transfer is now effective' : 'Your promotion is now effective',
        body: `Effective ${row.effectiveDate}. Your profile has been updated.`,
        actionUrl: `/org/${row.organizationId}/w/${row.workspaceId}/people/me`,
        metadata: { [`${row.kind}Id`]: row.id },
        actorId: actor,
      });
    }
  }
}
