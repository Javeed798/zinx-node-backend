import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';

/** How the inbox acts on an item without opening its page. Paths are relative to `/workspaces/:wid/people`. */
export type ApprovalAction = {
  path: string;
  /** Body field that carries the reviewer's note, and whether it is required (e.g. rejection reasons). */
  noteField: string | null;
  noteRequired: boolean;
  extra?: Record<string, unknown>;
};

export type ApprovalItem = {
  source: string;
  sourceLabel: string;
  id: string;
  title: string;
  detail: string | null;
  employeeId: string | null;
  employeeName: string | null;
  requestedAt: string;
  dueDate: string | null;
  /** Page that owns the item, relative to `/org/:org/w/:wid`. */
  href: string;
  approve: ApprovalAction | null;
  reject: ApprovalAction | null;
};

export type ApprovalQuery = {
  workspaceId: string;
  /** Null when the caller is HR for the source's module (sees everyone). */
  managerEmployeeId: string | null;
  selfEmployeeId: string | null;
  limit: number;
};

/**
 * One kind of thing that waits on a decision. `hrOnly` sources are skipped for managers; others show a
 * manager their direct reports' items. Register new sources from the module's composition root.
 */
export type ApprovalSource = {
  key: string;
  label: string;
  slug: string;
  hrOnly: boolean;
  collect(tx: SqlExecutor, query: ApprovalQuery): Promise<ApprovalItem[]>;
};

class ApprovalSourceRegistry {
  private readonly sources = new Map<string, ApprovalSource>();

  register(source: ApprovalSource): void {
    this.sources.set(source.key, source);
  }

  all(): ApprovalSource[] {
    return [...this.sources.values()];
  }
}

export const approvalSources = new ApprovalSourceRegistry();

type Row = {
  id: string;
  title: string;
  detail: string | null;
  employeeId: string | null;
  employeeName: string | null;
  requestedAt: Date | string;
  dueDate: string | null;
  ref: string | null;
};

/** Builds a source from one SELECT; `e` must alias the requesting employee. */
export function sqlSource(config: {
  key: string;
  label: string;
  slug: string;
  hrOnly?: boolean;
  select: string;
  from: string;
  where: string;
  orderBy?: string;
  href: (row: Row) => string;
  approve?: (row: Row) => ApprovalAction | null;
  reject?: (row: Row) => ApprovalAction | null;
}): ApprovalSource {
  return {
    key: config.key,
    label: config.label,
    slug: config.slug,
    hrOnly: config.hrOnly ?? false,
    async collect(tx, query) {
      const rows = await tx.query<Row>(
        `SELECT ${config.select},
                e.id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName"
           FROM ${config.from}
          WHERE ${config.where}
            AND e.workspace_id = $1
            AND ($2::uuid IS NULL OR e.manager_id = $2)
            AND ($3::uuid IS NULL OR e.id <> $3)
          ORDER BY ${config.orderBy ?? '"requestedAt"'}
          LIMIT $4`,
        [query.workspaceId, query.managerEmployeeId, query.selfEmployeeId, query.limit],
      );
      return rows.map((row) => ({
        source: config.key,
        sourceLabel: config.label,
        id: row.id,
        title: row.title,
        detail: row.detail,
        employeeId: row.employeeId,
        employeeName: row.employeeName,
        requestedAt: new Date(row.requestedAt).toISOString(),
        dueDate: row.dueDate,
        href: config.href(row),
        approve: config.approve?.(row) ?? null,
        reject: config.reject?.(row) ?? null,
      }));
    },
  };
}

const note = (path: string, field = 'note', required = false): ApprovalAction => ({ path, noteField: field, noteRequired: required });
const day = (column: string) => `to_char(${column}, 'YYYY-MM-DD')`;

