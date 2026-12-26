import type { SqlExecutor } from '../platform/sql/sql-session.js';

const OWNER_NAME = (alias: string) =>
  `nullif(trim(coalesce(${alias}.first_name,'') || ' ' || coalesce(${alias}.last_name,'')), '')`;

export type SequenceStepRow = {
  id: string;
  sortOrder: number;
  kind: string;
  title: string;
  instructions: string | null;
  delayDays: number;
};

export type SequenceRow = {
  id: string;
  name: string;
  description: string | null;
  target: string;
  status: string;
  stepCount: number;
  activeEnrollments: number;
  completedEnrollments: number;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
};

export type EnrollmentRow = {
  id: string;
  sequenceId: string;
  sequenceName: string;
  leadId: string | null;
  contactId: string | null;
  dealId: string | null;
  targetName: string;
  targetSubtitle: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  currentStep: number;
  stepCount: number;
  stepKind: string | null;
  stepTitle: string | null;
  stepInstructions: string | null;
  nextDueAt: string | null;
  status: string;
  completedAt: string | null;
  createdAt: string;
};

const ENROLLMENT_SELECT = `
  SELECT e.id, e.sequence_id AS "sequenceId", s.name AS "sequenceName",
         e.lead_id AS "leadId", e.contact_id AS "contactId", e.deal_id AS "dealId",
         coalesce(
           trim(l.first_name || ' ' || l.last_name),
           trim(c.first_name || ' ' || c.last_name),
           d.name
         ) AS "targetName",
         coalesce(l.company_name, cc.name, dc.name) AS "targetSubtitle",
         e.owner_user_id AS "ownerUserId", ${OWNER_NAME('u')} AS "ownerName",
         e.current_step AS "currentStep",
         (SELECT count(*)::int FROM crm_sequence_steps x WHERE x.sequence_id = e.sequence_id) AS "stepCount",
         st.kind AS "stepKind", st.title AS "stepTitle", st.instructions AS "stepInstructions",
         e.next_due_at AS "nextDueAt", e.status, e.completed_at AS "completedAt", e.created_at AS "createdAt"
    FROM crm_sequence_enrollments e
    JOIN crm_sequences s ON s.id = e.sequence_id
    LEFT JOIN crm_sequence_steps st ON st.sequence_id = e.sequence_id AND st.sort_order = e.current_step
    LEFT JOIN crm_leads l ON l.id = e.lead_id
    LEFT JOIN crm_contacts c ON c.id = e.contact_id
    LEFT JOIN crm_companies cc ON cc.id = c.company_id
    LEFT JOIN crm_deals d ON d.id = e.deal_id
    LEFT JOIN crm_companies dc ON dc.id = d.company_id
    LEFT JOIN core_users u ON u.id = e.owner_user_id`;

export class CrmSequenceRepository {
  async list(sql: SqlExecutor, workspaceId: string): Promise<SequenceRow[]> {
    return sql.query<SequenceRow>(
      `SELECT s.id, s.name, s.description, s.target, s.status,
              (SELECT count(*)::int FROM crm_sequence_steps st WHERE st.sequence_id = s.id) AS "stepCount",
              (SELECT count(*)::int FROM crm_sequence_enrollments e WHERE e.sequence_id = s.id AND e.status = 'active') AS "activeEnrollments",
              (SELECT count(*)::int FROM crm_sequence_enrollments e WHERE e.sequence_id = s.id AND e.status = 'completed') AS "completedEnrollments",
              ${OWNER_NAME('u')} AS "createdByName",
              s.created_at AS "createdAt", s.updated_at AS "updatedAt"
         FROM crm_sequences s
         LEFT JOIN core_users u ON u.id = s.created_by
        WHERE s.workspace_id = $1 AND s.deleted_at IS NULL
        ORDER BY s.updated_at DESC`,
      [workspaceId],
    );
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<SequenceRow | null> {
    const rows = await this.list(sql, workspaceId);
    return rows.find((row) => row.id === id) ?? null;
  }

  async steps(sql: SqlExecutor, sequenceId: string): Promise<SequenceStepRow[]> {
    return sql.query<SequenceStepRow>(
      `SELECT id, sort_order AS "sortOrder", kind, title, instructions, delay_days AS "delayDays"
         FROM crm_sequence_steps WHERE sequence_id = $1 ORDER BY sort_order ASC`,
      [sequenceId],
    );
  }

  async insert(
    sql: SqlExecutor,
    row: { id: string; workspaceId: string; name: string; description: string | null; target: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO crm_sequences (id, workspace_id, name, description, target, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.id, row.workspaceId, row.name, row.description, row.target, row.createdBy],
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { name?: string; description?: string | null; status?: string },
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of [
      ['name', 'name'],
      ['description', 'description'],
      ['status', 'status'],
    ] as const) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        fields.push(`${col} = $${params.length}`);
      }
    }
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_sequences SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async replaceSteps(
    sql: SqlExecutor,
    sequenceId: string,
    steps: { id: string; kind: string; title: string; instructions: string | null; delayDays: number }[],
  ): Promise<void> {
    await sql.query(`DELETE FROM crm_sequence_steps WHERE sequence_id = $1`, [sequenceId]);
    for (const [index, step] of steps.entries()) {
      await sql.query(
        `INSERT INTO crm_sequence_steps (id, sequence_id, sort_order, kind, title, instructions, delay_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [step.id, sequenceId, index, step.kind, step.title, step.instructions, step.delayDays],
      );
    }
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE crm_sequences SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
    await sql.query(
      `UPDATE crm_sequence_enrollments SET status = 'exited', updated_at = now()
        WHERE workspace_id = $1 AND sequence_id = $2 AND status = 'active'`,
      [workspaceId, id],
    );
  }

  async activeEnrollmentExists(
    sql: SqlExecutor,
    sequenceId: string,
    target: { leadId?: string; contactId?: string; dealId?: string },
  ): Promise<boolean> {
    const rows = await sql.query<{ found: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM crm_sequence_enrollments
          WHERE sequence_id = $1 AND status = 'active'
            AND (lead_id = $2 OR contact_id = $3 OR deal_id = $4)
       ) AS found`,
      [sequenceId, target.leadId ?? null, target.contactId ?? null, target.dealId ?? null],
    );
    return rows[0]?.found === true;
  }

  async insertEnrollment(
    sql: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      sequenceId: string;
      leadId?: string;
      contactId?: string;
      dealId?: string;
      ownerUserId: string;
      nextDueAt: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO crm_sequence_enrollments (id, workspace_id, sequence_id, lead_id, contact_id, deal_id, owner_user_id, next_due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        row.id,
        row.workspaceId,
        row.sequenceId,
        row.leadId ?? null,
        row.contactId ?? null,
        row.dealId ?? null,
        row.ownerUserId,
        row.nextDueAt,
      ],
    );
  }

