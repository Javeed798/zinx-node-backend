import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { PeopleNotifier } from './people-notifier.js';
import { todayIso } from './workflow-common.js';

export type ExitStatus = 'terminated' | 'inactive';

export type ExitContext = {
  workspaceId: string;
  organizationId: string | null;
  employeeId: string;
  employeeName: string;
  /** The leaver's login, when they have one. */
  userId: string | null;
  /** The leaver's manager (direct reports, projects and tasks move to them). */
  managerId: string | null;
  managerUserId: string | null;
  leaveDate: string;
  status: ExitStatus;
  actorUserId: string;
  workflowId: string | null;
};

/** One line of the exit report: what a step did, and anything HR still has to do by hand. */
export type ExitLine = { step: string; done: number; summary: string; followUp?: string | null };

export type ExitReport = {
  employeeId: string;
  leaveDate: string;
  status: ExitStatus;
  appliedAt: string;
  lines: ExitLine[];
  followUps: string[];
};

/**
 * A module that holds something the leaver owns (leave requests, shifts, team seats, ...)
 * and releases it when they leave. Steps run in one transaction, in registration order.
 * Returning null means "nothing to do".
 */
export type ExitParticipant = {
  readonly name: string;
  onExit(tx: SqlExecutor, ctx: ExitContext): Promise<ExitLine | null>;
};

class ExitParticipantRegistry {
  private readonly participants: ExitParticipant[] = [];

  register(participant: ExitParticipant): void {
    if (!this.participants.some((p) => p.name === participant.name)) this.participants.push(participant);
  }

  list(): readonly ExitParticipant[] {
    return this.participants;
  }
}

export const exitParticipants = new ExitParticipantRegistry();

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Applies an employee's departure everywhere they are linked: status, manager chain,
 * workspace access, teams, projects, tasks, contracts, benefits (plus registered
 * participants such as leave and shifts). Idempotent: re-running finds nothing left to do.
 */
export class EmployeeExitService {
  private readonly core: readonly ExitParticipant[];

  constructor(
    private readonly sql: UnitOfWork,
    private readonly notifier: PeopleNotifier,
  ) {
    this.core = coreSteps(notifier);
  }

