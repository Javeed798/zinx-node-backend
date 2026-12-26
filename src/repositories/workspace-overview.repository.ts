import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type OverviewTotals = {
  projects: number;
  activeProjects: number;
  atRiskProjects: number;
  tasks: number;
  openTasks: number;
  completedTasks: number;
  overdueTasks: number;
  dueThisWeek: number;
  unassignedTasks: number;
  completedThisWeek: number;
  completedLastWeek: number;
  createdThisWeek: number;
  openEstimateMinutes: number;
  members: number;
  teams: number;
  docs: number;
  eventsThisWeek: number;
};

export type OverviewDay = { day: string; created: number; completed: number };
export type OverviewSlice = { code: string; name: string; color: string | null; count: number };
export type OverviewWorkload = {
  userId: string;
  name: string;
  open: number;
  done: number;
  overdue: number;
};
export type OverviewProject = {
  id: string;
  name: string;
  code: string;
  color: string | null;
  statusName: string;
  statusColor: string | null;
  healthName: string | null;
  healthCode: string | null;
  healthColor: string | null;
  priorityName: string;
  priorityColor: string | null;
  ownerName: string | null;
  dueOn: string | null;
  total: number;
  done: number;
  overdue: number;
  members: number;
  budgetAmount: string | null;
};
export type OverviewEvent = {
  id: string;
  title: string;
  eventType: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  projectName: string | null;
  attendees: number;
  organizerName: string | null;
};
export type OverviewDoc = {
  id: string;
  name: string;
  summary: string | null;
  icon: string | null;
  status: string;
  starred: boolean;
  updatedAt: Date;
  updatedByName: string | null;
};
export type OverviewTeam = { id: string; name: string; members: number; projects: number };
export type OverviewActivity = {
  id: string;
  actorName: string | null;
  action: string;
  summary: string;
  createdAt: Date;
};
export type OverviewCrm = {
  openDeals: number;
  openValue: string;
  weightedValue: string;
  wonDeals: number;
  wonValue: string;
  lostDeals: number;
};
export type OverviewStage = { name: string; count: number; value: string };
export type OverviewPeople = {
  headcount: number;
  joinedThisQuarter: number;
  onLeaveToday: number;
  pendingLeave: number;
};

export type OverviewMe = {
  open: number;
  overdue: number;
  dueToday: number;
  doneThisWeek: number;
  inProgress: number;
  meetingsToday: number;
};
export type OverviewAttention = {
  id: string;
  projectId: string;
  projectName: string;
  name: string;
  dueOn: string | null;
  reason: 'overdue' | 'blocked' | 'unassigned';
  blockedReason: string | null;
  priorityName: string;
  priorityColor: string | null;
  assigneeName: string | null;
};
export type OverviewWeekDay = { day: string; due: number; events: number; done: number };

const VISIBLE_PROJECTS = `
  vp AS (
    SELECT p.*
      FROM prj_projects p
     WHERE p.workspace_id = $1
       AND p.deleted_at IS NULL
       AND (
         $3::boolean
         OR EXISTS (
           SELECT 1 FROM prj_members m WHERE m.project_id = p.id AND m.user_id = $2
           UNION ALL
           SELECT 1 FROM wrk_team_projects tp
             JOIN wrk_team_members tm ON tm.team_id = tp.team_id
            WHERE tp.project_id = p.id AND tm.user_id = $2
         )
       )
  ),
  vt AS (
    SELECT t.*, st.code AS status_code
      FROM prj_tasks t
      JOIN vp ON vp.id = t.project_id
      JOIN cfg_options st ON st.id = t.status_id
     WHERE t.deleted_at IS NULL
       AND t.parent_id IS NULL
  )`;

const OPEN = `vt.status_code NOT IN ('completed', 'archived')`;

