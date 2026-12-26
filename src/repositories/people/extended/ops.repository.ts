import type { SqlExecutor } from '../../../platform/sql/sql-session.js';

export type StatusCount = { status: string; count: number };

const EMP_JOIN = `
  LEFT JOIN peo_employees emp ON emp.id = t.employee_id AND emp.deleted_at IS NULL
  LEFT JOIN cfg_options dept ON dept.id = emp.department_id`;

const EMP_SELECT = `,
  t.employee_id AS "employeeId",
  trim(emp.first_name || ' ' || emp.last_name) AS "employeeName",
  emp.email AS "employeeEmail",
  emp.manager_id AS "managerId"`;

function idsFilter(column: string, ids: readonly string[] | null, params: unknown[]): string {
  if (ids === null) return '';
  params.push(ids);
  return ` AND ${column} = ANY($${params.length}::uuid[])`;
}

function textSearch(q: string | undefined, cols: string[], params: unknown[]): string {
  if (!q?.trim()) return '';
  params.push(`%${q.trim()}%`);
  const idx = params.length;
  return ` AND (${cols.map((c) => `${c} ILIKE $${idx}`).join(' OR ')})`;
}

function dateRange(from: string | undefined, to: string | undefined, col: string, params: unknown[]): string {
  let sql = '';
  if (from) {
    params.push(from);
    sql += ` AND ${col} >= $${params.length}::date`;
  }
  if (to) {
    params.push(to);
    sql += ` AND ${col} <= $${params.length}::date`;
  }
  return sql;
}

export type ContractRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  employeeEmail: string;
  managerId: string | null;
  contractType: string;
  title: string;
  startDate: string;
  endDate: string | null;
  status: string;
  termsSummary: string | null;
  documentId: string | null;
  createdAt: string;
  updatedAt: string;
};