export function registerCoreApprovalSources(): void {
  approvalSources.register(
    sqlSource({
      key: 'leave',
      label: 'Leave',
      slug: 'people.leave',
      select: `r.id, lt.name || ' · ' || trim(to_char(r.days, 'FM990.0')) || ' d' AS title,
               ${day('r.start_date')} || ' → ' || ${day('r.end_date')} || coalesce(' · ' || r.reason, '') AS detail,
               r.created_at AS "requestedAt", ${day('r.start_date')} AS "dueDate", NULL AS ref`,
      from: `peo_leave_requests r JOIN peo_leave_types lt ON lt.id = r.leave_type_id
             JOIN peo_employees e ON e.id = r.employee_id AND e.deleted_at IS NULL`,
      where: `r.workspace_id = $1 AND r.status = 'pending'`,
      href: () => '/people/leave',
      approve: (r) => note(`leave/requests/${r.id}/approve`, 'comment'),
      reject: (r) => note(`leave/requests/${r.id}/reject`, 'reason', true),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'comp_off',
      label: 'Comp-off',
      slug: 'people.leave',
      select: `c.id, 'Comp-off for ' || ${day('c.worked_date')} || ' · ' || trim(to_char(c.requested_days, 'FM990.0')) || ' d' AS title,
               c.reason AS detail, c.created_at AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_leave_comp_offs c JOIN peo_employees e ON e.id = c.employee_id AND e.deleted_at IS NULL`,
      where: `c.workspace_id = $1 AND c.status = 'pending'`,
      href: () => '/people/leave',
      approve: (r) => note(`leave/comp-off/${r.id}/approve`, 'comment'),
      reject: (r) => note(`leave/comp-off/${r.id}/reject`, 'reason', true),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'encashment',
      label: 'Leave encashment',
      slug: 'people.leave',
      hrOnly: true,
      select: `x.id, 'Encash ' || trim(to_char(x.days, 'FM990.0')) || ' d' AS title,
               coalesce(x.currency || ' ' || x.amount::text, NULL) AS detail,
               x.created_at AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_leave_encashments x JOIN peo_employees e ON e.id = x.employee_id AND e.deleted_at IS NULL`,
      where: `x.workspace_id = $1 AND x.status = 'pending'`,
      href: () => '/people/leave',
      approve: (r) => ({ path: `leave/encashments/${r.id}/approve`, noteField: null, noteRequired: false }),
      reject: (r) => note(`leave/encashments/${r.id}/reject`, 'reason', true),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'expense',
      label: 'Expense',
      slug: 'people.expenses',
      select: `x.id, initcap(replace(x.category, '_', ' ')) || ' · ' || x.currency || ' ' || x.amount::text AS title,
               ${day('x.expense_date')} || coalesce(' · ' || x.description, '') AS detail,
               coalesce(x.submitted_at, x.created_at) AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_expenses x JOIN peo_employees e ON e.id = x.employee_id AND e.deleted_at IS NULL`,
      where: `x.workspace_id = $1 AND x.status = 'submitted' AND x.deleted_at IS NULL`,
      href: () => '/people/expenses',
      approve: (r) => note(`expenses/${r.id}/approve`),
      reject: (r) => note(`expenses/${r.id}/reject`),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'timesheet',
      label: 'Timesheet',
      slug: 'people.timesheets',
      select: `t.id, 'Week of ' || ${day('t.week_start')} AS title,
               (SELECT trim(to_char(coalesce(sum(x.minutes), 0) / 60.0, 'FM9990.0')) || ' h logged'
                  FROM peo_timesheet_entries x
                 WHERE x.employee_id = t.employee_id AND x.entry_date BETWEEN t.week_start AND t.week_start + 6) AS detail,
               coalesce(t.submitted_at, t.created_at) AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_timesheets t JOIN peo_employees e ON e.id = t.employee_id AND e.deleted_at IS NULL`,
      where: `t.workspace_id = $1 AND t.status = 'submitted'`,
      href: () => '/people/timesheets',
      approve: (r) => note(`timesheets/${r.id}/approve`),
      reject: (r) => note(`timesheets/${r.id}/reject`),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'overtime',
      label: 'Overtime',
      slug: 'people.overtime',
      select: `o.id, trim(to_char(o.minutes / 60.0, 'FM990.0')) || ' h on ' || ${day('o.work_date')} AS title,
               o.reason AS detail, o.created_at AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_overtime_requests o JOIN peo_employees e ON e.id = o.employee_id AND e.deleted_at IS NULL`,
      where: `o.workspace_id = $1 AND o.status = 'pending'`,
      href: () => '/people/overtime',
      approve: (r) => note(`overtime/${r.id}/approve`),
      reject: (r) => note(`overtime/${r.id}/reject`),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'attendance_correction',
      label: 'Attendance correction',
      slug: 'people.attendance',
      select: `c.id, 'Correct ' || array_length(c.dates, 1)::text || ' day(s) from ' || ${day('c.dates[1]')} AS title,
               c.reason AS detail, c.created_at AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_attendance_corrections c JOIN peo_employees e ON e.id = c.employee_id AND e.deleted_at IS NULL`,
      where: `c.workspace_id = $1 AND c.status = 'pending'`,
      href: () => '/people/attendance',
      approve: (r) => note(`attendance/corrections/${r.id}/approve`),
      reject: (r) => note(`attendance/corrections/${r.id}/reject`),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'shift_swap',
      label: 'Shift swap',
      slug: 'people.shifts',
      select: `s.id, coalesce(sh.name, 'Shift') || ' on ' || ${day('s.swap_date')} AS title,
               s.reason AS detail, s.created_at AS "requestedAt", ${day('s.swap_date')} AS "dueDate", NULL AS ref`,
      from: `peo_shift_swaps s JOIN peo_employees e ON e.id = s.requester_id AND e.deleted_at IS NULL
             LEFT JOIN peo_shifts sh ON sh.id = s.shift_id`,
      where: `s.workspace_id = $1 AND s.status = 'pending'`,
      href: () => '/people/shifts',
      approve: (r) => note(`shifts/swaps/${r.id}/approve`),
      reject: (r) => note(`shifts/swaps/${r.id}/reject`),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'transfer',
      label: 'Transfer',
      slug: 'people.transfers',
      select: `t.id, 'Transfer to ' || coalesce(td.name, tl.name, 'new placement') AS title,
               coalesce('Effective ' || ${day('t.effective_date')}, '') || coalesce(' · ' || t.reason, '') AS detail,
               t.created_at AS "requestedAt", ${day('t.effective_date')} AS "dueDate", NULL AS ref`,
      from: `peo_transfers t JOIN peo_employees e ON e.id = t.employee_id AND e.deleted_at IS NULL
             LEFT JOIN cfg_options td ON td.id = t.to_department_id
             LEFT JOIN peo_locations tl ON tl.id = t.to_location_id`,
      where: `t.workspace_id = $1 AND t.status = 'pending' AND t.deleted_at IS NULL`,
      href: () => '/people/transfers',
      approve: (r) => note(`transfers/${r.id}/approve`),
      reject: (r) => note(`transfers/${r.id}/reject`, 'reason', true),
    }),
  );
  approvalSources.register(
    sqlSource({
      key: 'promotion',
      label: 'Promotion',
      slug: 'people.promotions',
      select: `p.id, 'Promote to ' || coalesce(td.name, 'new designation')
                 || coalesce(' · ' || CASE WHEN p.pay_change_pct > 0 THEN '+' ELSE '' END || p.pay_change_pct::text || '%', '') AS title,
               p.justification AS detail, p.created_at AS "requestedAt", ${day('p.effective_date')} AS "dueDate", NULL AS ref`,
      from: `peo_promotions p JOIN peo_employees e ON e.id = p.employee_id AND e.deleted_at IS NULL
             LEFT JOIN cfg_options td ON td.id = p.to_designation_id`,
      where: `p.workspace_id = $1 AND p.status = 'pending' AND p.deleted_at IS NULL`,
      href: () => '/people/promotions',
      approve: (r) => note(`promotions/${r.id}/approve`),
      reject: (r) => note(`promotions/${r.id}/reject`, 'reason', true),
    }),
  );
  for (const kind of ['onboarding', 'offboarding'] as const) {
    approvalSources.register(
      sqlSource({
        key: `${kind}_task`,
        label: kind === 'onboarding' ? 'Onboarding task' : 'Offboarding task',
        slug: `people.${kind}`,
        hrOnly: true,
        select: `t.id, t.name AS title, t.submission_notes AS detail,
                 coalesce(t.submitted_at, t.updated_at) AS "requestedAt", ${day('t.due_date')} AS "dueDate",
                 w.id::text AS ref`,
        from: `peo_workflow_tasks t JOIN peo_workflows w ON w.id = t.workflow_id AND w.deleted_at IS NULL
               JOIN peo_employees e ON e.id = w.employee_id AND e.deleted_at IS NULL`,
        where: `w.workspace_id = $1 AND w.kind = '${kind}' AND t.status = 'submitted'`,
        href: (r) => `/people/${kind}/${r.ref}`,
        approve: (r) => ({ path: `${kind}/tasks/${r.id}/review`, noteField: 'notes', noteRequired: false, extra: { action: 'approve' } }),
        reject: (r) => ({
          path: `${kind}/tasks/${r.id}/review`,
          noteField: 'notes',
          noteRequired: true,
          extra: { action: 'request_changes' },
        }),
      }),
    );
  }
  approvalSources.register(
    sqlSource({
      key: 'hr_request',
      label: 'HR request',
      slug: 'people.requests',
      hrOnly: true,
      select: `q.id, q.title, initcap(replace(q.kind, '_', ' ')) || ' · ' || q.priority AS detail,
               q.created_at AS "requestedAt", NULL AS "dueDate", NULL AS ref`,
      from: `peo_hr_requests q JOIN peo_employees e ON e.id = q.employee_id AND e.deleted_at IS NULL`,
      where: `q.workspace_id = $1 AND q.status IN ('open', 'waiting') AND q.deleted_at IS NULL`,
      href: () => '/people/requests',
    }),
  );
}