  async findEnrollment(sql: SqlExecutor, workspaceId: string, id: string): Promise<EnrollmentRow | null> {
    const rows = await sql.query<EnrollmentRow>(`${ENROLLMENT_SELECT} WHERE e.workspace_id = $1 AND e.id = $2`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  async listEnrollments(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { sequenceId?: string; status?: string; ownerUserId?: string | null; dueBefore?: string },
    limit: number,
  ): Promise<EnrollmentRow[]> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE e.workspace_id = $1 AND s.deleted_at IS NULL`;
    if (filter.sequenceId) {
      params.push(filter.sequenceId);
      where += ` AND e.sequence_id = $${params.length}`;
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND e.status = $${params.length}`;
    }
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND e.owner_user_id = $${params.length}`;
    }
    if (filter.dueBefore) {
      params.push(filter.dueBefore);
      where += ` AND e.status = 'active' AND s.status = 'active' AND e.next_due_at <= $${params.length}`;
    }
    return sql.query<EnrollmentRow>(
      `${ENROLLMENT_SELECT} ${where} ORDER BY e.next_due_at ASC NULLS LAST, e.created_at DESC LIMIT ${limit}`,
      params,
    );
  }

  async advanceEnrollment(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { currentStep: number; nextDueAt: string | null; status: string },
  ): Promise<void> {
    await sql.query(
      `UPDATE crm_sequence_enrollments
          SET current_step = $3, next_due_at = $4, status = $5,
              completed_at = CASE WHEN $5 = 'active' THEN NULL ELSE now() END,
              updated_at = now()
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, patch.currentStep, patch.nextDueAt, patch.status],
    );
  }
}

export type GoalRow = {
  id: string;
  name: string;
  ownerUserId: string | null;
  ownerName: string | null;
  metric: string;
  periodStart: string;
  periodEnd: string;
  target: string;
  actual: string;
  createdAt: string;
};

