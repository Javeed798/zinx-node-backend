import type { PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type ManpowerPlanRow = {
  id: string;
  title: string;
  departmentId: string | null;
  departmentName: string | null;
  designationId: string | null;
  designationName: string | null;
  fiscalYear: number | null;
  periodLabel: string | null;
  targetHeadcount: number;
  status: string;
  notes: string | null;
  actualHeadcount: number;
  createdAt: Date;
};

const SELECT = `
  SELECT p.id,
         p.title,
         p.department_id AS "departmentId",
         dept.name AS "departmentName",
         p.designation_id AS "designationId",
         des.name AS "designationName",
         p.fiscal_year AS "fiscalYear",
         p.period_label AS "periodLabel",
         p.target_headcount AS "targetHeadcount",
         p.status,
         p.notes,
         p.created_at AS "createdAt",
         (
           SELECT count(*)::int
             FROM peo_employees e
            WHERE e.workspace_id = p.workspace_id
              AND e.deleted_at IS NULL
              AND e.status IN ('active', 'pending', 'on_leave')
              AND (p.department_id IS NULL OR e.department_id = p.department_id)
              AND (p.designation_id IS NULL OR e.designation_id = p.designation_id)
         ) AS "actualHeadcount"
    FROM peo_manpower_plans p
    LEFT JOIN cfg_options dept ON dept.id = p.department_id
    LEFT JOIN cfg_options des ON des.id = p.designation_id`;

export class ManpowerRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    page: PageQuery,
  ): Promise<{ items: ManpowerPlanRow[]; total: number }> {
    const where = `p.workspace_id = $1 AND p.deleted_at IS NULL`;
    const totals = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM peo_manpower_plans p WHERE ${where}`,
      [workspaceId],
    );
    const items = await sql.query<ManpowerPlanRow>(
      `${SELECT} WHERE ${where} ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`,
      [workspaceId, page.pageSize, page.offset],
    );
    return { items, total: totals[0]?.n ?? 0 };
  }

  async insert(
    sql: SqlExecutor,
    row: {
      id: string;
      organizationId: string;
      workspaceId: string;
      title: string;
      departmentId: string | null;
      designationId: string | null;
      fiscalYear: number | null;
      periodLabel: string | null;
      targetHeadcount: number;
      status: string;
      notes: string | null;
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_manpower_plans (
         id, organization_id, workspace_id, title, department_id, designation_id,
         fiscal_year, period_label, target_headcount, status, notes, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        row.id,
        row.organizationId,
        row.workspaceId,
        row.title,
        row.departmentId,
        row.designationId,
        row.fiscalYear,
        row.periodLabel,
        row.targetHeadcount,
        row.status,
        row.notes,
        row.createdBy,
      ],
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const map: Record<string, string> = {
      title: 'title',
      departmentId: 'department_id',
      designationId: 'designation_id',
      fiscalYear: 'fiscal_year',
      periodLabel: 'period_label',
      targetHeadcount: 'target_headcount',
      status: 'status',
      notes: 'notes',
    };
    const sets: string[] = [];
    const params: unknown[] = [id, workspaceId];
    for (const [key, col] of Object.entries(map)) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_manpower_plans SET ${sets.join(', ')}
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ManpowerPlanRow | null> {
    const rows = await sql.query<ManpowerPlanRow>(`${SELECT} WHERE p.id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL`, [
      id,
      workspaceId,
    ]);
    return rows[0] ?? null;
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_manpower_plans SET deleted_at = now(), updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
      [id, workspaceId],
    );
    return rows.length > 0;
  }
}