  /**
   * Records the exit on the process. A last working day in the past (or today) is applied now;
   * a future one is applied by `applyDue` on that day. Returns the report when applied now.
   */
  async schedule(
    tx: SqlExecutor,
    input: { workspaceId: string; workflowId: string; employeeId: string; leaveDate: string; status: ExitStatus; actorUserId: string },
  ): Promise<ExitReport | null> {
    const [current] = await tx.query<{ appliedAt: Date | null; leaveDate: string | null; status: string | null; report: ExitReport | null }>(
      `SELECT exit_applied_at AS "appliedAt", to_char(last_working_day, 'YYYY-MM-DD') AS "leaveDate", exit_status AS status, exit_report AS report
         FROM peo_workflows WHERE id = $1`,
      [input.workflowId],
    );
    // Already applied as asked (e.g. HR completes twice): keep the original report.
    if (current?.appliedAt && current.leaveDate === input.leaveDate && current.status === input.status) return current.report;
    await tx.query(
      `UPDATE peo_workflows SET exit_status = $2, last_working_day = $3, exit_applied_at = NULL, updated_at = now() WHERE id = $1`,
      [input.workflowId, input.status, input.leaveDate],
    );
    await tx.query(
      `UPDATE peo_employees SET leave_date = $3, updated_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [input.employeeId, input.workspaceId, input.leaveDate],
    );
    if (input.leaveDate > todayIso()) return null;
    return this.apply(tx, { ...input });
  }

  /** Undo a scheduled (not yet applied) exit, e.g. when the process is reopened or cancelled. */
  async unschedule(tx: SqlExecutor, workflowId: string): Promise<void> {
    await tx.query(`UPDATE peo_workflows SET exit_status = NULL WHERE id = $1 AND exit_applied_at IS NULL`, [workflowId]);
  }

  /** Daily pass: exits whose last working day has arrived. */
  async applyDue(limit = 200): Promise<number> {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string; employeeId: string; leaveDate: string; status: ExitStatus; actor: string }>(
        `SELECT w.id, w.workspace_id AS "workspaceId", w.employee_id AS "employeeId",
                to_char(w.last_working_day, 'YYYY-MM-DD') AS "leaveDate", w.exit_status AS status, w.started_by AS actor
           FROM peo_workflows w
          WHERE w.kind = 'offboarding' AND w.status = 'completed' AND w.deleted_at IS NULL
            AND w.exit_status IS NOT NULL AND w.exit_applied_at IS NULL AND w.last_working_day <= current_date
          ORDER BY w.last_working_day
          LIMIT $1`,
        [limit],
      ),
    );
    let applied = 0;
    for (const row of due) {
      await this.sql.run((tx) =>
        this.apply(tx, {
          workspaceId: row.workspaceId,
          workflowId: row.id,
          employeeId: row.employeeId,
          leaveDate: row.leaveDate,
          status: row.status,
          actorUserId: row.actor,
        }),
      );
      applied += 1;
    }
    return applied;
  }

  /** Apply an exit right now (also used when HR sets someone's status to terminated by hand). */
  async apply(
    tx: SqlExecutor,
    input: { workspaceId: string; workflowId: string | null; employeeId: string; leaveDate: string; status: ExitStatus; actorUserId: string },
  ): Promise<ExitReport> {
    const people = await tx.query<{
      name: string; userId: string | null; managerId: string | null; managerUserId: string | null; organizationId: string | null;
    }>(
      `SELECT concat_ws(' ', e.first_name, e.last_name) AS name, e.user_id AS "userId", e.manager_id AS "managerId",
              m.user_id AS "managerUserId", ws.organization_id AS "organizationId"
         FROM peo_employees e
         JOIN core_workspaces ws ON ws.id = e.workspace_id
         LEFT JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL AND m.status NOT IN ('terminated', 'inactive')
        WHERE e.id = $1 AND e.workspace_id = $2 AND e.deleted_at IS NULL
        FOR UPDATE OF e`,
      [input.employeeId, input.workspaceId],
    );
    const person = people[0];
    if (!person) throw new Error(`Employee ${input.employeeId} not found for exit`);
    const ctx: ExitContext = {
      workspaceId: input.workspaceId,
      organizationId: person.organizationId,
      employeeId: input.employeeId,
      employeeName: person.name,
      userId: person.userId,
      managerId: person.managerId,
      managerUserId: person.managerUserId,
      leaveDate: input.leaveDate,
      status: input.status,
      actorUserId: input.actorUserId,
      workflowId: input.workflowId,
    };

    await tx.query(
      `UPDATE peo_employees SET status = $3, leave_date = $4, updated_at = now() WHERE id = $1 AND workspace_id = $2`,
      [ctx.employeeId, ctx.workspaceId, ctx.status, ctx.leaveDate],
    );

    const lines: ExitLine[] = [];
    for (const step of [...this.core, ...exitParticipants.list()]) {
      const line = await step.onExit(tx, ctx);
      if (line) lines.push(line);
    }
    const report: ExitReport = {
      employeeId: ctx.employeeId,
      leaveDate: ctx.leaveDate,
      status: ctx.status,
      appliedAt: new Date().toISOString(),
      lines,
      followUps: lines.map((line) => line.followUp).filter((text): text is string => Boolean(text)),
    };
    if (ctx.workflowId) {
      await tx.query(
        `UPDATE peo_workflows SET exit_status = $2, exit_applied_at = now(), exit_report = $3::jsonb, updated_at = now() WHERE id = $1`,
        [ctx.workflowId, ctx.status, JSON.stringify(report)],
      );
    }
    await this.announce(tx, ctx, report);
    return report;
  }

  private async announce(tx: SqlExecutor, ctx: ExitContext, report: ExitReport): Promise<void> {
    const did = report.lines.filter((line) => line.done > 0).map((line) => line.summary);
    const body = [
      `${ctx.employeeName} left on ${ctx.leaveDate}.`,
      did.length ? did.join(' ') : 'Nothing else was linked to them.',
      report.followUps.length ? `Still to do: ${report.followUps.join(' ')}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const recipients = new Set(await this.notifier.hrRecipients(tx, ctx.workspaceId, 'people.offboarding'));
    if (ctx.managerUserId) recipients.add(ctx.managerUserId);
    if (ctx.userId) recipients.delete(ctx.userId);
    await this.notifier.notifyMany(tx, [...recipients], {
      workspaceId: ctx.workspaceId,
      kind: 'offboarding.exit_applied',
      title: `${ctx.employeeName} has left`,
      body: body.slice(0, 1900),
      actionUrl: ctx.organizationId ? `/org/${ctx.organizationId}/w/${ctx.workspaceId}/people/employees/${ctx.employeeId}` : null,
      metadata: { employeeId: ctx.employeeId, workflowId: ctx.workflowId },
      actorId: ctx.actorUserId,
    });
  }
}

// --- Built-in steps (People core + Work) -----------------------------------

const directReports: ExitParticipant = {
  name: 'people.direct-reports',
  async onExit(tx, ctx) {
    const rows = await tx.query<{ id: string }>(
      `UPDATE peo_employees SET manager_id = $3, updated_at = now()
        WHERE workspace_id = $1 AND manager_id = $2 AND deleted_at IS NULL AND id <> $2
        RETURNING id`,
      [ctx.workspaceId, ctx.employeeId, ctx.managerId],
    );
    if (rows.length === 0) return null;
    return {
      step: 'direct_reports',
      done: rows.length,
      summary: ctx.managerId
        ? `${plural(rows.length, 'direct report')} now report to their former manager's manager.`
        : `${plural(rows.length, 'direct report')} no longer have a manager.`,
      followUp: ctx.managerId ? null : `Assign a manager to ${plural(rows.length, 'former direct report')}.`,
    };
  },
};

const contracts: ExitParticipant = {
  name: 'people.contracts',
  async onExit(tx, ctx) {
    const rows = await tx.query<{ id: string }>(
      `UPDATE peo_contracts
          SET status = 'terminated', end_date = LEAST(COALESCE(end_date, $3::date), $3::date), updated_at = now()
        WHERE workspace_id = $1 AND employee_id = $2 AND status IN ('draft', 'active') AND deleted_at IS NULL
        RETURNING id`,
      [ctx.workspaceId, ctx.employeeId, ctx.leaveDate],
    );
    return rows.length ? { step: 'contracts', done: rows.length, summary: `${plural(rows.length, 'contract')} ended.` } : null;
  },
};

const benefits: ExitParticipant = {
  name: 'people.benefits',
  async onExit(tx, ctx) {
    const rows = await tx.query<{ id: string }>(
      `UPDATE peo_benefit_enrollments SET status = 'terminated', updated_at = now()
        WHERE workspace_id = $1 AND employee_id = $2 AND status IN ('pending', 'active') AND deleted_at IS NULL
        RETURNING id`,
      [ctx.workspaceId, ctx.employeeId],
    );
    return rows.length ? { step: 'benefits', done: rows.length, summary: `${plural(rows.length, 'benefit enrolment')} ended.` } : null;
  },
};

const settlement: ExitParticipant = {
  name: 'people.final-settlement',
  async onExit(tx, ctx) {
    const [counts] = await tx.query<{ expenses: number; assets: number }>(
      `SELECT (SELECT count(*)::int FROM peo_expenses
                WHERE workspace_id = $1 AND employee_id = $2 AND status IN ('submitted', 'approved') AND deleted_at IS NULL) AS expenses,
              (SELECT count(*)::int FROM peo_assets
                WHERE workspace_id = $1 AND assigned_to = $2 AND status = 'assigned' AND deleted_at IS NULL) AS assets`,
      [ctx.workspaceId, ctx.employeeId],
    );
    const followUps = ['Include them in the final settlement on the next payroll run.'];
    if (counts && counts.expenses > 0) followUps.push(`Settle ${plural(counts.expenses, 'open expense claim')}.`);
    if (counts && counts.assets > 0) followUps.push(`Recover ${plural(counts.assets, 'asset')} still assigned to them.`);
    return { step: 'final_settlement', done: 0, summary: 'Final settlement flagged for payroll.', followUp: followUps.join(' ') };
  },
};

/** Removes the leaver from the workspace; their login is disabled once they belong nowhere else. */
const workspaceAccess: ExitParticipant = {
  name: 'core.workspace-access',
  async onExit(tx, ctx) {
    if (!ctx.userId) return null;
    const [membership] = await tx.query<{ role: string; admins: number }>(
      `SELECT m.role,
              (SELECT count(*)::int FROM core_members a
                WHERE a.workspace_id = m.workspace_id AND a.role = 'admin' AND a.deleted_at IS NULL) AS admins
         FROM core_members m
        WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.deleted_at IS NULL`,
      [ctx.workspaceId, ctx.userId],
    );
    if (!membership) return disableIfOrphaned(tx, ctx.userId, 0);
    if (membership.role === 'admin' && membership.admins <= 1) {
      return {
        step: 'access',
        done: 0,
        summary: 'Workspace access was kept because they are the only workspace admin.',
        followUp: 'Make someone else a workspace admin, then remove their access.',
      };
    }
    await tx.query(
      `UPDATE core_members SET deleted_at = now(), updated_at = now(), version = version + 1
        WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [ctx.workspaceId, ctx.userId],
    );
    return disableIfOrphaned(tx, ctx.userId, 1);
  },
};

async function disableIfOrphaned(tx: SqlExecutor, userId: string, removed: number): Promise<ExitLine | null> {
  const others = await tx.query(`SELECT 1 AS x FROM core_members WHERE user_id = $1 AND deleted_at IS NULL LIMIT 1`, [userId]);
  let disabled = false;
  if (others.length === 0) {
    const rows = await tx.query(
      `UPDATE core_users SET login_enabled = false, updated_at = now() WHERE id = $1 AND login_enabled RETURNING id`,
      [userId],
    );
    await tx.query(`UPDATE core_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    disabled = rows.length > 0;
  }
  if (!removed && !disabled) return null;
  return {
    step: 'access',
    done: removed + (disabled ? 1 : 0),
    summary: disabled
      ? 'Workspace access removed and sign-in disabled.'
      : 'Workspace access removed (their account stays active for other workspaces).',
  };
}

const teams: ExitParticipant = {
  name: 'work.teams',
  async onExit(tx, ctx) {
    if (!ctx.userId) return null;
    const rows = await tx.query<{ teamId: string; role: string }>(
      `DELETE FROM wrk_team_members tm
        USING wrk_teams t
        WHERE tm.team_id = t.id AND t.workspace_id = $1 AND tm.user_id = $2
        RETURNING tm.team_id AS "teamId", tm.role`,
      [ctx.workspaceId, ctx.userId],
    );
    if (rows.length === 0) return null;
    const leaderless = await tx.query<{ id: string }>(
      `SELECT t.id FROM wrk_teams t
        WHERE t.id = ANY($1::uuid[]) AND t.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM wrk_team_members m WHERE m.team_id = t.id AND m.role IN ('lead', 'manager'))`,
      [rows.filter((row) => row.role !== 'member').map((row) => row.teamId)],
    );
    return {
      step: 'teams',
      done: rows.length,
      summary: `Removed from ${plural(rows.length, 'team')}.`,
      followUp: leaderless.length ? `Pick a new lead for ${plural(leaderless.length, 'team')}.` : null,
    };
  },
};

/** Project ownership moves to the manager (or whoever applied the exit); open tasks are unassigned. */
const projectsStep = (notifier: PeopleNotifier): ExitParticipant => ({
  name: 'work.projects',
  async onExit(tx, ctx) {
    if (!ctx.userId) return null;
    const heir = await heirFor(tx, ctx);
    const owned = await tx.query<{ id: string; name: string }>(
      `UPDATE prj_projects SET owner_user_id = $3, updated_at = now()
        WHERE workspace_id = $1 AND owner_user_id = $2 AND deleted_at IS NULL
        RETURNING id, name`,
      [ctx.workspaceId, ctx.userId, heir],
    );
    for (const project of owned) {
      await tx.query(
        `INSERT INTO prj_members (project_id, user_id, role) VALUES ($1, $2, 'owner')
           ON CONFLICT (project_id, user_id) DO UPDATE SET role = 'owner'`,
        [project.id, heir],
      );
    }
    const left = await tx.query<{ projectId: string }>(
      `DELETE FROM prj_members pm
        USING prj_projects p
        WHERE pm.project_id = p.id AND p.workspace_id = $1 AND pm.user_id = $2
        RETURNING pm.project_id AS "projectId"`,
      [ctx.workspaceId, ctx.userId],
    );
    const tasks = await tx.query<{ id: string; projectId: string }>(
      `UPDATE prj_tasks t SET assignee_id = NULL, updated_at = now()
         FROM prj_projects p
        WHERE t.project_id = p.id AND p.workspace_id = $1 AND t.assignee_id = $2
          AND t.completed_at IS NULL AND t.deleted_at IS NULL
        RETURNING t.id, t.project_id AS "projectId"`,
      [ctx.workspaceId, ctx.userId],
    );
    if (owned.length + left.length + tasks.length === 0) return null;

    const perProject = new Map<string, number>();
    for (const task of tasks) perProject.set(task.projectId, (perProject.get(task.projectId) ?? 0) + 1);
    if (perProject.size > 0) {
      const owners = await tx.query<{ id: string; ownerUserId: string; name: string }>(
        `SELECT id, owner_user_id AS "ownerUserId", name FROM prj_projects WHERE id = ANY($1::uuid[])`,
        [[...perProject.keys()]],
      );
      for (const project of owners) {
        if (project.ownerUserId === ctx.actorUserId) continue;
        await notifier.notify(tx, {
          userId: project.ownerUserId,
          workspaceId: ctx.workspaceId,
          kind: 'work.tasks_unassigned',
          title: `${plural(perProject.get(project.id) ?? 0, 'task')} need a new assignee`,
          body: `${ctx.employeeName} has left, so their open tasks in ${project.name} are unassigned.`,
          actionUrl: ctx.organizationId ? `/org/${ctx.organizationId}/w/${ctx.workspaceId}/work/projects/${project.id}/tasks` : null,
          metadata: { projectId: project.id, employeeId: ctx.employeeId },
          actorId: ctx.actorUserId,
        });
      }
    }
    const parts = [];
    if (left.length) parts.push(`Removed from ${plural(left.length, 'project')}.`);
    if (owned.length) parts.push(`Ownership of ${plural(owned.length, 'project')} handed over.`);
    if (tasks.length) parts.push(`${plural(tasks.length, 'open task')} unassigned.`);
    return {
      step: 'projects',
      done: owned.length + left.length + tasks.length,
      summary: parts.join(' '),
      followUp: tasks.length ? `Reassign ${plural(tasks.length, 'open task')} (project owners were notified).` : null,
    };
  },
});

async function heirFor(tx: SqlExecutor, ctx: ExitContext): Promise<string> {
  if (ctx.managerUserId) {
    const member = await tx.query(
      `SELECT 1 AS x FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL LIMIT 1`,
      [ctx.workspaceId, ctx.managerUserId],
    );
    if (member.length) return ctx.managerUserId;
  }
  return ctx.actorUserId;
}

const coreSteps = (notifier: PeopleNotifier): readonly ExitParticipant[] => [
  directReports,
  contracts,
  benefits,
  teams,
  projectsStep(notifier),
  settlement,
  workspaceAccess,
];