/** Actual for a goal is computed live from deals / activities / leads within the goal period. */
const GOAL_SELECT = `
  SELECT g.id, g.name, g.owner_user_id AS "ownerUserId", ${OWNER_NAME('u')} AS "ownerName", g.metric,
         to_char(g.period_start, 'YYYY-MM-DD') AS "periodStart", to_char(g.period_end, 'YYYY-MM-DD') AS "periodEnd",
         g.target::text AS target,
         (CASE g.metric
            WHEN 'revenue' THEN (
              SELECT coalesce(sum(d.amount), 0) FROM crm_deals d
               WHERE d.workspace_id = g.workspace_id AND d.deleted_at IS NULL AND d.status = 'won'
                 AND d.closed_at::date BETWEEN g.period_start AND g.period_end
                 AND (g.owner_user_id IS NULL OR d.owner_user_id = g.owner_user_id))
            WHEN 'deals_won' THEN (
              SELECT count(*) FROM crm_deals d
               WHERE d.workspace_id = g.workspace_id AND d.deleted_at IS NULL AND d.status = 'won'
                 AND d.closed_at::date BETWEEN g.period_start AND g.period_end
                 AND (g.owner_user_id IS NULL OR d.owner_user_id = g.owner_user_id))
            WHEN 'activities' THEN (
              SELECT count(*) FROM crm_activities a
               WHERE a.workspace_id = g.workspace_id AND a.deleted_at IS NULL AND a.status = 'done'
                 AND coalesce(a.completed_at, a.updated_at)::date BETWEEN g.period_start AND g.period_end
                 AND (g.owner_user_id IS NULL OR a.owner_user_id = g.owner_user_id))
            ELSE (
              SELECT count(*) FROM crm_leads l
               WHERE l.workspace_id = g.workspace_id AND l.deleted_at IS NULL AND l.converted_at IS NOT NULL
                 AND l.converted_at::date BETWEEN g.period_start AND g.period_end
                 AND (g.owner_user_id IS NULL OR l.owner_user_id = g.owner_user_id))
          END)::text AS actual,
         g.created_at AS "createdAt"
    FROM crm_sales_goals g
    LEFT JOIN core_users u ON u.id = g.owner_user_id`;

