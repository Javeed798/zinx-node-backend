import { AuthorizationError } from '../../errors/authorization-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { Actor } from '../../types/actor.js';
import { EMPLOYEES_SLUG } from './employee.service.js';
import type { PeopleAccess } from './people-access.js';

export type TimelineEvent = {
  kind: string;
  at: string;
  title: string;
  detail: string | null;
  refId: string | null;
  refKind: string | null;
};

type Subject = {
  id: string;
  userId: string | null;
  managerId: string | null;
  status: string;
  joinDate: string;
  leaveDate: string | null;
};

/**
 * One employee seen from every module they are linked to: lifecycle (onboarding, offboarding,
 * probation, transfers, promotions, contracts), time (attendance, leave, timesheets), work
 * (teams, projects, open tasks) and things they hold (assets, documents). Read-only; each
 * section links back to the module that owns it. Visible to HR, the person and their manager.
 */
export class EmployeeOverviewService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string, employeeId: string) {
    return this.sql.read(async (tx) => {
      const { scope, subject } = await this.authorize(tx, actor, workspaceId, employeeId);
      const [lifecycle, time, work, holdings, account] = [
        await this.lifecycle(tx, workspaceId, subject),
        await this.time(tx, workspaceId, subject),
        await this.work(tx, workspaceId, subject),
        await this.holdings(tx, workspaceId, subject),
        scope.isHr ? await this.account(tx, workspaceId, subject) : null,
      ];
      return { employeeId: subject.id, status: subject.status, canManage: scope.isHr, lifecycle, time, work, holdings, account };
    });
  }

  /**
   * Everything that happened to the person, newest first, across lifecycle, leave, performance, learning,
   * policies and documents. Pay changes are shown to HR and the person only, never to their manager.
   */
  async timeline(actor: Actor, workspaceId: string, employeeId: string, limit = 100): Promise<{ items: TimelineEvent[] }> {
    return this.sql.read(async (tx) => {
      const { scope, subject } = await this.authorize(tx, actor, workspaceId, employeeId);
      const seesPay = scope.isHr || scope.selfEmployeeId === subject.id;
      const items = await tx.query<TimelineEvent>(
        `SELECT * FROM (
           SELECT 'joined' AS kind, e.join_date::timestamptz AS at, 'Joined' AS title,
                  e.job_title AS detail, NULL::uuid AS "refId", NULL AS "refKind"
             FROM peo_employees e WHERE e.id = $2 AND e.join_date IS NOT NULL
           UNION ALL
           SELECT 'left', e.leave_date::timestamptz, 'Left the company', initcap(e.status), NULL, NULL
             FROM peo_employees e WHERE e.id = $2 AND e.leave_date IS NOT NULL
           UNION ALL
           SELECT w.kind || '_started', w.created_at, initcap(w.kind) || ' started', w.template_name, w.id, w.kind
             FROM peo_workflows w WHERE w.workspace_id = $1 AND w.employee_id = $2 AND w.deleted_at IS NULL
           UNION ALL
           SELECT w.kind || '_' || w.status, w.completed_at, initcap(w.kind) || ' ' || w.status, w.template_name, w.id, w.kind
             FROM peo_workflows w WHERE w.workspace_id = $1 AND w.employee_id = $2 AND w.deleted_at IS NULL
              AND w.completed_at IS NOT NULL
           UNION ALL
           SELECT 'exit_applied', w.exit_applied_at, 'Exit applied', 'Access ended and work handed over', w.id, w.kind
             FROM peo_workflows w WHERE w.workspace_id = $1 AND w.employee_id = $2 AND w.exit_applied_at IS NOT NULL
           UNION ALL
           SELECT 'transfer_' || t.status, coalesce(t.reviewed_at, t.created_at),
                  'Transfer ' || replace(t.status, '_', ' '),
                  coalesce(fd.name, '—') || ' → ' || coalesce(td.name, '—')
                    || coalesce(' · effective ' || to_char(t.effective_date, 'YYYY-MM-DD'), ''),
                  t.id, 'transfer'
             FROM peo_transfers t
             LEFT JOIN cfg_options fd ON fd.id = t.from_department_id
             LEFT JOIN cfg_options td ON td.id = t.to_department_id
            WHERE t.workspace_id = $1 AND t.employee_id = $2 AND t.deleted_at IS NULL AND t.status <> 'draft'
           UNION ALL
           SELECT 'promotion_' || p.status, coalesce(p.reviewed_at, p.created_at),
                  'Promotion ' || replace(p.status, '_', ' '),
                  coalesce(fd.name, '—') || ' → ' || coalesce(td.name, '—'),
                  p.id, 'promotion'
             FROM peo_promotions p
             LEFT JOIN cfg_options fd ON fd.id = p.from_designation_id
             LEFT JOIN cfg_options td ON td.id = p.to_designation_id
            WHERE p.workspace_id = $1 AND p.employee_id = $2 AND p.deleted_at IS NULL AND p.status <> 'draft'
           UNION ALL
           SELECT 'probation_' || pr.status, coalesce(pr.updated_at, pr.created_at), 'Probation ' || replace(pr.status, '_', ' '),
                  to_char(pr.start_date, 'YYYY-MM-DD') || ' – ' || to_char(pr.end_date, 'YYYY-MM-DD')
                    || coalesce(' · ' || pr.outcome, ''),
                  pr.id, 'probation'
             FROM peo_probations pr WHERE pr.workspace_id = $1 AND pr.employee_id = $2 AND pr.deleted_at IS NULL
           UNION ALL
           SELECT 'contract', c.start_date::timestamptz, 'Contract: ' || c.title, initcap(c.status), c.id, 'contract'
             FROM peo_contracts c WHERE c.workspace_id = $1 AND c.employee_id = $2 AND c.deleted_at IS NULL
           UNION ALL
           SELECT 'leave', r.start_date::timestamptz, lt.name || ' leave · ' || trim(to_char(r.days, 'FM990.0')) || ' d',
                  to_char(r.start_date, 'YYYY-MM-DD') || ' – ' || to_char(r.end_date, 'YYYY-MM-DD'), r.id, 'leave'
             FROM peo_leave_requests r JOIN peo_leave_types lt ON lt.id = r.leave_type_id
            WHERE r.workspace_id = $1 AND r.employee_id = $2 AND r.status = 'approved'
           UNION ALL
           SELECT 'review', coalesce(v.finalized_at, v.submitted_at), 'Review: ' || v.cycle_name,
                  replace(v.status, '_', ' ') || coalesce(' · rating ' || v.manager_rating::text, ''), v.id, 'review'
             FROM peo_performance_reviews v
            WHERE v.workspace_id = $1 AND v.employee_id = $2 AND v.deleted_at IS NULL
              AND coalesce(v.finalized_at, v.submitted_at) IS NOT NULL
           UNION ALL
           SELECT 'goal_completed', g.updated_at, 'Goal completed: ' || g.title, NULL, g.id, 'goal'
             FROM peo_goals g WHERE g.workspace_id = $1 AND g.employee_id = $2 AND g.deleted_at IS NULL AND g.status = 'completed'
           UNION ALL
           SELECT 'course_completed', le.completed_at, 'Completed course: ' || lc.title, NULL, lc.id, 'course'
             FROM peo_learning_enrollments le JOIN peo_learning_courses lc ON lc.id = le.course_id
            WHERE le.workspace_id = $1 AND le.employee_id = $2 AND le.completed_at IS NOT NULL
           UNION ALL
           SELECT 'policy_acknowledged', pa.acknowledged_at, 'Acknowledged policy: ' || po.title, NULL, po.id, 'policy'
             FROM peo_policy_acknowledgements pa JOIN peo_policies po ON po.id = pa.policy_id
            WHERE pa.workspace_id = $1 AND pa.employee_id = $2
           UNION ALL
           SELECT 'document', d.uploaded_at, 'Document: ' || d.name, initcap(d.status), d.id, 'document'
             FROM peo_documents d
            WHERE d.workspace_id = $1 AND d.employee_id = $2 AND d.deleted_at IS NULL AND d.uploaded_at IS NOT NULL
           UNION ALL
           SELECT 'pay_change', cr.effective_date::timestamptz, 'Pay change',
                  cr.currency || ' ' || cr.base_pay::text || ' / ' || cr.pay_frequency
                    || coalesce(' · ' || cr.change_reason, ''),
                  cr.id, 'compensation'
             FROM peo_compensation_records cr
            WHERE $3::boolean AND cr.workspace_id = $1 AND cr.employee_id = $2 AND cr.deleted_at IS NULL
              AND cr.status IN ('active', 'approved', 'superseded')
         ) ev
         WHERE ev.at IS NOT NULL
         ORDER BY ev.at DESC
         LIMIT $4`,
        [workspaceId, subject.id, seesPay, Math.min(Math.max(limit, 1), 300)],
      );
      return { items };
    });
  }

  private async authorize(tx: SqlExecutor, actor: Actor, workspaceId: string, employeeId: string) {
    const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
    const subject = await this.subject(tx, workspaceId, employeeId);
    const self = scope.selfEmployeeId !== null && scope.selfEmployeeId === subject.id;
    const manages = scope.selfEmployeeId !== null && scope.selfEmployeeId === subject.managerId;
    if (!scope.isHr && !self && !manages) {
      throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR, the employee and their manager can see this');
    }
    return { scope, subject };
  }

  private async subject(tx: SqlExecutor, workspaceId: string, id: string): Promise<Subject> {
    const rows = await tx.query<Subject>(
      `SELECT id, user_id AS "userId", manager_id AS "managerId", status,
              to_char(join_date, 'YYYY-MM-DD') AS "joinDate", to_char(leave_date, 'YYYY-MM-DD') AS "leaveDate"
         FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Employee', id);
    return rows[0];
  }

  private async lifecycle(tx: SqlExecutor, workspaceId: string, e: Subject) {
    const processes = await tx.query(
      `SELECT id, kind, template_name AS "templateName",
              CASE WHEN status IN ('pending', 'in_progress') AND due_date < current_date THEN 'overdue' ELSE status END AS status,
              progress, total_tasks AS "totalTasks", done_tasks AS "doneTasks",
              to_char(start_date, 'YYYY-MM-DD') AS "startDate", to_char(due_date, 'YYYY-MM-DD') AS "dueDate",
              completed_at AS "completedAt", separation_type AS "separationType",
              to_char(last_working_day, 'YYYY-MM-DD') AS "lastWorkingDay",
              exit_status AS "exitStatus", exit_applied_at AS "exitAppliedAt", exit_report AS "exitReport"
         FROM peo_workflows
        WHERE workspace_id = $1 AND employee_id = $2 AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 20`,
      [workspaceId, e.id],
    );
    const probations = await tx.query(
      `SELECT id, status, outcome, to_char(start_date, 'YYYY-MM-DD') AS "startDate", to_char(end_date, 'YYYY-MM-DD') AS "endDate",
              extension_days AS "extensionDays"
         FROM peo_probations WHERE workspace_id = $1 AND employee_id = $2 AND deleted_at IS NULL
        ORDER BY start_date DESC LIMIT 5`,
      [workspaceId, e.id],
    );
    const moves = await tx.query(
      `SELECT * FROM (
         SELECT t.id, 'transfer' AS kind, t.status, to_char(t.effective_date, 'YYYY-MM-DD') AS "effectiveDate",
                fd.name AS "fromLabel", td.name AS "toLabel", NULL::float8 AS "payChangePct", t.created_at
           FROM peo_transfers t
           LEFT JOIN cfg_options fd ON fd.id = t.from_department_id
           LEFT JOIN cfg_options td ON td.id = t.to_department_id
          WHERE t.workspace_id = $1 AND t.employee_id = $2 AND t.deleted_at IS NULL
         UNION ALL
         SELECT p.id, 'promotion', p.status, to_char(p.effective_date, 'YYYY-MM-DD'),
                fd.name, td.name, p.pay_change_pct::float8, p.created_at
           FROM peo_promotions p
           LEFT JOIN cfg_options fd ON fd.id = p.from_designation_id
           LEFT JOIN cfg_options td ON td.id = p.to_designation_id
          WHERE p.workspace_id = $1 AND p.employee_id = $2 AND p.deleted_at IS NULL
       ) m ORDER BY created_at DESC LIMIT 20`,
      [workspaceId, e.id],
    );
    const contracts = await tx.query(
      `SELECT id, title, contract_type AS "contractType", status,
              to_char(start_date, 'YYYY-MM-DD') AS "startDate", to_char(end_date, 'YYYY-MM-DD') AS "endDate"
         FROM peo_contracts WHERE workspace_id = $1 AND employee_id = $2 AND deleted_at IS NULL
        ORDER BY start_date DESC LIMIT 10`,
      [workspaceId, e.id],
    );
    return {
      joinDate: e.joinDate,
      leaveDate: e.leaveDate,
      processes,
      probations,
      moves: moves.map(({ created_at: _c, ...row }: Record<string, unknown>) => row),
      contracts,
    };
  }

  private async time(tx: SqlExecutor, workspaceId: string, e: Subject) {
    const [attendance] = await tx.query<{ present: number; leave: number; late: number; workedSeconds: number }>(
      `SELECT count(*) FILTER (WHERE status = 'present')::int AS present,
              count(*) FILTER (WHERE status = 'leave')::int AS leave,
              count(*) FILTER (WHERE late_arrival_minutes > 0)::int AS late,
              coalesce(sum(total_worked_seconds), 0)::int AS "workedSeconds"
         FROM peo_attendance_records
        WHERE workspace_id = $1 AND employee_id = $2 AND work_date BETWEEN current_date - 29 AND current_date`,
      [workspaceId, e.id],
    );
    const leave = await tx.query(
      `SELECT r.id, t.name AS "leaveType", r.status, to_char(r.start_date, 'YYYY-MM-DD') AS "startDate",
              to_char(r.end_date, 'YYYY-MM-DD') AS "endDate", r.days::float8 AS days
         FROM peo_leave_requests r JOIN peo_leave_types t ON t.id = r.leave_type_id
        WHERE r.workspace_id = $1 AND r.employee_id = $2
          AND (r.status = 'pending' OR (r.status = 'approved' AND r.end_date >= current_date - 30))
        ORDER BY r.start_date DESC LIMIT 10`,
      [workspaceId, e.id],
    );
    const timesheets = await tx.query<{ projectId: string | null; projectName: string | null; minutes: number }>(
      `SELECT x.project_id AS "projectId", p.name AS "projectName", sum(x.minutes)::int AS minutes
         FROM peo_timesheet_entries x LEFT JOIN prj_projects p ON p.id = x.project_id
        WHERE x.workspace_id = $1 AND x.employee_id = $2 AND x.entry_date BETWEEN current_date - 29 AND current_date
        GROUP BY x.project_id, p.name ORDER BY minutes DESC LIMIT 10`,
      [workspaceId, e.id],
    );
    const [shift] = await tx.query(
      `SELECT s.id, s.name, to_char(a.start_date, 'YYYY-MM-DD') AS "startDate", to_char(a.end_date, 'YYYY-MM-DD') AS "endDate"
         FROM peo_shift_assignments a JOIN peo_shifts s ON s.id = a.shift_id
        WHERE a.workspace_id = $1 AND a.employee_id = $2 AND current_date BETWEEN a.start_date AND a.end_date
        ORDER BY a.start_date DESC LIMIT 1`,
      [workspaceId, e.id],
    );
    return {
      last30Days: attendance ?? { present: 0, leave: 0, late: 0, workedSeconds: 0 },
      leave,
      timesheetMinutes: timesheets.reduce((sum, row) => sum + row.minutes, 0),
      timesheetByProject: timesheets,
      currentShift: shift ?? null,
    };
  }

  private async work(tx: SqlExecutor, workspaceId: string, e: Subject) {
    if (e.userId === null) return { hasLogin: false, teams: [], projects: [], openTasks: [], openTaskCount: 0 };
    const teams = await tx.query(
      `SELECT t.id, t.name, m.role FROM wrk_team_members m JOIN wrk_teams t ON t.id = m.team_id
        WHERE t.workspace_id = $1 AND t.deleted_at IS NULL AND m.user_id = $2 ORDER BY t.name`,
      [workspaceId, e.userId],
    );
    const projects = await tx.query(
      `SELECT p.id, p.name, ps.name AS status, COALESCE(pm.role, 'team') AS role,
              (SELECT string_agg(t.name, ', ' ORDER BY t.name) FROM wrk_team_projects tp
                 JOIN wrk_teams t ON t.id = tp.team_id AND t.deleted_at IS NULL
                 JOIN wrk_team_members tm ON tm.team_id = t.id AND tm.user_id = $2
                WHERE tp.project_id = p.id) AS "viaTeams"
         FROM prj_projects p
         LEFT JOIN cfg_options ps ON ps.id = p.status_id
         LEFT JOIN prj_members pm ON pm.project_id = p.id AND pm.user_id = $2
        WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
          AND (pm.user_id IS NOT NULL OR EXISTS (
                SELECT 1 FROM wrk_team_projects tp JOIN wrk_team_members tm ON tm.team_id = tp.team_id
                 WHERE tp.project_id = p.id AND tm.user_id = $2))
        ORDER BY p.name LIMIT 50`,
      [workspaceId, e.userId],
    );
    const openTasks = await tx.query(
      `SELECT t.id, t.name, t.project_id AS "projectId", p.name AS "projectName", s.name AS "statusName",
              to_char(t.due_on, 'YYYY-MM-DD') AS "dueOn"
         FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id AND p.deleted_at IS NULL
         LEFT JOIN cfg_options s ON s.id = t.status_id
        WHERE p.workspace_id = $1 AND t.assignee_id = $2 AND t.completed_at IS NULL AND t.deleted_at IS NULL
        ORDER BY t.due_on NULLS LAST, t.created_at LIMIT 20`,
      [workspaceId, e.userId],
    );
    const [count] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id AND p.deleted_at IS NULL
        WHERE p.workspace_id = $1 AND t.assignee_id = $2 AND t.completed_at IS NULL AND t.deleted_at IS NULL`,
      [workspaceId, e.userId],
    );
    return { hasLogin: true, teams, projects, openTasks, openTaskCount: count?.n ?? 0 };
  }

  private async holdings(tx: SqlExecutor, workspaceId: string, e: Subject) {
    const assets = await tx.query(
      `SELECT id, asset_tag AS "assetTag", name, category, status FROM peo_assets
        WHERE workspace_id = $1 AND assigned_to = $2 AND deleted_at IS NULL ORDER BY name`,
      [workspaceId, e.id],
    );
    const [documents] = await tx.query<{ total: number; missing: number; expiring: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE is_required AND status = 'pending')::int AS missing,
              count(*) FILTER (WHERE expires_at IS NOT NULL AND expires_at <= current_date + 30)::int AS expiring
         FROM peo_documents WHERE workspace_id = $1 AND employee_id = $2 AND deleted_at IS NULL`,
      [workspaceId, e.id],
    );
    return { assets, documents: documents ?? { total: 0, missing: 0, expiring: 0 } };
  }

  /** HR only: whether the person can sign in and is still a workspace member. */
  private async account(tx: SqlExecutor, workspaceId: string, e: Subject) {
    if (e.userId === null) return { hasLogin: false, loginEnabled: false, workspaceMember: false };
    const [row] = await tx.query<{ loginEnabled: boolean; workspaceMember: boolean }>(
      `SELECT u.login_enabled AS "loginEnabled",
              EXISTS (SELECT 1 FROM core_members m WHERE m.workspace_id = $1 AND m.user_id = u.id AND m.deleted_at IS NULL) AS "workspaceMember"
         FROM core_users u WHERE u.id = $2`,
      [workspaceId, e.userId],
    );
    return { hasLogin: true, loginEnabled: row?.loginEnabled ?? false, workspaceMember: row?.workspaceMember ?? false };
  }
}