export class WorkspaceOverviewRepository {
  async totals(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewTotals> {
    const rows = await sql.query<OverviewTotals>(
      `WITH ${VISIBLE_PROJECTS}
       SELECT
         (SELECT count(*)::int FROM vp) AS projects,
         (SELECT count(*)::int FROM vp JOIN cfg_options s ON s.id = vp.status_id WHERE s.code = 'active') AS "activeProjects",
         (SELECT count(*)::int FROM vp JOIN cfg_options h ON h.id = vp.health_id WHERE h.code IN ('at_risk', 'off_track')) AS "atRiskProjects",
         (SELECT count(*)::int FROM vt) AS tasks,
         (SELECT count(*)::int FROM vt WHERE ${OPEN}) AS "openTasks",
         (SELECT count(*)::int FROM vt WHERE vt.status_code = 'completed') AS "completedTasks",
         (SELECT count(*)::int FROM vt WHERE ${OPEN} AND vt.due_on < current_date) AS "overdueTasks",
         (SELECT count(*)::int FROM vt WHERE ${OPEN} AND vt.due_on >= current_date AND vt.due_on < current_date + 7) AS "dueThisWeek",
         (SELECT count(*)::int FROM vt WHERE ${OPEN} AND vt.assignee_id IS NULL) AS "unassignedTasks",
         (SELECT count(*)::int FROM vt WHERE vt.completed_at >= now() - interval '7 days') AS "completedThisWeek",
         (SELECT count(*)::int FROM vt WHERE vt.completed_at >= now() - interval '14 days' AND vt.completed_at < now() - interval '7 days') AS "completedLastWeek",
         (SELECT count(*)::int FROM vt WHERE vt.created_at >= now() - interval '7 days') AS "createdThisWeek",
         (SELECT coalesce(sum(vt.estimate_minutes), 0)::int FROM vt WHERE ${OPEN}) AS "openEstimateMinutes",
         (SELECT count(*)::int FROM core_members m WHERE m.workspace_id = $1 AND m.deleted_at IS NULL) AS members,
         (SELECT count(*)::int FROM wrk_teams tm WHERE tm.workspace_id = $1 AND tm.deleted_at IS NULL) AS teams,
         (SELECT count(*)::int FROM doc_documents d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL) AS docs,
         (SELECT count(*)::int FROM wrk_calendar_events e
           WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'confirmed'
             AND (e.visibility = 'workspace' OR e.organizer_user_id = $2 OR $2 = ANY (e.attendee_user_ids))
             AND e.starts_at >= date_trunc('day', now()) AND e.starts_at < date_trunc('day', now()) + interval '7 days'
         ) AS "eventsThisWeek"`,
      [workspaceId, userId, seeAll],
    );
    return rows[0]!;
  }

  async me(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewMe> {
    const rows = await sql.query<OverviewMe>(
      `WITH ${VISIBLE_PROJECTS},
       mine AS (SELECT * FROM vt WHERE vt.assignee_id = $2)
       SELECT
         (SELECT count(*)::int FROM mine vt WHERE ${OPEN}) AS open,
         (SELECT count(*)::int FROM mine vt WHERE ${OPEN} AND vt.due_on < current_date) AS overdue,
         (SELECT count(*)::int FROM mine vt WHERE ${OPEN} AND vt.due_on = current_date) AS "dueToday",
         (SELECT count(*)::int FROM mine vt WHERE vt.completed_at >= now() - interval '7 days') AS "doneThisWeek",
         (SELECT count(*)::int FROM mine vt WHERE vt.status_code = 'active') AS "inProgress",
         (SELECT count(*)::int FROM wrk_calendar_events e
           WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'confirmed'
             AND (e.organizer_user_id = $2 OR $2 = ANY (e.attendee_user_ids))
             AND e.starts_at >= date_trunc('day', now())
             AND e.starts_at < date_trunc('day', now()) + interval '1 day') AS "meetingsToday"`,
      [workspaceId, userId, seeAll],
    );
    return rows[0]!;
  }

  async attention(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewAttention[]> {
    return sql.query<OverviewAttention>(
      `WITH ${VISIBLE_PROJECTS}
       SELECT vt.id, vp.id AS "projectId", vp.name AS "projectName", vt.name,
              vt.due_on::text AS "dueOn",
              CASE WHEN vt.blocked_reason IS NOT NULL AND vt.blocked_reason <> '' THEN 'blocked'
                   WHEN vt.due_on < current_date THEN 'overdue'
                   ELSE 'unassigned' END AS reason,
              vt.blocked_reason AS "blockedReason",
              pr.name AS "priorityName", pr.color AS "priorityColor",
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "assigneeName"
         FROM vt
         JOIN vp ON vp.id = vt.project_id
         JOIN cfg_options pr ON pr.id = vt.priority_id
         LEFT JOIN core_users u ON u.id = vt.assignee_id
        WHERE ${OPEN}
          AND (
            vt.due_on < current_date
            OR (vt.blocked_reason IS NOT NULL AND vt.blocked_reason <> '')
            OR vt.assignee_id IS NULL
          )
        ORDER BY (vt.assignee_id = $2) DESC NULLS LAST,
                 pr.position DESC NULLS LAST,
                 vt.due_on NULLS LAST
        LIMIT 8`,
      [workspaceId, userId, seeAll],
    );
  }

  async week(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewWeekDay[]> {
    return sql.query<OverviewWeekDay>(
      `WITH ${VISIBLE_PROJECTS},
       span AS (SELECT generate_series(current_date, current_date + 6, interval '1 day')::date AS day)
       SELECT span.day::text AS day,
              (SELECT count(*)::int FROM vt WHERE ${OPEN} AND vt.due_on = span.day) AS due,
              (SELECT count(*)::int FROM vt WHERE vt.completed_at::date = span.day) AS done,
              (SELECT count(*)::int FROM wrk_calendar_events e
                WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'confirmed'
                  AND (e.visibility = 'workspace' OR e.organizer_user_id = $2 OR $2 = ANY (e.attendee_user_ids))
                  AND e.starts_at::date = span.day) AS events
         FROM span
        ORDER BY span.day`,
      [workspaceId, userId, seeAll],
    );
  }

  async daily(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
    days: number,
  ): Promise<OverviewDay[]> {
    return sql.query<OverviewDay>(
      `WITH ${VISIBLE_PROJECTS},
       span AS (
         SELECT generate_series(current_date - ($4::int - 1), current_date, interval '1 day')::date AS day
       )
       SELECT span.day::text AS day,
              (SELECT count(*)::int FROM vt WHERE vt.created_at::date = span.day) AS created,
              (SELECT count(*)::int FROM vt WHERE vt.completed_at::date = span.day) AS completed
         FROM span
        ORDER BY span.day`,
      [workspaceId, userId, seeAll, days],
    );
  }

  async priorities(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewSlice[]> {
    return sql.query<OverviewSlice>(
      `WITH ${VISIBLE_PROJECTS}
       SELECT pr.code, pr.name, pr.color, count(vt.id)::int AS count
         FROM vt
         JOIN cfg_options pr ON pr.id = vt.priority_id
        WHERE ${OPEN}
        GROUP BY pr.code, pr.name, pr.color, pr.position
        ORDER BY pr.position DESC NULLS LAST, pr.name`,
      [workspaceId, userId, seeAll],
    );
  }

  async types(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewSlice[]> {
    return sql.query<OverviewSlice>(
      `WITH ${VISIBLE_PROJECTS}
       SELECT ty.code, ty.name, ty.color, count(vt.id)::int AS count
         FROM vt
         JOIN cfg_options ty ON ty.id = vt.task_type_id
        GROUP BY ty.code, ty.name, ty.color
        ORDER BY count DESC`,
      [workspaceId, userId, seeAll],
    );
  }

  async workload(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewWorkload[]> {
    return sql.query<OverviewWorkload>(
      `WITH ${VISIBLE_PROJECTS}
       SELECT u.id AS "userId",
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS name,
              count(*) FILTER (WHERE ${OPEN})::int AS open,
              count(*) FILTER (WHERE vt.status_code = 'completed')::int AS done,
              count(*) FILTER (WHERE ${OPEN} AND vt.due_on < current_date)::int AS overdue
         FROM vt
         JOIN core_users u ON u.id = vt.assignee_id
        GROUP BY u.id, u.first_name, u.last_name
        ORDER BY open DESC, done DESC
        LIMIT 8`,
      [workspaceId, userId, seeAll],
    );
  }

  async projects(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
  ): Promise<OverviewProject[]> {
    return sql.query<OverviewProject>(
      `WITH ${VISIBLE_PROJECTS}
       SELECT vp.id, vp.name, vp.code, vp.color,
              st.name AS "statusName", st.color AS "statusColor",
              h.name AS "healthName", h.code AS "healthCode", h.color AS "healthColor",
              pr.name AS "priorityName", pr.color AS "priorityColor",
              NULLIF(trim(coalesce(ou.first_name, '') || ' ' || coalesce(ou.last_name, '')), '') AS "ownerName",
              vp.due_on::text AS "dueOn",
              (SELECT count(*)::int FROM vt WHERE vt.project_id = vp.id) AS total,
              (SELECT count(*)::int FROM vt WHERE vt.project_id = vp.id AND vt.status_code = 'completed') AS done,
              (SELECT count(*)::int FROM vt WHERE vt.project_id = vp.id AND ${OPEN} AND vt.due_on < current_date) AS overdue,
              (SELECT count(*)::int FROM prj_members m WHERE m.project_id = vp.id) AS members,
              vp.budget_amount::text AS "budgetAmount"
         FROM vp
         JOIN cfg_options st ON st.id = vp.status_id
         JOIN cfg_options pr ON pr.id = vp.priority_id
         LEFT JOIN cfg_options h ON h.id = vp.health_id
         LEFT JOIN core_users ou ON ou.id = vp.owner_user_id
        WHERE st.code <> 'archived'
        ORDER BY (st.code = 'active') DESC, vp.due_on NULLS LAST, vp.name
        LIMIT 8`,
      [workspaceId, userId, seeAll],
    );
  }

  async events(sql: SqlExecutor, workspaceId: string, userId: string): Promise<OverviewEvent[]> {
    return sql.query<OverviewEvent>(
      `SELECT e.id, e.title, e.event_type AS "eventType", e.starts_at AS "startsAt",
              e.ends_at AS "endsAt", e.all_day AS "allDay", p.name AS "projectName",
              cardinality(e.attendee_user_ids)::int AS attendees,
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "organizerName"
         FROM wrk_calendar_events e
         LEFT JOIN prj_projects p ON p.id = e.project_id
         LEFT JOIN core_users u ON u.id = e.organizer_user_id
        WHERE e.workspace_id = $1
          AND e.deleted_at IS NULL
          AND e.status = 'confirmed'
          AND e.ends_at >= now()
          AND (e.visibility = 'workspace' OR e.organizer_user_id = $2 OR $2 = ANY (e.attendee_user_ids))
        ORDER BY e.starts_at
        LIMIT 6`,
      [workspaceId, userId],
    );
  }

  async docs(sql: SqlExecutor, workspaceId: string): Promise<OverviewDoc[]> {
    return sql.query<OverviewDoc>(
      `SELECT d.id, d.name, d.summary, d.icon, d.status, d.starred, d.updated_at AS "updatedAt",
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "updatedByName"
         FROM doc_documents d
         LEFT JOIN core_users u ON u.id = d.updated_by
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
        ORDER BY d.updated_at DESC
        LIMIT 5`,
      [workspaceId],
    );
  }

  async teams(sql: SqlExecutor, workspaceId: string): Promise<OverviewTeam[]> {
    return sql.query<OverviewTeam>(
      `SELECT t.id, t.name,
              (SELECT count(*)::int FROM wrk_team_members m WHERE m.team_id = t.id) AS members,
              (SELECT count(*)::int FROM wrk_team_projects p WHERE p.team_id = t.id) AS projects
         FROM wrk_teams t
        WHERE t.workspace_id = $1 AND t.deleted_at IS NULL
        ORDER BY members DESC, t.name
        LIMIT 6`,
      [workspaceId],
    );
  }

  async activity(sql: SqlExecutor, workspaceId: string): Promise<OverviewActivity[]> {
    return sql.query<OverviewActivity>(
      `SELECT a.id,
              NULLIF(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') AS "actorName",
              a.action, a.summary, a.created_at AS "createdAt"
         FROM core_workspace_activity a
         LEFT JOIN core_users u ON u.id = a.actor_id
        WHERE a.workspace_id = $1
        ORDER BY a.created_at DESC
        LIMIT 8`,
      [workspaceId],
    );
  }

  async crm(sql: SqlExecutor, workspaceId: string): Promise<OverviewCrm> {
    const rows = await sql.query<OverviewCrm>(
      `SELECT count(*) FILTER (WHERE d.status = 'open')::int AS "openDeals",
              coalesce(sum(d.amount) FILTER (WHERE d.status = 'open'), 0)::text AS "openValue",
              coalesce(sum(d.amount * coalesce(d.probability, 0) / 100.0) FILTER (WHERE d.status = 'open'), 0)::numeric(14, 2)::text AS "weightedValue",
              count(*) FILTER (WHERE d.status = 'won')::int AS "wonDeals",
              coalesce(sum(d.amount) FILTER (WHERE d.status = 'won'), 0)::text AS "wonValue",
              count(*) FILTER (WHERE d.status = 'lost')::int AS "lostDeals"
         FROM crm_deals d
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL`,
      [workspaceId],
    );
    return rows[0]!;
  }

  async stages(sql: SqlExecutor, workspaceId: string): Promise<OverviewStage[]> {
    return sql.query<OverviewStage>(
      `SELECT s.name, count(d.id)::int AS count, coalesce(sum(d.amount), 0)::text AS value
         FROM crm_deals d
         JOIN crm_pipeline_stages s ON s.id = d.stage_id
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL
          AND d.status = 'open'
        GROUP BY s.name, s.sort_order
        ORDER BY s.sort_order`,
      [workspaceId],
    );
  }

  async people(sql: SqlExecutor, workspaceId: string): Promise<OverviewPeople> {
    const rows = await sql.query<OverviewPeople>(
      `SELECT
         (SELECT count(*)::int FROM peo_employees e
           WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'active') AS headcount,
         (SELECT count(*)::int FROM peo_employees e
           WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
             AND e.join_date >= date_trunc('quarter', current_date)) AS "joinedThisQuarter",
         (SELECT count(*)::int FROM peo_leave_requests l
           WHERE l.workspace_id = $1 AND l.status = 'approved'
             AND current_date BETWEEN l.start_date AND l.end_date) AS "onLeaveToday",
         (SELECT count(*)::int FROM peo_leave_requests l
           WHERE l.workspace_id = $1 AND l.status = 'pending') AS "pendingLeave"`,
      [workspaceId],
    );
    return rows[0]!;
  }
}