export class CrmGoalRepository {
  async list(sql: SqlExecutor, workspaceId: string, currentOnly: boolean): Promise<GoalRow[]> {
    const where = currentOnly ? `AND g.period_end >= current_date AND g.period_start <= current_date` : '';
    return sql.query<GoalRow>(
      `${GOAL_SELECT} WHERE g.workspace_id = $1 AND g.deleted_at IS NULL ${where}
        ORDER BY g.period_end DESC, g.owner_user_id NULLS FIRST, g.name ASC`,
      [workspaceId],
    );
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<GoalRow | null> {
    const rows = await sql.query<GoalRow>(`${GOAL_SELECT} WHERE g.workspace_id = $1 AND g.id = $2 AND g.deleted_at IS NULL`, [
      workspaceId,
      id,
    ]);
    return rows[0] ?? null;
  }

  /**
   * Revenue quota prorated to the range. `ownerUserId`: a user, `null` for team-level goals,
   * or `'individuals'` for the sum of every rep's goal.
   */
  async revenueTargetFor(
    sql: SqlExecutor,
    workspaceId: string,
    range: { start: string; end: string },
    ownerUserId: string | null | 'individuals',
  ): Promise<number> {
    if (ownerUserId === 'individuals') {
      const rows = await sql.query<{ target: string | null }>(
        `SELECT sum(
                  g.target * GREATEST(0, (LEAST(g.period_end, $3::date) - GREATEST(g.period_start, $2::date) + 1))::numeric
                  / GREATEST(1, (g.period_end - g.period_start + 1))
                )::text AS target
           FROM crm_sales_goals g
          WHERE g.workspace_id = $1 AND g.deleted_at IS NULL AND g.metric = 'revenue'
            AND g.period_start <= $3::date AND g.period_end >= $2::date AND g.owner_user_id IS NOT NULL`,
        [workspaceId, range.start, range.end],
      );
      return Number(rows[0]?.target ?? 0);
    }
    const rows = await sql.query<{ target: string | null }>(
      `SELECT sum(
                g.target * GREATEST(0, (LEAST(g.period_end, $3::date) - GREATEST(g.period_start, $2::date) + 1))::numeric
                / GREATEST(1, (g.period_end - g.period_start + 1))
              )::text AS target
         FROM crm_sales_goals g
        WHERE g.workspace_id = $1 AND g.deleted_at IS NULL AND g.metric = 'revenue'
          AND g.period_start <= $3::date AND g.period_end >= $2::date
          AND ${ownerUserId ? 'g.owner_user_id = $4' : 'g.owner_user_id IS NULL'}`,
      ownerUserId ? [workspaceId, range.start, range.end, ownerUserId] : [workspaceId, range.start, range.end],
    );
    return Number(rows[0]?.target ?? 0);
  }

  async insert(
    sql: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      name: string;
      ownerUserId: string | null;
      metric: string;
      periodStart: string;
      periodEnd: string;
      target: number;
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO crm_sales_goals (id, workspace_id, name, owner_user_id, metric, period_start, period_end, target, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.ownerUserId,
        row.metric,
        row.periodStart,
        row.periodEnd,
        row.target,
        row.createdBy,
      ],
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { name?: string; target?: number; periodStart?: string; periodEnd?: string },
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of [
      ['name', 'name'],
      ['target', 'target'],
      ['periodStart', 'period_start'],
      ['periodEnd', 'period_end'],
    ] as const) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        fields.push(`${col} = $${params.length}`);
      }
    }
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_sales_goals SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(`UPDATE crm_sales_goals SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
      workspaceId,
      id,
    ]);
  }
}

export type DealSignalRow = {
  id: string;
  name: string;
  amount: string;
  currency: string;
  probability: number;
  stageName: string;
  stageOrder: number;
  forecastCategory: string;
  nextStep: string | null;
  expectedCloseDate: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  companyName: string | null;
  contactId: string | null;
  createdAt: string;
  stageEnteredAt: string;
  lastActivityAt: string | null;
  openActivities: number;
  overdueActivities: number;
  completedActivities30d: number;
  closeDatePushes: number;
  stakeholders: number;
  champions: number;
  deciders: number;
  blockers: number;
  quoteStatus: string | null;
};

export type LeadSignalRow = {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  companyName: string | null;
  jobTitle: string | null;
  source: string | null;
  industry: string | null;
  status: string;
  score: number;
  ownerUserId: string | null;
  ownerName: string | null;
  createdAt: string;
  lastContactedAt: string | null;
  lastActivityAt: string | null;
  activityCount: number;
  openActivities: number;
};

export type DueActivityRow = {
  id: string;
  kind: string;
  title: string;
  description: string | null;
  priority: string;
  dueAt: string;
  leadId: string | null;
  dealId: string | null;
  contactId: string | null;
  relatedName: string | null;
  ownerName: string | null;
};

export class CrmSalesInsightRepository {
  async openDealSignals(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ownerUserId?: string | null; dealId?: string; includeClosed?: boolean },
    limit: number,
  ): Promise<DealSignalRow[]> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL`;
    if (!filter.includeClosed) where += ` AND d.status = 'open'`;
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND d.owner_user_id = $${params.length}`;
    }
    if (filter.dealId) {
      params.push(filter.dealId);
      where += ` AND d.id = $${params.length}`;
    }
    return sql.query<DealSignalRow>(
      `SELECT d.id, d.name, d.amount::text AS amount, d.currency, d.probability,
              ps.name AS "stageName", ps.sort_order AS "stageOrder",
              d.forecast_category AS "forecastCategory", d.next_step AS "nextStep",
              to_char(d.expected_close_date, 'YYYY-MM-DD') AS "expectedCloseDate",
              d.owner_user_id AS "ownerUserId", ${OWNER_NAME('u')} AS "ownerName",
              co.name AS "companyName", d.contact_id AS "contactId",
              d.created_at AS "createdAt", d.stage_entered_at AS "stageEnteredAt",
              act.last_at AS "lastActivityAt",
              coalesce(act.open_count, 0)::int AS "openActivities",
              coalesce(act.overdue_count, 0)::int AS "overdueActivities",
              coalesce(act.done_30d, 0)::int AS "completedActivities30d",
              d.close_date_pushes AS "closeDatePushes",
              coalesce(sh.total, 0)::int AS "stakeholders",
              coalesce(sh.champions, 0)::int AS "champions",
              coalesce(sh.deciders, 0)::int AS "deciders",
              coalesce(sh.blockers, 0)::int AS "blockers",
              (SELECT q.status FROM crm_quotes q
                WHERE q.deal_id = d.id AND q.deleted_at IS NULL
                ORDER BY q.updated_at DESC LIMIT 1) AS "quoteStatus"
         FROM crm_deals d
         JOIN crm_pipeline_stages ps ON ps.id = d.stage_id
         LEFT JOIN core_users u ON u.id = d.owner_user_id
         LEFT JOIN crm_companies co ON co.id = d.company_id
         LEFT JOIN LATERAL (
           SELECT max(coalesce(a.completed_at, a.updated_at)) FILTER (WHERE a.status = 'done' OR a.kind = 'note') AS last_at,
                  count(*) FILTER (WHERE a.status = 'open') AS open_count,
                  count(*) FILTER (WHERE a.status = 'open' AND a.due_at < now()) AS overdue_count,
                  count(*) FILTER (WHERE a.status = 'done' AND coalesce(a.completed_at, a.updated_at) >= now() - interval '30 days') AS done_30d
             FROM crm_activities a
            WHERE a.deleted_at IS NULL
              AND (a.deal_id = d.id OR (d.contact_id IS NOT NULL AND a.contact_id = d.contact_id))
         ) act ON true
         LEFT JOIN LATERAL (
           SELECT count(*) AS total,
                  count(*) FILTER (WHERE s.role = 'champion' AND s.sentiment <> 'negative') AS champions,
                  count(*) FILTER (WHERE s.role IN ('decision_maker','economic_buyer')) AS deciders,
                  count(*) FILTER (WHERE s.role = 'blocker' OR s.sentiment = 'negative') AS blockers
             FROM crm_deal_stakeholders s
            WHERE s.deal_id = d.id
         ) sh ON true
         ${where}
        ORDER BY d.amount DESC
        LIMIT ${limit}`,
      params,
    );
  }

  async leadSignals(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { ownerUserId?: string | null; leadId?: string; activeOnly?: boolean },
    limit: number,
  ): Promise<LeadSignalRow[]> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE l.workspace_id = $1 AND l.deleted_at IS NULL`;
    if (filter.activeOnly) where += ` AND l.status NOT IN ('converted','unqualified')`;
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND l.owner_user_id = $${params.length}`;
    }
    if (filter.leadId) {
      params.push(filter.leadId);
      where += ` AND l.id = $${params.length}`;
    }
    return sql.query<LeadSignalRow>(
      `SELECT l.id, l.first_name AS "firstName", l.last_name AS "lastName", l.email, l.phone,
              l.company_name AS "companyName", l.job_title AS "jobTitle", l.source, l.industry,
              l.status, l.score, l.owner_user_id AS "ownerUserId", ${OWNER_NAME('u')} AS "ownerName",
              l.created_at AS "createdAt", l.last_contacted_at AS "lastContactedAt",
              act.last_at AS "lastActivityAt",
              coalesce(act.total, 0)::int AS "activityCount",
              coalesce(act.open_count, 0)::int AS "openActivities"
         FROM crm_leads l
         LEFT JOIN core_users u ON u.id = l.owner_user_id
         LEFT JOIN LATERAL (
           SELECT max(coalesce(a.completed_at, a.updated_at)) FILTER (WHERE a.status = 'done' OR a.kind = 'note') AS last_at,
                  count(*) AS total,
                  count(*) FILTER (WHERE a.status = 'open') AS open_count
             FROM crm_activities a
            WHERE a.lead_id = l.id AND a.deleted_at IS NULL
         ) act ON true
         ${where}
        ORDER BY l.score DESC, l.created_at DESC
        LIMIT ${limit}`,
      params,
    );
  }

  async updateLeadScores(sql: SqlExecutor, workspaceId: string, scores: { id: string; score: number }[]): Promise<void> {
    if (scores.length === 0) return;
    await sql.query(
      `UPDATE crm_leads l SET score = v.score, updated_at = now()
         FROM (SELECT unnest($2::uuid[]) AS id, unnest($3::int[]) AS score) v
        WHERE l.workspace_id = $1 AND l.id = v.id AND l.score IS DISTINCT FROM v.score`,
      [workspaceId, scores.map((s) => s.id), scores.map((s) => s.score)],
    );
  }

  async dueActivities(
    sql: SqlExecutor,
    workspaceId: string,
    ownerUserId: string | null,
    dueBefore: string,
    limit: number,
  ): Promise<DueActivityRow[]> {
    const params: unknown[] = [workspaceId, dueBefore];
    let where = `WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND a.status = 'open'
                   AND a.due_at IS NOT NULL AND a.due_at <= $2`;
    if (ownerUserId) {
      params.push(ownerUserId);
      where += ` AND a.owner_user_id = $${params.length}`;
    }
    return sql.query<DueActivityRow>(
      `SELECT a.id, a.kind, a.title, a.description, a.priority, a.due_at AS "dueAt",
              a.lead_id AS "leadId", a.deal_id AS "dealId", a.contact_id AS "contactId",
              coalesce(d.name, trim(l.first_name || ' ' || l.last_name), trim(c.first_name || ' ' || c.last_name)) AS "relatedName",
              ${OWNER_NAME('u')} AS "ownerName"
         FROM crm_activities a
         LEFT JOIN crm_deals d ON d.id = a.deal_id
         LEFT JOIN crm_leads l ON l.id = a.lead_id
         LEFT JOIN crm_contacts c ON c.id = a.contact_id
         LEFT JOIN core_users u ON u.id = a.owner_user_id
         ${where}
        ORDER BY a.due_at ASC
        LIMIT ${limit}`,
      params,
    );
  }

  async touchLeadContacted(sql: SqlExecutor, workspaceId: string, leadId: string): Promise<void> {
    await sql.query(
      `UPDATE crm_leads SET last_contacted_at = now(),
              status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END,
              updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, leadId],
    );
  }

  async wonLost(
    sql: SqlExecutor,
    workspaceId: string,
    ownerUserId: string | null,
    range: { start: string; end: string },
  ): Promise<{ wonCount: number; wonValue: number; lostCount: number; avgCycleDays: number }> {
    const params: unknown[] = [workspaceId, range.start, range.end];
    let owner = '';
    if (ownerUserId) {
      params.push(ownerUserId);
      owner = ` AND owner_user_id = $${params.length}`;
    }
    const rows = await sql.query<{ wonCount: string; wonValue: string; lostCount: string; avgCycleDays: string | null }>(
      `SELECT count(*) FILTER (WHERE status = 'won')::text AS "wonCount",
              coalesce(sum(amount) FILTER (WHERE status = 'won'), 0)::text AS "wonValue",
              count(*) FILTER (WHERE status = 'lost')::text AS "lostCount",
              avg(extract(epoch FROM (closed_at - created_at)) / 86400) FILTER (WHERE status = 'won')::text AS "avgCycleDays"
         FROM crm_deals
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('won','lost')
          AND closed_at::date BETWEEN $2::date AND $3::date ${owner}`,
      params,
    );
    const row = rows[0];
    return {
      wonCount: Number(row?.wonCount ?? 0),
      wonValue: Number(row?.wonValue ?? 0),
      lostCount: Number(row?.lostCount ?? 0),
      avgCycleDays: Math.round(Number(row?.avgCycleDays ?? 0)),
    };
  }

  async forecastBuckets(
    sql: SqlExecutor,
    workspaceId: string,
    ownerUserId: string | null,
    range: { start: string; end: string },
  ) {
    const params: unknown[] = [workspaceId, range.start, range.end];
    let owner = '';
    if (ownerUserId) {
      params.push(ownerUserId);
      owner = ` AND d.owner_user_id = $${params.length}`;
    }
    const rows = await sql.query<{
      won: string;
      commit: string;
      bestCase: string;
      pipeline: string;
      omitted: string;
      weighted: string;
      openCount: string;
    }>(
      `SELECT
         coalesce(sum(d.amount) FILTER (WHERE d.status = 'won' AND d.closed_at::date BETWEEN $2::date AND $3::date), 0)::text AS won,
         coalesce(sum(d.amount) FILTER (WHERE d.status = 'open' AND d.forecast_category = 'commit' AND d.expected_close_date BETWEEN $2::date AND $3::date), 0)::text AS commit,
         coalesce(sum(d.amount) FILTER (WHERE d.status = 'open' AND d.forecast_category = 'best_case' AND d.expected_close_date BETWEEN $2::date AND $3::date), 0)::text AS "bestCase",
         coalesce(sum(d.amount) FILTER (WHERE d.status = 'open' AND d.forecast_category = 'pipeline' AND d.expected_close_date BETWEEN $2::date AND $3::date), 0)::text AS pipeline,
         coalesce(sum(d.amount) FILTER (WHERE d.status = 'open' AND d.forecast_category = 'omitted' AND d.expected_close_date BETWEEN $2::date AND $3::date), 0)::text AS omitted,
         coalesce(sum(d.amount * d.probability / 100.0) FILTER (WHERE d.status = 'open' AND d.forecast_category <> 'omitted' AND d.expected_close_date BETWEEN $2::date AND $3::date), 0)::text AS weighted,
         count(*) FILTER (WHERE d.status = 'open' AND d.expected_close_date BETWEEN $2::date AND $3::date)::text AS "openCount"
         FROM crm_deals d
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL ${owner}`,
      params,
    );
    const row = rows[0];
    return {
      won: Number(row?.won ?? 0),
      commit: Number(row?.commit ?? 0),
      bestCase: Number(row?.bestCase ?? 0),
      pipeline: Number(row?.pipeline ?? 0),
      omitted: Number(row?.omitted ?? 0),
      weighted: Number(row?.weighted ?? 0),
      openCount: Number(row?.openCount ?? 0),
    };
  }

  async forecastOwners(sql: SqlExecutor, workspaceId: string, range: { start: string; end: string }) {
    return sql.query<{ ownerUserId: string | null; ownerName: string | null }>(
      `SELECT DISTINCT d.owner_user_id AS "ownerUserId", ${OWNER_NAME('u')} AS "ownerName"
         FROM crm_deals d
         LEFT JOIN core_users u ON u.id = d.owner_user_id
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL
          AND (
            (d.status = 'open' AND d.expected_close_date BETWEEN $2::date AND $3::date)
            OR (d.status = 'won' AND d.closed_at::date BETWEEN $2::date AND $3::date)
          )
       UNION
       SELECT g.owner_user_id, ${OWNER_NAME('gu')}
         FROM crm_sales_goals g
         JOIN core_users gu ON gu.id = g.owner_user_id
        WHERE g.workspace_id = $1 AND g.deleted_at IS NULL AND g.metric = 'revenue'
          AND g.period_start <= $3::date AND g.period_end >= $2::date`,
      [workspaceId, range.start, range.end],
    );
  }

  async forecastDeals(
    sql: SqlExecutor,
    workspaceId: string,
    ownerUserId: string | null,
    range: { start: string; end: string },
  ) {
    const params: unknown[] = [workspaceId, range.start, range.end];
    let owner = '';
    if (ownerUserId) {
      params.push(ownerUserId);
      owner = ` AND d.owner_user_id = $${params.length}`;
    }
    return sql.query<{
      id: string;
      name: string;
      amount: string;
      currency: string;
      probability: number;
      stageName: string;
      status: string;
      forecastCategory: string;
      expectedCloseDate: string | null;
      originalCloseDate: string | null;
      closeDatePushes: number;
      ownerName: string | null;
      companyName: string | null;
    }>(
      `SELECT d.id, d.name, d.amount::text AS amount, d.currency, d.probability, ps.name AS "stageName", d.status,
              d.forecast_category AS "forecastCategory",
              to_char(d.original_close_date, 'YYYY-MM-DD') AS "originalCloseDate",
              d.close_date_pushes AS "closeDatePushes",
              to_char(d.expected_close_date, 'YYYY-MM-DD') AS "expectedCloseDate",
              ${OWNER_NAME('u')} AS "ownerName", co.name AS "companyName"
         FROM crm_deals d
         JOIN crm_pipeline_stages ps ON ps.id = d.stage_id
         LEFT JOIN core_users u ON u.id = d.owner_user_id
         LEFT JOIN crm_companies co ON co.id = d.company_id
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL ${owner}
          AND (
            (d.status = 'open' AND d.expected_close_date BETWEEN $2::date AND $3::date)
            OR (d.status = 'won' AND d.closed_at::date BETWEEN $2::date AND $3::date)
          )
        ORDER BY d.status = 'won' DESC, d.amount DESC
        LIMIT 200`,
      params,
    );
  }

  async undatedOpenDeals(sql: SqlExecutor, workspaceId: string, ownerUserId: string | null): Promise<number> {
    const rows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_deals
        WHERE workspace_id = $1 AND deleted_at IS NULL AND archived_at IS NULL AND status = 'open'
          AND expected_close_date IS NULL ${ownerUserId ? 'AND owner_user_id = $2' : ''}`,
      ownerUserId ? [workspaceId, ownerUserId] : [workspaceId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async activityMix(sql: SqlExecutor, workspaceId: string, ownerUserId: string | null, days: number) {
    const params: unknown[] = [workspaceId, days];
    let owner = '';
    if (ownerUserId) {
      params.push(ownerUserId);
      owner = ` AND owner_user_id = $${params.length}`;
    }
    return sql.query<{ kind: string; count: number }>(
      `SELECT kind, count(*)::int AS count
         FROM crm_activities
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'done'
          AND coalesce(completed_at, updated_at) >= now() - make_interval(days => $2::int) ${owner}
        GROUP BY kind`,
      params,
    );
  }

  /** Per-rep performance for the period; quota is prorated from overlapping revenue goals. */
  async leaderboard(sql: SqlExecutor, workspaceId: string, range: { start: string; end: string }) {
    return sql.query<LeaderboardRow>(
      `WITH reps AS (
         SELECT DISTINCT m.user_id
           FROM core_members m
          WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
       ),
       won AS (
         SELECT owner_user_id, sum(amount) AS revenue, count(*) AS deals,
                avg(extract(epoch FROM closed_at - created_at) / 86400) AS cycle
           FROM crm_deals
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'won'
            AND closed_at::date BETWEEN $2::date AND $3::date
          GROUP BY owner_user_id
       ),
       lost AS (
         SELECT owner_user_id, count(*) AS deals
           FROM crm_deals
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'lost'
            AND closed_at::date BETWEEN $2::date AND $3::date
          GROUP BY owner_user_id
       ),
       open AS (
         SELECT owner_user_id, sum(amount) AS pipeline, count(*) AS deals
           FROM crm_deals
          WHERE workspace_id = $1 AND deleted_at IS NULL AND archived_at IS NULL AND status = 'open'
          GROUP BY owner_user_id
       ),
       acts AS (
         SELECT owner_user_id, count(*) AS done
           FROM crm_activities
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'done' AND kind <> 'note'
            AND coalesce(completed_at, updated_at)::date BETWEEN $2::date AND $3::date
          GROUP BY owner_user_id
       ),
       conv AS (
         SELECT owner_user_id, count(*) AS leads
           FROM crm_leads
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'converted'
            AND converted_at::date BETWEEN $2::date AND $3::date
          GROUP BY owner_user_id
       ),
       quota AS (
         SELECT owner_user_id,
                sum(target * (least(period_end, $3::date) - greatest(period_start, $2::date) + 1)::numeric
                    / (period_end - period_start + 1)) AS amount
           FROM crm_sales_goals
          WHERE workspace_id = $1 AND deleted_at IS NULL AND metric = 'revenue' AND owner_user_id IS NOT NULL
            AND period_start <= $3::date AND period_end >= $2::date
          GROUP BY owner_user_id
       )
       SELECT r.user_id AS "userId", ${OWNER_NAME('u')} AS "name", u.email,
              coalesce(won.revenue, 0)::text AS "wonRevenue",
              coalesce(won.deals, 0)::int AS "wonDeals",
              coalesce(lost.deals, 0)::int AS "lostDeals",
              round(won.cycle)::int AS "avgCycleDays",
              coalesce(open.pipeline, 0)::text AS "openPipeline",
              coalesce(open.deals, 0)::int AS "openDeals",
              coalesce(acts.done, 0)::int AS "activities",
              coalesce(conv.leads, 0)::int AS "leadsConverted",
              coalesce(quota.amount, 0)::text AS "quota"
         FROM reps r
         JOIN core_users u ON u.id = r.user_id AND u.deleted_at IS NULL
         LEFT JOIN won ON won.owner_user_id = r.user_id
         LEFT JOIN lost ON lost.owner_user_id = r.user_id
         LEFT JOIN open ON open.owner_user_id = r.user_id
         LEFT JOIN acts ON acts.owner_user_id = r.user_id
         LEFT JOIN conv ON conv.owner_user_id = r.user_id
         LEFT JOIN quota ON quota.owner_user_id = r.user_id
        WHERE won.deals IS NOT NULL OR lost.deals IS NOT NULL OR open.deals IS NOT NULL
           OR acts.done IS NOT NULL OR conv.leads IS NOT NULL OR quota.amount IS NOT NULL`,
      [workspaceId, range.start, range.end],
    );
  }
}

export type LeaderboardRow = {
  userId: string;
  name: string | null;
  email: string;
  wonRevenue: string;
  wonDeals: number;
  lostDeals: number;
  avgCycleDays: number | null;
  openPipeline: string;
  openDeals: number;
  activities: number;
  leadsConverted: number;
  quota: string;
};

export type StakeholderRow = {
  id: string;
  dealId: string;
  contactId: string;
  contactName: string;
  jobTitle: string | null;
  email: string | null;
  phone: string | null;
  companyName: string | null;
  role: string;
  sentiment: string;
  notes: string | null;
  isPrimary: boolean;
  lastActivityAt: string | null;
  updatedAt: string;
};

export class CrmStakeholderRepository {
  async list(sql: SqlExecutor, workspaceId: string, dealId: string): Promise<StakeholderRow[]> {
    return sql.query<StakeholderRow>(
      `SELECT s.id, s.deal_id AS "dealId", s.contact_id AS "contactId",
              trim(c.first_name || ' ' || c.last_name) AS "contactName",
              c.job_title AS "jobTitle", c.email, c.phone, co.name AS "companyName",
              s.role, s.sentiment, s.notes,
              (d.contact_id = s.contact_id) AS "isPrimary",
              (SELECT max(coalesce(a.completed_at, a.updated_at)) FROM crm_activities a
                WHERE a.contact_id = s.contact_id AND a.deleted_at IS NULL AND a.status = 'done') AS "lastActivityAt",
              s.updated_at AS "updatedAt"
         FROM crm_deal_stakeholders s
         JOIN crm_deals d ON d.id = s.deal_id
         JOIN crm_contacts c ON c.id = s.contact_id
         LEFT JOIN crm_companies co ON co.id = c.company_id
        WHERE s.workspace_id = $1 AND s.deal_id = $2 AND c.deleted_at IS NULL
        ORDER BY CASE s.role WHEN 'decision_maker' THEN 0 WHEN 'economic_buyer' THEN 1 WHEN 'champion' THEN 2
                 WHEN 'influencer' THEN 3 WHEN 'user' THEN 4 ELSE 5 END, s.created_at`,
      [workspaceId, dealId],
    );
  }

  async contactInWorkspace(sql: SqlExecutor, workspaceId: string, contactId: string): Promise<boolean> {
    const rows = await sql.query(
      `SELECT 1 FROM crm_contacts WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, contactId],
    );
    return rows.length > 0;
  }

  async dealPrimaryContact(sql: SqlExecutor, workspaceId: string, dealId: string) {
    const rows = await sql.query<{ contactId: string | null }>(
      `SELECT contact_id AS "contactId" FROM crm_deals WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, dealId],
    );
    return rows[0];
  }

  async upsert(
    sql: SqlExecutor,
    row: { id: string; workspaceId: string; dealId: string; contactId: string; role: string; sentiment: string; notes: string | null; createdBy: string },
  ): Promise<string> {
    const rows = await sql.query<{ id: string }>(
      `INSERT INTO crm_deal_stakeholders (id, workspace_id, deal_id, contact_id, role, sentiment, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (deal_id, contact_id)
       DO UPDATE SET role = EXCLUDED.role, sentiment = EXCLUDED.sentiment,
                     notes = coalesce(EXCLUDED.notes, crm_deal_stakeholders.notes), updated_at = now()
       RETURNING id`,
      [row.id, row.workspaceId, row.dealId, row.contactId, row.role, row.sentiment, row.notes, row.createdBy],
    );
    return rows[0]!.id;
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { role?: string; sentiment?: string; notes?: string | null },
  ): Promise<boolean> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      params.push(value);
      fields.push(`${key} = $${params.length}`);
    }
    if (fields.length === 0) return true;
    const rows = await sql.query(
      `UPDATE crm_deal_stakeholders SET ${fields.join(', ')}, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async remove(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query(`DELETE FROM crm_deal_stakeholders WHERE workspace_id = $1 AND id = $2 RETURNING id`, [
      workspaceId,
      id,
    ]);
    return rows.length > 0;
  }
}
