import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type ReviewRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  cycleName: string;
  periodStart: string;
  periodEnd: string;
  reviewerId: string | null;
  reviewerName: string | null;
  selfRating: number | null;
  managerRating: number | null;
  status: string;
  summary: string | null;
  strengths: string | null;
  improvements: string | null;
  createdBy: string;
  submittedAt: string | null;
  finalizedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type GoalRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  parentId: string | null;
  title: string;
  description: string | null;
  metric: string | null;
  targetValue: string | null;
  currentValue: string;
  dueDate: string | null;
  status: string;
  weightPct: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type FeedbackRow = {
  id: string;
  workspaceId: string;
  toEmployeeId: string;
  toEmployeeName: string;
  fromEmployeeId: string | null;
  fromEmployeeName: string | null;
  isAnonymous: boolean;
  kind: string;
  body: string;
  visibility: string;
  createdAt: string;
};

type ListFilter = {
  status?: string;
  q?: string;
  from?: string;
  to?: string;
  employeeIds?: readonly string[] | null;
  employeeId?: string;
  kind?: string;
  pendingOnly?: boolean;
};

function employeeFilter(alias: string, filter: ListFilter, params: unknown[]): string {
  if (filter.employeeId) {
    params.push(filter.employeeId);
    return ` AND ${alias}.employee_id = $${params.length}`;
  }
  if (filter.employeeIds !== undefined && filter.employeeIds !== null) {
    if (filter.employeeIds.length === 0) return ' AND false';
    params.push(filter.employeeIds);
    return ` AND ${alias}.employee_id = ANY($${params.length}::uuid[])`;
  }
  return '';
}

const REVIEW_SELECT = `
  SELECT r.id, r.workspace_id AS "workspaceId", r.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         r.cycle_name AS "cycleName",
         to_char(r.period_start, 'YYYY-MM-DD') AS "periodStart",
         to_char(r.period_end, 'YYYY-MM-DD') AS "periodEnd",
         r.reviewer_id AS "reviewerId",
         NULLIF(trim(rev.first_name || ' ' || rev.last_name), '') AS "reviewerName",
         r.self_rating AS "selfRating", r.manager_rating AS "managerRating",
         r.status, r.summary, r.strengths, r.improvements,
         r.created_by AS "createdBy",
         r.submitted_at AS "submittedAt", r.finalized_at AS "finalizedAt",
         r.created_at AS "createdAt", r.updated_at AS "updatedAt"
    FROM peo_performance_reviews r
    JOIN peo_employees e ON e.id = r.employee_id AND e.deleted_at IS NULL
    LEFT JOIN peo_employees rev ON rev.id = r.reviewer_id AND rev.deleted_at IS NULL`;