export class ContractRepository {
  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null): Promise<StatusCount[]> {
    const params: unknown[] = [workspaceId];
    const filter = idsFilter('employee_id', employeeIds, params);
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_contracts
        WHERE workspace_id = $1 AND deleted_at IS NULL ${filter}
        GROUP BY status`,
      params,
    );
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: {
      employeeIds: readonly string[] | null;
      status?: string;
      q?: string;
      from?: string;
      to?: string;
      employeeId?: string;
    },
    limit: number,
    offset: number,
  ): Promise<{ items: ContractRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE t.workspace_id = $1 AND t.deleted_at IS NULL`;
    where += idsFilter('t.employee_id', filter.employeeIds, params);
    if (filter.status) {
      params.push(filter.status);
      where += ` AND t.status = $${params.length}`;
    }
    if (filter.employeeId) {
      params.push(filter.employeeId);
      where += ` AND t.employee_id = $${params.length}`;
    }
    where += textSearch(filter.q, ['t.title', 'emp.first_name', 'emp.last_name', 'emp.email'], params);
    where += dateRange(filter.from, filter.to, 't.start_date', params);

    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_contracts t
       ${EMP_JOIN} ${where}`,
      params,
    );
    const items = await sql.query<ContractRow>(
      `SELECT t.id, t.workspace_id AS "workspaceId", t.contract_type AS "contractType", t.title,
              to_char(t.start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(t.end_date, 'YYYY-MM-DD') AS "endDate",
              t.status, t.terms_summary AS "termsSummary", t.document_id AS "documentId",
              t.created_at AS "createdAt", t.updated_at AS "updatedAt"
              ${EMP_SELECT}
         FROM peo_contracts t ${EMP_JOIN} ${where}
         ORDER BY t.start_date DESC, t.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ContractRow | null> {
    const rows = await sql.query<ContractRow>(
      `SELECT t.id, t.workspace_id AS "workspaceId", t.contract_type AS "contractType", t.title,
              to_char(t.start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(t.end_date, 'YYYY-MM-DD') AS "endDate",
              t.status, t.terms_summary AS "termsSummary", t.document_id AS "documentId",
              t.created_at AS "createdAt", t.updated_at AS "updatedAt"
              ${EMP_SELECT}
         FROM peo_contracts t ${EMP_JOIN}
        WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    userId: string,
    row: {
      employeeId: string;
      contractType: string;
      title: string;
      startDate: string;
      endDate: string | null;
      termsSummary: string | null;
      documentId: string | null;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_contracts (id, workspace_id, employee_id, contract_type, title, start_date, end_date,
         terms_summary, document_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        workspaceId,
        row.employeeId,
        row.contractType,
        row.title,
        row.startDate,
        row.endDate,
        row.termsSummary,
        row.documentId,
        userId,
      ],
    );
  }

  async patch(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const map: Record<string, string> = {
      contractType: 'contract_type',
      title: 'title',
      startDate: 'start_date',
      endDate: 'end_date',
      status: 'status',
      termsSummary: 'terms_summary',
      documentId: 'document_id',
      employeeId: 'employee_id',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        params.push(fields[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_contracts SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async exportRows(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { employeeIds: readonly string[] | null; status?: string; from?: string; to?: string },
  ): Promise<ContractRow[]> {
    const result = await this.list(sql, workspaceId, { ...filter, q: undefined }, 10_000, 0);
    return result.items;
  }
}

export type AssetRow = {
  id: string;
  workspaceId: string;
  assetTag: string;
  name: string;
  category: string;
  serialNumber: string | null;
  assignedTo: string | null;
  assigneeName: string | null;
  managerId: string | null;
  status: string;
  purchaseDate: string | null;
  purchaseValue: number | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
};

export class AssetRepository {
  async overview(sql: SqlExecutor, workspaceId: string, assigneeIds: readonly string[] | null): Promise<StatusCount[]> {
    const params: unknown[] = [workspaceId];
    const filter = assigneeIds === null ? '' : idsFilter('assigned_to', assigneeIds, params);
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_assets
        WHERE workspace_id = $1 AND deleted_at IS NULL ${filter}
        GROUP BY status`,
      params,
    );
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: {
      assigneeIds: readonly string[] | null;
      status?: string;
      category?: string;
      q?: string;
    },
    limit: number,
    offset: number,
  ): Promise<{ items: AssetRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE a.workspace_id = $1 AND a.deleted_at IS NULL`;
    if (filter.assigneeIds !== null) {
      where += idsFilter('a.assigned_to', filter.assigneeIds, params);
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND a.status = $${params.length}`;
    }
    if (filter.category) {
      params.push(filter.category);
      where += ` AND a.category = $${params.length}`;
    }
    where += textSearch(filter.q, ['a.name', 'a.asset_tag', 'a.serial_number'], params);

    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_assets a ${where}`,
      params,
    );
    const items = await sql.query<AssetRow>(
      `SELECT a.id, a.workspace_id AS "workspaceId", a.asset_tag AS "assetTag", a.name, a.category,
              a.serial_number AS "serialNumber", a.assigned_to AS "assignedTo",
              trim(e.first_name || ' ' || e.last_name) AS "assigneeName",
              e.manager_id AS "managerId",
              a.status,
              to_char(a.purchase_date, 'YYYY-MM-DD') AS "purchaseDate",
              a.purchase_value AS "purchaseValue",
              a.notes, a.created_at AS "createdAt", a.updated_at AS "updatedAt"
         FROM peo_assets a
         LEFT JOIN peo_employees e ON e.id = a.assigned_to AND e.deleted_at IS NULL
         ${where}
         ORDER BY a.asset_tag ASC
         LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<AssetRow | null> {
    const rows = await sql.query<AssetRow>(
      `SELECT a.id, a.workspace_id AS "workspaceId", a.asset_tag AS "assetTag", a.name, a.category,
              a.serial_number AS "serialNumber", a.assigned_to AS "assignedTo",
              trim(e.first_name || ' ' || e.last_name) AS "assigneeName",
              e.manager_id AS "managerId",
              a.status,
              to_char(a.purchase_date, 'YYYY-MM-DD') AS "purchaseDate",
              a.purchase_value AS "purchaseValue",
              a.notes, a.created_at AS "createdAt", a.updated_at AS "updatedAt"
         FROM peo_assets a
         LEFT JOIN peo_employees e ON e.id = a.assigned_to AND e.deleted_at IS NULL
        WHERE a.workspace_id = $1 AND a.id = $2 AND a.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, id: string, workspaceId: string, userId: string, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO peo_assets (id, workspace_id, asset_tag, name, category, serial_number, assigned_to,
         status, purchase_date, purchase_value, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        workspaceId,
        row.assetTag,
        row.name,
        row.category ?? 'hardware',
        row.serialNumber ?? null,
        row.assignedTo ?? null,
        row.assignedTo ? 'assigned' : 'available',
        row.purchaseDate ?? null,
        row.purchaseValue ?? null,
        row.notes ?? null,
        userId,
      ],
    );
  }

  async patch(sql: SqlExecutor, workspaceId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      assetTag: 'asset_tag',
      name: 'name',
      category: 'category',
      serialNumber: 'serial_number',
      assignedTo: 'assigned_to',
      status: 'status',
      purchaseDate: 'purchase_date',
      purchaseValue: 'purchase_value',
      notes: 'notes',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        params.push(fields[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_assets SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async exportRows(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { assigneeIds: readonly string[] | null; status?: string },
  ): Promise<AssetRow[]> {
    return (await this.list(sql, workspaceId, { ...filter, q: undefined }, 10_000, 0)).items;
  }
}

export type EngagementSurveyRow = {
  id: string;
  workspaceId: string;
  title: string;
  status: string;
  questions: unknown;
  opensAt: string | null;
  closesAt: string | null;
  responseCount: number;
  createdAt: string;
  updatedAt: string;
};

export class EngagementRepository {
  async overview(sql: SqlExecutor, workspaceId: string): Promise<StatusCount[]> {
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_engagement_surveys
        WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status`,
      [workspaceId],
    );
  }

  async listSurveys(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string; q?: string },
    limit: number,
    offset: number,
  ): Promise<{ items: EngagementSurveyRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE s.workspace_id = $1 AND s.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND s.status = $${params.length}`;
    }
    where += textSearch(filter.q, ['s.title'], params);
    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_engagement_surveys s ${where}`,
      params,
    );
    const items = await sql.query<EngagementSurveyRow>(
      `SELECT s.id, s.workspace_id AS "workspaceId", s.title, s.status, s.questions,
              s.opens_at AS "opensAt", s.closes_at AS "closesAt",
              (SELECT count(*)::int FROM peo_engagement_responses r WHERE r.survey_id = s.id) AS "responseCount",
              s.created_at AS "createdAt", s.updated_at AS "updatedAt"
         FROM peo_engagement_surveys s ${where}
         ORDER BY s.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async findSurvey(sql: SqlExecutor, workspaceId: string, id: string): Promise<EngagementSurveyRow | null> {
    const rows = await sql.query<EngagementSurveyRow>(
      `SELECT s.id, s.workspace_id AS "workspaceId", s.title, s.status, s.questions,
              s.opens_at AS "opensAt", s.closes_at AS "closesAt",
              (SELECT count(*)::int FROM peo_engagement_responses r WHERE r.survey_id = s.id) AS "responseCount",
              s.created_at AS "createdAt", s.updated_at AS "updatedAt"
         FROM peo_engagement_surveys s
        WHERE s.workspace_id = $1 AND s.id = $2 AND s.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insertSurvey(sql: SqlExecutor, id: string, workspaceId: string, userId: string, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO peo_engagement_surveys (id, workspace_id, title, questions, opens_at, closes_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, workspaceId, row.title, JSON.stringify(row.questions ?? []), row.opensAt ?? null, row.closesAt ?? null, userId],
    );
  }

  async patchSurvey(sql: SqlExecutor, workspaceId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    if (fields.title !== undefined) {
      params.push(fields.title);
      sets.push(`title = $${params.length}`);
    }
    if (fields.status !== undefined) {
      params.push(fields.status);
      sets.push(`status = $${params.length}`);
    }
    if (fields.questions !== undefined) {
      params.push(JSON.stringify(fields.questions));
      sets.push(`questions = $${params.length}::jsonb`);
    }
    if (fields.opensAt !== undefined) {
      params.push(fields.opensAt);
      sets.push(`opens_at = $${params.length}`);
    }
    if (fields.closesAt !== undefined) {
      params.push(fields.closesAt);
      sets.push(`closes_at = $${params.length}`);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_engagement_surveys SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async upsertResponse(
    sql: SqlExecutor,
    id: string,
    surveyId: string,
    employeeId: string,
    answers: Record<string, unknown>,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_engagement_responses (id, survey_id, employee_id, answers)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (survey_id, employee_id) DO UPDATE SET answers = EXCLUDED.answers, submitted_at = now()`,
      [id, surveyId, employeeId, JSON.stringify(answers)],
    );
  }

  async analytics(sql: SqlExecutor, workspaceId: string): Promise<{ openSurveys: number; totalResponses: number }> {
    const rows = await sql.query<{ openSurveys: number; totalResponses: number }>(
      `SELECT
         (SELECT count(*)::int FROM peo_engagement_surveys WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open') AS "openSurveys",
         (SELECT count(*)::int FROM peo_engagement_responses r
            JOIN peo_engagement_surveys s ON s.id = r.survey_id AND s.workspace_id = $1 AND s.deleted_at IS NULL) AS "totalResponses"`,
      [workspaceId],
    );
    return rows[0] ?? { openSurveys: 0, totalResponses: 0 };
  }
}

export type HrRequestRow = {
  id: string;
  workspaceId: string;
  employeeId: string;
  employeeName: string;
  employeeEmail: string;
  managerId: string | null;
  kind: string;
  title: string;
  body: string;
  priority: string;
  status: string;
  assigneeId: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export class HrRequestRepository {
  async overview(sql: SqlExecutor, workspaceId: string, employeeIds: readonly string[] | null): Promise<StatusCount[]> {
    const params: unknown[] = [workspaceId];
    const filter = idsFilter('employee_id', employeeIds, params);
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_hr_requests
        WHERE workspace_id = $1 AND deleted_at IS NULL ${filter} GROUP BY status`,
      params,
    );
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: {
      employeeIds: readonly string[] | null;
      status?: string;
      kind?: string;
      priority?: string;
      q?: string;
    },
    limit: number,
    offset: number,
  ): Promise<{ items: HrRequestRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE t.workspace_id = $1 AND t.deleted_at IS NULL`;
    where += idsFilter('t.employee_id', filter.employeeIds, params);
    if (filter.status) {
      params.push(filter.status);
      where += ` AND t.status = $${params.length}`;
    }
    if (filter.kind) {
      params.push(filter.kind);
      where += ` AND t.kind = $${params.length}`;
    }
    if (filter.priority) {
      params.push(filter.priority);
      where += ` AND t.priority = $${params.length}`;
    }
    where += textSearch(filter.q, ['t.title', 't.body', 'emp.first_name', 'emp.last_name'], params);

    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_hr_requests t ${EMP_JOIN} ${where}`,
      params,
    );
    const items = await sql.query<HrRequestRow>(
      `SELECT t.id, t.workspace_id AS "workspaceId", t.kind, t.title, t.body, t.priority, t.status,
              t.assignee_id AS "assigneeId", t.resolved_at AS "resolvedAt",
              t.created_at AS "createdAt", t.updated_at AS "updatedAt"
              ${EMP_SELECT}
         FROM peo_hr_requests t ${EMP_JOIN} ${where}
         ORDER BY t.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<HrRequestRow | null> {
    const rows = await sql.query<HrRequestRow>(
      `SELECT t.id, t.workspace_id AS "workspaceId", t.kind, t.title, t.body, t.priority, t.status,
              t.assignee_id AS "assigneeId", t.resolved_at AS "resolvedAt",
              t.created_at AS "createdAt", t.updated_at AS "updatedAt"
              ${EMP_SELECT}
         FROM peo_hr_requests t ${EMP_JOIN}
        WHERE t.workspace_id = $1 AND t.id = $2 AND t.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, id: string, workspaceId: string, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO peo_hr_requests (id, workspace_id, employee_id, kind, title, body, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, workspaceId, row.employeeId, row.kind ?? 'general', row.title, row.body, row.priority ?? 'medium'],
    );
  }

  async patch(sql: SqlExecutor, workspaceId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      kind: 'kind',
      title: 'title',
      body: 'body',
      priority: 'priority',
      status: 'status',
      assigneeId: 'assignee_id',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        params.push(fields[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (fields.status === 'resolved' || fields.status === 'closed') {
      sets.push(`resolved_at = coalesce(resolved_at, now())`);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_hr_requests SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async exportRows(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { employeeIds: readonly string[] | null; status?: string },
  ): Promise<HrRequestRow[]> {
    return (await this.list(sql, workspaceId, { ...filter, q: undefined }, 10_000, 0)).items;
  }
}

export type ComplianceRow = {
  id: string;
  workspaceId: string;
  title: string;
  category: string;
  dueDate: string | null;
  status: string;
  ownerId: string | null;
  ownerName: string | null;
  managerId: string | null;
  evidenceRef: string | null;
  recurrence: string | null;
  notes: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export class ComplianceRepository {
  async overview(sql: SqlExecutor, workspaceId: string, ownerIds: readonly string[] | null): Promise<StatusCount[]> {
    const params: unknown[] = [workspaceId];
    const filter = ownerIds === null ? '' : idsFilter('owner_id', ownerIds, params);
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_compliance_items
        WHERE workspace_id = $1 AND deleted_at IS NULL ${filter} GROUP BY status`,
      params,
    );
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ownerIds: readonly string[] | null; status?: string; category?: string; q?: string; from?: string; to?: string },
    limit: number,
    offset: number,
  ): Promise<{ items: ComplianceRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE c.workspace_id = $1 AND c.deleted_at IS NULL`;
    if (filter.ownerIds !== null) {
      where += idsFilter('c.owner_id', filter.ownerIds, params);
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND c.status = $${params.length}`;
    }
    if (filter.category) {
      params.push(filter.category);
      where += ` AND c.category = $${params.length}`;
    }
    where += textSearch(filter.q, ['c.title', 'c.notes'], params);
    where += dateRange(filter.from, filter.to, 'c.due_date', params);

    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_compliance_items c ${where}`,
      params,
    );
    const items = await sql.query<ComplianceRow>(
      `SELECT c.id, c.workspace_id AS "workspaceId", c.title, c.category,
              to_char(c.due_date, 'YYYY-MM-DD') AS "dueDate", c.status,
              c.owner_id AS "ownerId", trim(o.first_name || ' ' || o.last_name) AS "ownerName",
              o.manager_id AS "managerId",
              c.evidence_ref AS "evidenceRef", c.recurrence, c.notes,
              c.completed_at AS "completedAt", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
         FROM peo_compliance_items c
         LEFT JOIN peo_employees o ON o.id = c.owner_id AND o.deleted_at IS NULL
         ${where}
         ORDER BY c.due_date NULLS LAST, c.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ComplianceRow | null> {
    const rows = await sql.query<ComplianceRow>(
      `SELECT c.id, c.workspace_id AS "workspaceId", c.title, c.category,
              to_char(c.due_date, 'YYYY-MM-DD') AS "dueDate", c.status,
              c.owner_id AS "ownerId", trim(o.first_name || ' ' || o.last_name) AS "ownerName",
              o.manager_id AS "managerId",
              c.evidence_ref AS "evidenceRef", c.recurrence, c.notes,
              c.completed_at AS "completedAt", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
         FROM peo_compliance_items c
         LEFT JOIN peo_employees o ON o.id = c.owner_id AND o.deleted_at IS NULL
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, id: string, workspaceId: string, userId: string, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO peo_compliance_items (id, workspace_id, title, category, due_date, owner_id, evidence_ref, recurrence, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        workspaceId,
        row.title,
        row.category ?? 'policy',
        row.dueDate ?? null,
        row.ownerId ?? null,
        row.evidenceRef ?? null,
        row.recurrence ?? null,
        row.notes ?? null,
        userId,
      ],
    );
  }

  async patch(sql: SqlExecutor, workspaceId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      title: 'title',
      category: 'category',
      dueDate: 'due_date',
      status: 'status',
      ownerId: 'owner_id',
      evidenceRef: 'evidence_ref',
      recurrence: 'recurrence',
      notes: 'notes',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        params.push(fields[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (fields.status === 'completed') {
      sets.push(`completed_at = coalesce(completed_at, now())`);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_compliance_items SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async exportRows(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ownerIds: readonly string[] | null; status?: string },
  ): Promise<ComplianceRow[]> {
    return (await this.list(sql, workspaceId, { ...filter, q: undefined }, 10_000, 0)).items;
  }
}

export type PolicyRow = {
  id: string;
  workspaceId: string;
  title: string;
  category: string;
  summary: string | null;
  body: string | null;
  status: string;
  effectiveDate: string | null;
  ownerId: string | null;
  ownerName: string | null;
  requiresAck: boolean;
  acknowledgementCount: number;
  acknowledgedByMe: boolean;
  createdAt: string;
  updatedAt: string;
};

export class PolicyRepository {
  async overview(sql: SqlExecutor, workspaceId: string, status?: string): Promise<StatusCount[]> {
    const params: unknown[] = [workspaceId];
    const filter = status ? (params.push(status), ` AND status = $${params.length}`) : '';
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_policies
        WHERE workspace_id = $1 AND deleted_at IS NULL ${filter} GROUP BY status`,
      params,
    );
  }

  async analytics(
    sql: SqlExecutor,
    workspaceId: string,
    employeeId: string | null,
  ): Promise<{ publishedCount: number; acknowledgementCount: number; pendingAcknowledgements: number }> {
    const rows = await sql.query<{
      publishedCount: number;
      acknowledgementCount: number;
      pendingAcknowledgements: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM peo_policies
           WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'published') AS "publishedCount",
         (SELECT count(*)::int FROM peo_policy_acknowledgements a
            JOIN peo_policies p ON p.id = a.policy_id AND p.workspace_id = $1 AND p.deleted_at IS NULL
          ) AS "acknowledgementCount",
         (SELECT count(*)::int FROM peo_policies p
           WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND p.status = 'published' AND p.requires_ack
             AND ($2::uuid IS NULL OR NOT EXISTS (
               SELECT 1 FROM peo_policy_acknowledgements a
                WHERE a.policy_id = p.id AND a.employee_id = $2
             ))) AS "pendingAcknowledgements"`,
      [workspaceId, employeeId],
    );
    return rows[0] ?? { publishedCount: 0, acknowledgementCount: 0, pendingAcknowledgements: 0 };
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string; category?: string; q?: string; viewerEmployeeId?: string | null },
    limit: number,
    offset: number,
  ): Promise<{ items: PolicyRow[]; total: number }> {
    const params: unknown[] = [workspaceId, filter.viewerEmployeeId ?? null];
    let where = `WHERE p.workspace_id = $1 AND p.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND p.status = $${params.length}`;
    }
    if (filter.category) {
      params.push(filter.category);
      where += ` AND p.category = $${params.length}`;
    }
    where += textSearch(filter.q, ['p.title', 'p.summary', 'p.body'], params);
    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_policies p ${where} AND ($2::uuid IS NULL OR $2::uuid IS NOT NULL)`,
      params,
    );
    const items = await sql.query<PolicyRow>(
      `SELECT p.id, p.workspace_id AS "workspaceId", p.title, p.category, p.summary, p.body, p.status,
              to_char(p.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
              p.owner_id AS "ownerId", trim(o.first_name || ' ' || o.last_name) AS "ownerName",
              p.requires_ack AS "requiresAck",
              (SELECT count(*)::int FROM peo_policy_acknowledgements a WHERE a.policy_id = p.id) AS "acknowledgementCount",
              EXISTS (
                SELECT 1 FROM peo_policy_acknowledgements a
                 WHERE a.policy_id = p.id AND a.employee_id = $2
              ) AS "acknowledgedByMe",
              p.created_at AS "createdAt", p.updated_at AS "updatedAt"
         FROM peo_policies p
         LEFT JOIN peo_employees o ON o.id = p.owner_id AND o.deleted_at IS NULL
         ${where}
         ORDER BY p.effective_date DESC NULLS LAST, p.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async find(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    viewerEmployeeId?: string | null,
  ): Promise<PolicyRow | null> {
    const rows = await sql.query<PolicyRow>(
      `SELECT p.id, p.workspace_id AS "workspaceId", p.title, p.category, p.summary, p.body, p.status,
              to_char(p.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
              p.owner_id AS "ownerId", trim(o.first_name || ' ' || o.last_name) AS "ownerName",
              p.requires_ack AS "requiresAck",
              (SELECT count(*)::int FROM peo_policy_acknowledgements a WHERE a.policy_id = p.id) AS "acknowledgementCount",
              EXISTS (
                SELECT 1 FROM peo_policy_acknowledgements a
                 WHERE a.policy_id = p.id AND a.employee_id = $3
              ) AS "acknowledgedByMe",
              p.created_at AS "createdAt", p.updated_at AS "updatedAt"
         FROM peo_policies p
         LEFT JOIN peo_employees o ON o.id = p.owner_id AND o.deleted_at IS NULL
        WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`,
      [workspaceId, id, viewerEmployeeId ?? null],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, id: string, workspaceId: string, userId: string, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO peo_policies (
         id, workspace_id, title, category, summary, body, effective_date, owner_id, requires_ack, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        workspaceId,
        row.title,
        row.category ?? 'handbook',
        row.summary ?? null,
        row.body ?? null,
        row.effectiveDate ?? null,
        row.ownerId ?? null,
        row.requiresAck ?? true,
        userId,
      ],
    );
  }

  async patch(sql: SqlExecutor, workspaceId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      title: 'title',
      category: 'category',
      summary: 'summary',
      body: 'body',
      status: 'status',
      effectiveDate: 'effective_date',
      ownerId: 'owner_id',
      requiresAck: 'requires_ack',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        params.push(fields[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_policies SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async acknowledge(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    policyId: string,
    employeeId: string,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_policy_acknowledgements (id, workspace_id, policy_id, employee_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (policy_id, employee_id) DO UPDATE SET acknowledged_at = now()`,
      [id, workspaceId, policyId, employeeId],
    );
  }

  async exportRows(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string },
  ): Promise<PolicyRow[]> {
    return (await this.list(sql, workspaceId, filter, 10_000, 0)).items;
  }
}

export type LearningCourseRow = {
  id: string;
  workspaceId: string;
  title: string;
  category: string;
  description: string | null;
  status: string;
  durationHours: number | null;
  ownerId: string | null;
  ownerName: string | null;
  enrollmentCount: number;
  myEnrollmentStatus: string | null;
  createdAt: string;
  updatedAt: string;
};

export class LearningRepository {
  async overview(sql: SqlExecutor, workspaceId: string, status?: string): Promise<StatusCount[]> {
    const params: unknown[] = [workspaceId];
    const filter = status ? (params.push(status), ` AND status = $${params.length}`) : '';
    return sql.query<StatusCount>(
      `SELECT status, count(*)::int AS count FROM peo_learning_courses
        WHERE workspace_id = $1 AND deleted_at IS NULL ${filter} GROUP BY status`,
      params,
    );
  }

  async analytics(
    sql: SqlExecutor,
    workspaceId: string,
    employeeId: string | null,
  ): Promise<{ openCourses: number; enrollmentCount: number; myEnrollments: number; myCompleted: number }> {
    const rows = await sql.query<{
      openCourses: number;
      enrollmentCount: number;
      myEnrollments: number;
      myCompleted: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM peo_learning_courses
           WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open') AS "openCourses",
         (SELECT count(*)::int FROM peo_learning_enrollments e
            JOIN peo_learning_courses c ON c.id = e.course_id AND c.workspace_id = $1 AND c.deleted_at IS NULL
          ) AS "enrollmentCount",
         (SELECT count(*)::int FROM peo_learning_enrollments e
           WHERE e.workspace_id = $1 AND e.employee_id = $2) AS "myEnrollments",
         (SELECT count(*)::int FROM peo_learning_enrollments e
           WHERE e.workspace_id = $1 AND e.employee_id = $2 AND e.status = 'completed') AS "myCompleted"`,
      [workspaceId, employeeId],
    );
    return rows[0] ?? { openCourses: 0, enrollmentCount: 0, myEnrollments: 0, myCompleted: 0 };
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string; category?: string; q?: string; viewerEmployeeId?: string | null },
    limit: number,
    offset: number,
  ): Promise<{ items: LearningCourseRow[]; total: number }> {
    const params: unknown[] = [workspaceId, filter.viewerEmployeeId ?? null];
    let where = `WHERE c.workspace_id = $1 AND c.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND c.status = $${params.length}`;
    }
    if (filter.category) {
      params.push(filter.category);
      where += ` AND c.category = $${params.length}`;
    }
    where += textSearch(filter.q, ['c.title', 'c.description'], params);
    const totalRows = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_learning_courses c ${where} AND ($2::uuid IS NULL OR $2::uuid IS NOT NULL)`,
      params,
    );
    const items = await sql.query<LearningCourseRow>(
      `SELECT c.id, c.workspace_id AS "workspaceId", c.title, c.category, c.description, c.status,
              c.duration_hours AS "durationHours",
              c.owner_id AS "ownerId", trim(o.first_name || ' ' || o.last_name) AS "ownerName",
              (SELECT count(*)::int FROM peo_learning_enrollments e WHERE e.course_id = c.id) AS "enrollmentCount",
              (SELECT e.status FROM peo_learning_enrollments e
                WHERE e.course_id = c.id AND e.employee_id = $2 LIMIT 1) AS "myEnrollmentStatus",
              c.created_at AS "createdAt", c.updated_at AS "updatedAt"
         FROM peo_learning_courses c
         LEFT JOIN peo_employees o ON o.id = c.owner_id AND o.deleted_at IS NULL
         ${where}
         ORDER BY c.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { items, total: totalRows[0]?.total ?? 0 };
  }

  async find(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    viewerEmployeeId?: string | null,
  ): Promise<LearningCourseRow | null> {
    const rows = await sql.query<LearningCourseRow>(
      `SELECT c.id, c.workspace_id AS "workspaceId", c.title, c.category, c.description, c.status,
              c.duration_hours AS "durationHours",
              c.owner_id AS "ownerId", trim(o.first_name || ' ' || o.last_name) AS "ownerName",
              (SELECT count(*)::int FROM peo_learning_enrollments e WHERE e.course_id = c.id) AS "enrollmentCount",
              (SELECT e.status FROM peo_learning_enrollments e
                WHERE e.course_id = c.id AND e.employee_id = $3 LIMIT 1) AS "myEnrollmentStatus",
              c.created_at AS "createdAt", c.updated_at AS "updatedAt"
         FROM peo_learning_courses c
         LEFT JOIN peo_employees o ON o.id = c.owner_id AND o.deleted_at IS NULL
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id, viewerEmployeeId ?? null],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, id: string, workspaceId: string, userId: string, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO peo_learning_courses (
         id, workspace_id, title, category, description, duration_hours, owner_id, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        workspaceId,
        row.title,
        row.category ?? 'skills',
        row.description ?? null,
        row.durationHours ?? null,
        row.ownerId ?? null,
        userId,
      ],
    );
  }

  async patch(sql: SqlExecutor, workspaceId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      title: 'title',
      category: 'category',
      description: 'description',
      status: 'status',
      durationHours: 'duration_hours',
      ownerId: 'owner_id',
    };
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (fields[key] !== undefined) {
        params.push(fields[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE peo_learning_courses SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async enroll(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    courseId: string,
    employeeId: string,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO peo_learning_enrollments (id, workspace_id, course_id, employee_id, status)
       VALUES ($1,$2,$3,$4,'enrolled')
       ON CONFLICT (course_id, employee_id) DO NOTHING`,
      [id, workspaceId, courseId, employeeId],
    );
  }

  async complete(sql: SqlExecutor, workspaceId: string, courseId: string, employeeId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE peo_learning_enrollments
          SET status = 'completed', completed_at = coalesce(completed_at, now())
        WHERE workspace_id = $1 AND course_id = $2 AND employee_id = $3
        RETURNING id`,
      [workspaceId, courseId, employeeId],
    );
    return rows.length > 0;
  }

  async exportRows(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { status?: string },
  ): Promise<LearningCourseRow[]> {
    return (await this.list(sql, workspaceId, filter, 10_000, 0)).items;
  }
}
