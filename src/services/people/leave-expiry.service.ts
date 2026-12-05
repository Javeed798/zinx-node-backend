import type { CreateReminderBody, ListRemindersQuery } from '../../dtos/people/leave.schema.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { LeaveBenefitRepository } from '../../repositories/people/leave-benefit.repository.js';
import { LeaveReportRepository } from '../../repositories/people/leave-report.repository.js';
import type { Actor } from '../../types/actor.js';
import type { LeaveCompOffService } from './leave-compoff.service.js';
import { addDays, diffDays, LeaveAccess, leaveUrl, round2, todayIso, yearOf } from './leave-common.js';
import type { LeaveLedger } from './leave-ledger.js';
import type { PeopleNotifier } from './people-notifier.js';

export type ExpiryRunOptions = {
  asOf?: string;
  /** Remind about anything lapsing within this many days. */
  withinDays?: number;
  actorUserId?: string | null;
};

export type ExpiryRunResult = {
  asOf: string;
  compOffDaysLapsed: number;
  remindersCreated: number;
  employeesNotified: number;
};

/**
 * Expiring-balance reminders. Two things lapse: comp-off credits (after their
 * window) and, at year end, whatever exceeds the carry-forward cap.
 * `runForWorkspace` is safe to call daily; a reminder pings the employee at most
 * once a week.
 */