export class ReviewRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ReviewRow | null> {
    const rows = await sql.query<ReviewRow>(
      `${REVIEW_SELECT} WHERE r.workspace_id = $1 AND r.id = $2 AND r.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE r.workspace_id = $1 AND r.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND r.status = $${params.length}`;
    }
    if (filter.pendingOnly) {
      where += ` AND r.status IN ('self_review','manager_review','calibration')`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (r.cycle_name ILIKE $${params.length} OR e.first_name ILIKE $${params.length} OR e.last_name ILIKE $${params.length})`;
    }
    if (filter.from) {
      params.push(filter.from);
      where += ` AND r.period_end >= $${params.length}::date`;
    }
    if (filter.to) {
      params.push(filter.to);
      where += ` AND r.period_start <= $${params.length}::date`;
    }
    where += employeeFilter('r', filter, params);
    const items = await sql.query<ReviewRow>(
      `${REVIEW_SELECT} ${where} ORDER BY r.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_performance_reviews r
         JOIN peo_employees e ON e.id = r.employee_id AND e.deleted_at IS NULL ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (employeeIds !== null) {
      if (employeeIds.length === 0) {
        return { total: 0, draft: 0, inProgress: 0, finalized: 0, pendingApprovals: 0 };
      }
      params.push(employeeIds);
      extra = ` AND employee_id = ANY($${params.length}::uuid[])`;
    }
    const rows = await sql.query<{
      total: string;
      draft: string;
      inProgress: string;
      finalized: string;
      pending: string;
    }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'draft')::text AS draft,
              count(*) FILTER (WHERE status IN ('self_review','manager_review','calibration'))::text AS "inProgress",
              count(*) FILTER (WHERE status = 'finalized')::text AS finalized,
              count(*) FILTER (WHERE status IN ('manager_review','calibration'))::text AS pending
         FROM peo_performance_reviews
        WHERE workspace_id = $1 AND deleted_at IS NULL ${extra}`,
      params,
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      draft: Number(row?.draft ?? 0),
      inProgress: Number(row?.inProgress ?? 0),
      finalized: Number(row?.finalized ?? 0),
      pendingApprovals: Number(row?.pending ?? 0),
    };
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count
         FROM peo_performance_reviews
        WHERE workspace_id = $1 AND deleted_at IS NULL
        GROUP BY status ORDER BY status`,
      [workspaceId],
    );
    return rows.map((r) => ({ status: r.status, count: Number(r.count) }));
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, filter: ListFilter) {
    const found = await this.list(sql, workspaceId, filter, 5000, 0);
    return found.items;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    createdBy: string,
    input: {
      employeeId: string;
      cycleName: string;
      periodStart: string;
      periodEnd: string;
      reviewerId?: string | null;
      summary?: string | null;
      strengths?: string | null;
      improvements?: string | null;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_performance_reviews (
         id, workspace_id, employee_id, cycle_name, period_start, period_end,
         reviewer_id, summary, strengths, improvements, created_by
       ) VALUES ($1,$2,$3,$4,$5::date,$6::date,$7,$8,$9,$10,$11)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.cycleName,
        input.periodStart,
        input.periodEnd,
        input.reviewerId ?? null,
        input.summary ?? null,
        input.strengths ?? null,
        input.improvements ?? null,
        createdBy,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      cycleName: 'cycle_name',
      periodStart: 'period_start',
      periodEnd: 'period_end',
      reviewerId: 'reviewer_id',
      selfRating: 'self_rating',
      managerRating: 'manager_rating',
      status: 'status',
      summary: 'summary',
      strengths: 'strengths',
      improvements: 'improvements',
      submittedAt: 'submitted_at',
      finalizedAt: 'finalized_at',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        const cast = key === 'periodStart' || key === 'periodEnd' ? '::date' : '';
        sets.push(`${col} = $${params.length}${cast}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_performance_reviews SET ${sets.join(', ')}
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_performance_reviews SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      [workspaceId, id],
    );
    return rows.length > 0;
  }
}

const GOAL_SELECT = `
  SELECT g.id, g.workspace_id AS "workspaceId", g.employee_id AS "employeeId",
         trim(e.first_name || ' ' || e.last_name) AS "employeeName",
         g.parent_id AS "parentId", g.title, g.description, g.metric,
         g.target_value::text AS "targetValue", g.current_value::text AS "currentValue",
         to_char(g.due_date, 'YYYY-MM-DD') AS "dueDate",
         g.status, g.weight_pct AS "weightPct", g.created_by AS "createdBy",
         g.created_at AS "createdAt", g.updated_at AS "updatedAt"
    FROM peo_goals g
    JOIN peo_employees e ON e.id = g.employee_id AND e.deleted_at IS NULL`;

export class GoalRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<GoalRow | null> {
    const rows = await sql.query<GoalRow>(
      `${GOAL_SELECT} WHERE g.workspace_id = $1 AND g.id = $2 AND g.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE g.workspace_id = $1 AND g.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND g.status = $${params.length}`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (g.title ILIKE $${params.length} OR g.description ILIKE $${params.length})`;
    }
    if (filter.from) {
      params.push(filter.from);
      where += ` AND (g.due_date IS NULL OR g.due_date >= $${params.length}::date)`;
    }
    if (filter.to) {
      params.push(filter.to);
      where += ` AND (g.due_date IS NULL OR g.due_date <= $${params.length}::date)`;
    }
    where += employeeFilter('g', filter, params);
    const items = await sql.query<GoalRow>(
      `${GOAL_SELECT} ${where} ORDER BY g.due_date NULLS LAST, g.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_goals g ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (employeeIds !== null) {
      if (employeeIds.length === 0) return { total: 0, active: 0, atRisk: 0, completed: 0 };
      params.push(employeeIds);
      extra = ` AND employee_id = ANY($${params.length}::uuid[])`;
    }
    const rows = await sql.query<{ total: string; active: string; atRisk: string; completed: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'active')::text AS active,
              count(*) FILTER (WHERE status = 'at_risk')::text AS "atRisk",
              count(*) FILTER (WHERE status = 'completed')::text AS completed
         FROM peo_goals WHERE workspace_id = $1 AND deleted_at IS NULL ${extra}`,
      params,
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      atRisk: Number(row?.atRisk ?? 0),
      completed: Number(row?.completed ?? 0),
    };
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count FROM peo_goals
        WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status`,
      [workspaceId],
    );
    return rows.map((r) => ({ status: r.status, count: Number(r.count) }));
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, filter: ListFilter) {
    return (await this.list(sql, workspaceId, filter, 5000, 0)).items;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    createdBy: string,
    input: {
      employeeId: string;
      parentId?: string | null;
      title: string;
      description?: string | null;
      metric?: string | null;
      targetValue?: number | null;
      currentValue?: number;
      dueDate?: string | null;
      weightPct?: number;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_goals (
         id, workspace_id, employee_id, parent_id, title, description, metric,
         target_value, current_value, due_date, weight_pct, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11,$12)`,
      [
        id,
        workspaceId,
        input.employeeId,
        input.parentId ?? null,
        input.title,
        input.description ?? null,
        input.metric ?? null,
        input.targetValue ?? null,
        input.currentValue ?? 0,
        input.dueDate ?? null,
        input.weightPct ?? 100,
        createdBy,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
    const map: Record<string, string> = {
      title: 'title',
      description: 'description',
      metric: 'metric',
      targetValue: 'target_value',
      currentValue: 'current_value',
      dueDate: 'due_date',
      status: 'status',
      weightPct: 'weight_pct',
      parentId: 'parent_id',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}${key === 'dueDate' ? '::date' : ''}`);
      }
    }
    if (sets.length === 0) return false;
    sets.push('updated_at = now()');
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_goals SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_goals SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      [workspaceId, id],
    );
    return rows.length > 0;
  }
}

const FEEDBACK_SELECT = `
  SELECT f.id, f.workspace_id AS "workspaceId", f.to_employee_id AS "toEmployeeId",
         trim(to_e.first_name || ' ' || to_e.last_name) AS "toEmployeeName",
         CASE WHEN f.is_anonymous THEN NULL ELSE f.from_employee_id END AS "fromEmployeeId",
         CASE WHEN f.is_anonymous THEN NULL ELSE trim(from_e.first_name || ' ' || from_e.last_name) END AS "fromEmployeeName",
         f.is_anonymous AS "isAnonymous", f.kind, f.body, f.visibility, f.created_at AS "createdAt"
    FROM peo_feedback f
    JOIN peo_employees to_e ON to_e.id = f.to_employee_id AND to_e.deleted_at IS NULL
    LEFT JOIN peo_employees from_e ON from_e.id = f.from_employee_id AND from_e.deleted_at IS NULL`;

export class FeedbackRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<FeedbackRow | null> {
    const rows = await sql.query<FeedbackRow>(
      `${FEEDBACK_SELECT} WHERE f.workspace_id = $1 AND f.id = $2 AND f.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: ListFilter, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE f.workspace_id = $1 AND f.deleted_at IS NULL`;
    if (filter.kind) {
      params.push(filter.kind);
      where += ` AND f.kind = $${params.length}`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND f.body ILIKE $${params.length}`;
    }
    if (filter.employeeId) {
      params.push(filter.employeeId);
      where += ` AND f.to_employee_id = $${params.length}`;
    } else if (filter.employeeIds !== undefined && filter.employeeIds !== null) {
      if (filter.employeeIds.length === 0) where += ' AND false';
      else {
        params.push(filter.employeeIds);
        where += ` AND f.to_employee_id = ANY($${params.length}::uuid[])`;
      }
    }
    const items = await sql.query<FeedbackRow>(
      `${FEEDBACK_SELECT} ${where} ORDER BY f.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM peo_feedback f ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null) {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (employeeIds !== null) {
      if (employeeIds.length === 0) return { total: 0, praise: 0, constructive: 0, request: 0 };
      params.push(employeeIds);
      extra = ` AND to_employee_id = ANY($${params.length}::uuid[])`;
    }
    const rows = await sql.query<{ total: string; praise: string; constructive: string; request: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE kind = 'praise')::text AS praise,
              count(*) FILTER (WHERE kind = 'constructive')::text AS constructive,
              count(*) FILTER (WHERE kind = 'request')::text AS request
         FROM peo_feedback WHERE workspace_id = $1 AND deleted_at IS NULL ${extra}`,
      params,
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      praise: Number(row?.praise ?? 0),
      constructive: Number(row?.constructive ?? 0),
      request: Number(row?.request ?? 0),
    };
  }

  async analytics(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ kind: string; count: string }>(
      `SELECT kind, count(*)::text AS count FROM peo_feedback
        WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY kind`,
      [workspaceId],
    );
    return rows.map((r) => ({ kind: r.kind, count: Number(r.count) }));
  }

  async exportRows(sql: SqlExecutor, workspaceId: string, filter: ListFilter) {
    return (await this.list(sql, workspaceId, filter, 5000, 0)).items;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    input: {
      toEmployeeId: string;
      fromEmployeeId?: string | null;
      isAnonymous: boolean;
      kind: string;
      body: string;
      visibility: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_feedback (id, workspace_id, to_employee_id, from_employee_id, is_anonymous, kind, body, visibility)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        workspaceId,
        input.toEmployeeId,
        input.isAnonymous ? null : (input.fromEmployeeId ?? null),
        input.isAnonymous,
        input.kind,
        input.body,
        input.visibility,
      ],
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_feedback SET deleted_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING id`,
      [workspaceId, id],
    );
    return rows.length > 0;
  }
}