export type ApprovalInbox = {
  items: ApprovalItem[];
  counts: { source: string; label: string; count: number }[];
  total: number;
  /** True when the caller only sees their direct reports (not HR for any source). */
  managerOnly: boolean;
};

/** Everything waiting on the caller's decision across People, newest-due first. */
export class ApprovalsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  async inbox(actor: Actor, workspaceId: string, options: { source?: string; limit?: number } = {}): Promise<ApprovalInbox> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    return this.sql.read(async (tx) => {
      const items: ApprovalItem[] = [];
      const counts: ApprovalInbox['counts'] = [];
      let anyHr = false;
      for (const source of approvalSources.all()) {
        if (options.source && options.source !== source.key) continue;
        const scope = await this.access.scope(tx, actor, workspaceId, source.slug);
        if (!this.canSee(scope, source)) continue;
        anyHr ||= scope.isHr;
        const found = await source.collect(tx, {
          workspaceId,
          managerEmployeeId: scope.isHr ? null : scope.selfEmployeeId,
          selfEmployeeId: scope.privileged ? null : scope.selfEmployeeId,
          limit,
        });
        if (found.length > 0) counts.push({ source: source.key, label: source.label, count: found.length });
        items.push(...found);
      }
      items.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.requestedAt.localeCompare(b.requestedAt));
      return { items: items.slice(0, limit), counts, total: items.length, managerOnly: !anyHr };
    });
  }

  private canSee(scope: PeopleScope, source: ApprovalSource): boolean {
    if (scope.isHr) return true;
    return !source.hrOnly && scope.selfEmployeeId !== null;
  }
}