export class LeaveExpiryService {
  private readonly reports = new LeaveReportRepository();
  private readonly benefits = new LeaveBenefitRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
    private readonly compOffs: LeaveCompOffService,
  ) {}

  async list(actor: Actor, workspaceId: string, query: ListRemindersQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      let employeeId = query.employeeId;
      if (employeeId === undefined && !scope.isHr && !scope.isManager) employeeId = this.access.requireSelf(scope);
      if (employeeId !== undefined) {
        const employee = await this.ledger.config.employee(tx, workspaceId, employeeId);
        if (employee === null) throw new NotFoundError('Employee', employeeId);
        this.access.requireView(scope, employee);
      }
      const items = await this.reports.listReminders(tx, workspaceId, {
        employeeId,
        managerId: employeeId === undefined ? (this.access.teamFilter(scope) ?? undefined) : undefined,
        withinDays: query.withinDays,
      });
      return { items };
    });
  }

  /** HR flags a specific balance as about to lapse and pings the employee. */
  async create(actor: Actor, workspaceId: string, input: CreateReminderBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      const employee = await this.ledger.config.employee(tx, workspaceId, input.employeeId);
      if (employee === null) throw new NotFoundError('Employee', input.employeeId);
      const type = (await this.ledger.config.findType(tx, workspaceId, input.leaveTypeId));
      if (type === null) throw new NotFoundError('Leave type', input.leaveTypeId);
      const saved = await this.reports.upsertReminder(tx, {
        workspaceId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        expiryDate: input.expiryDate,
        daysAtRisk: input.daysAtRisk,
        source: 'manual',
        createdBy: actor.userId,
      });
      if (employee.userId !== null) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'leave.expiring',
          title: 'Leave about to expire',
          body: `${input.daysAtRisk} day(s) of ${type.name} expire on ${input.expiryDate}.`,
          actionUrl: leaveUrl(scope),
          actorId: actor.userId,
        });
        await this.reports.markNotified(tx, saved.id);
      }
      return { id: saved.id };
    });
  }

  async run(actor: Actor, workspaceId: string, withinDays: number) {
    await this.sql.read(async (tx) => this.access.requireHr(await this.access.scope(tx, actor, workspaceId)));
    return this.runForWorkspace(workspaceId, { withinDays, actorUserId: actor.userId });
  }

  /** Entry point for the HR scheduler: one workspace. */
  async runForWorkspace(workspaceId: string, options: ExpiryRunOptions = {}): Promise<ExpiryRunResult> {
    return this.sql.run((tx) => this.runInTransaction(tx, workspaceId, options));
  }

  /** Entry point for the HR scheduler: every workspace that has employees. */
  async runForAllWorkspaces(options: ExpiryRunOptions = {}) {
    const ids = await this.sql.read((tx) => this.ledger.config.workspaceIds(tx));
    const results: { workspaceId: string; result?: ExpiryRunResult; error?: string }[] = [];
    for (const workspaceId of ids) {
      try {
        results.push({ workspaceId, result: await this.runForWorkspace(workspaceId, options) });
      } catch (error) {
        results.push({ workspaceId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }

  private async runInTransaction(tx: SqlExecutor, workspaceId: string, options: ExpiryRunOptions): Promise<ExpiryRunResult> {
    const asOf = options.asOf ?? todayIso();
    const withinDays = options.withinDays ?? 60;
    const year = yearOf(asOf);
    const result: ExpiryRunResult = { asOf, compOffDaysLapsed: 0, remindersCreated: 0, employeesNotified: 0 };
    const organizationId = await this.organizationOf(tx, workspaceId);
    const url = leaveUrl({ organizationId, workspaceId });

    result.compOffDaysLapsed = await this.compOffs.expireCredits(tx, workspaceId, asOf);

    const context = await this.ledger.context(tx, workspaceId);
    const employees = new Map(
      (await this.ledger.config.accruableEmployees(tx, workspaceId)).map((employee) => [employee.id, employee]),
    );
    const typeById = new Map(context.types.map((type) => [type.id, type]));

    const remind = async (
      employeeId: string,
      leaveTypeId: string,
      expiryDate: string,
      daysAtRisk: number,
      source: 'year_end' | 'comp_off',
    ) => {
      const employee = employees.get(employeeId);
      const type = typeById.get(leaveTypeId);
      if (employee === undefined || type === undefined || daysAtRisk <= 0) return;
      const saved = await this.reports.upsertReminder(tx, {
        workspaceId,
        employeeId,
        leaveTypeId,
        expiryDate,
        daysAtRisk,
        source,
        createdBy: options.actorUserId ?? null,
      });
      result.remindersCreated += 1;
      if (saved.notify && employee.userId !== null) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'leave.expiring',
          title: 'Leave about to expire',
          body: `${daysAtRisk} day(s) of ${type.name} expire on ${expiryDate}. Plan your time off.`,
          actionUrl: url,
        });
        await this.reports.markNotified(tx, saved.id);
        result.employeesNotified += 1;
      }
    };

    // Year end: only what exceeds the carry-forward cap lapses.
    const yearEnd = `${year}-12-31`;
    if (diffDays(asOf, yearEnd) <= withinDays) {
      for (const balance of await this.reports.openBalances(tx, workspaceId, year)) {
        const employee = employees.get(balance.employeeId);
        const type = typeById.get(balance.leaveTypeId);
        if (employee === undefined || type === undefined) continue;
        const rule = this.ledger.rule(context, type, employee);
        const kept = rule.carryforwardAllowed
          ? Math.min(balance.available, rule.carryforwardLimit ?? balance.available)
          : 0;
        await remind(balance.employeeId, balance.leaveTypeId, yearEnd, round2(balance.available - kept), 'year_end');
      }
    }

    // Comp-off credits closing their window soon.
    const grouped = new Map<string, { employeeId: string; leaveTypeId: string; expiresOn: string; days: number }>();
    for (const credit of await this.benefits.expiringCompOffs(tx, workspaceId, asOf, addDays(asOf, withinDays))) {
      const key = `${credit.employeeId}|${credit.leaveTypeId}|${credit.expiresOn}`;
      const entry = grouped.get(key) ?? { ...credit, days: 0 };
      entry.days += credit.daysLeft;
      grouped.set(key, entry);
    }
    for (const entry of grouped.values()) {
      await remind(entry.employeeId, entry.leaveTypeId, entry.expiresOn, round2(entry.days), 'comp_off');
    }
    return result;
  }

  private async organizationOf(tx: SqlExecutor, workspaceId: string): Promise<string> {
    const rows = await tx.query<{ organizationId: string }>(
      `SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`,
      [workspaceId],
    );
    const row = rows[0];
    if (row === undefined) throw new NotFoundError('Workspace', workspaceId);
    return row.organizationId;
  }
}
