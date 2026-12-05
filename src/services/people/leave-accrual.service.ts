import type { ListAccrualsQuery, ManualAccrualBody, RunAccrualBody } from '../../dtos/people/leave.schema.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { LeaveAccrualRepository } from '../../repositories/people/leave-accrual.repository.js';
import type { Frequency } from '../../repositories/people/leave-config.repository.js';
import type { Actor } from '../../types/actor.js';
import {
  accrualAmount,
  accrualPeriod,
  LeaveAccess,
  leaveUrl,
  round2,
  todayIso,
  yearOf,
} from './leave-common.js';
import type { LeaveLedger } from './leave-ledger.js';
import type { PeopleNotifier } from './people-notifier.js';

export type AccrualFrequency = Exclude<Frequency, 'none'>;

export type AccrualRunOptions = {
  /** Omit to run every frequency (monthly, quarterly and yearly). */
  frequency?: AccrualFrequency;
  /** Any date inside the period to credit; defaults to today. */
  asOf?: string;
  triggeredBy: 'manual' | 'scheduler';
  actorUserId?: string | null;
};

export type AccrualRunResult = {
  frequency: AccrualFrequency;
  periodKey: string;
  runId: string | null;
  employeesProcessed: number;
  creditsCreated: number;
  daysCredited: number;
};

/**
 * Scheduled accruals. `runForWorkspace` is idempotent per employee, leave type
 * and period (a unique index backs it), so a scheduler can call it daily.
 */
export class LeaveAccrualService {
  private readonly accruals = new LeaveAccrualRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
  ) {}

  /** Entry point for the HR scheduler: one workspace. */
  async runForWorkspace(workspaceId: string, options: AccrualRunOptions) {
    return this.sql.run((tx) => this.runInTransaction(tx, workspaceId, options));
  }

  /** Entry point for the HR scheduler: every workspace that has employees. */
  async runForAllWorkspaces(options: Omit<AccrualRunOptions, 'triggeredBy'> = {}) {
    const ids = await this.sql.read((tx) => this.ledger.config.workspaceIds(tx));
    const results: { workspaceId: string; runs?: AccrualRunResult[]; error?: string }[] = [];
    for (const workspaceId of ids) {
      try {
        const done = await this.runForWorkspace(workspaceId, { ...options, triggeredBy: 'scheduler' });
        results.push({ workspaceId, runs: done.runs });
      } catch (error) {
        results.push({ workspaceId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }

  async run(actor: Actor, workspaceId: string, input: RunAccrualBody) {
    await this.sql.read(async (tx) => this.access.requireHr(await this.access.scope(tx, actor, workspaceId)));
    return this.runForWorkspace(workspaceId, {
      frequency: input.frequency,
      asOf: input.asOf,
      triggeredBy: 'manual',
      actorUserId: actor.userId,
    });
  }

  private async runInTransaction(tx: SqlExecutor, workspaceId: string, options: AccrualRunOptions) {
    const asOf = options.asOf ?? todayIso();
    const year = yearOf(asOf);
    const context = await this.ledger.context(tx, workspaceId);
    const employees = await this.ledger.config.accruableEmployees(tx, workspaceId);
    const accruing = context.types.filter((type) => type.isActive && type.isPaid && !type.isCompOff);

    // Opening entitlements first so every active person has a row for the year.
    for (const employee of employees) await this.ledger.ensureAll(tx, context, employee, year);

    const frequencies: AccrualFrequency[] = options.frequency ? [options.frequency] : ['monthly', 'quarterly', 'yearly'];
    const runs: AccrualRunResult[] = [];
    for (const frequency of frequencies) {
      const period = accrualPeriod(frequency, asOf);
      const runId = await this.accruals.createRun(tx, {
        workspaceId,
        frequency,
        periodKey: period.key,
        triggeredBy: options.triggeredBy,
        startedBy: options.actorUserId ?? null,
      });
      let processed = 0;
      let credits = 0;
      let days = 0;
      for (const employee of employees) {
        let touched = false;
        for (const type of accruing) {
          const rule = this.ledger.rule(context, type, employee);
          if (rule.accrualFrequency !== frequency) continue;
          let amount = accrualAmount(rule, employee, period);
          if (amount <= 0) continue;
          const balance = await this.ledger.balances.find(tx, employee.id, type.id, year);
          if (balance === null) continue;
          if (rule.maxBalance !== null) amount = Math.min(amount, round2(rule.maxBalance - balance.available));
          amount = round2(amount);
          if (amount <= 0) continue;
          const accrualId = await this.accruals.insertAccrual(tx, {
            workspaceId,
            runId,
            employeeId: employee.id,
            leaveTypeId: type.id,
            policyId: rule.policyId,
            days: amount,
            accrualDate: asOf,
            periodKey: period.key,
            description: `${frequency} accrual ${period.key}`,
            createdBy: options.actorUserId ?? null,
          });
          if (accrualId === null) continue; // already credited for this period
          await this.ledger.move(tx, {
            workspaceId,
            employeeId: employee.id,
            leaveTypeId: type.id,
            year,
            entryType: 'accrual',
            delta: { allocated: amount },
            referenceType: 'leave_accrual',
            referenceId: accrualId,
            note: `${type.name} ${frequency} accrual ${period.key}`,
            actorUserId: options.actorUserId ?? null,
          });
          touched = true;
          credits += 1;
          days += amount;
        }
        if (touched) {
          processed += 1;
          await this.ledger.sync(tx, employee.id, year);
        }
      }
      await this.accruals.finishRun(tx, runId, { employees: processed, credits, days: round2(days) });
      runs.push({
        frequency,
        periodKey: period.key,
        runId: credits === 0 ? null : runId,
        employeesProcessed: processed,
        creditsCreated: credits,
        daysCredited: round2(days),
      });
    }
    return { asOf, runs };
  }

  /** HR grants extra days outside the schedule (the source's manual accrual endpoint). */
  async grant(actor: Actor, workspaceId: string, input: ManualAccrualBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      const employee = await this.ledger.config.employee(tx, workspaceId, input.employeeId);
      if (employee === null) throw new NotFoundError('Employee', input.employeeId);
      const context = await this.ledger.context(tx, workspaceId);
      const type = context.types.find((entry) => entry.id === input.leaveTypeId && entry.isActive);
      if (type === undefined) throw new NotFoundError('Leave type', input.leaveTypeId);
      if (!type.isPaid) throw new DomainError('LEAVE_TYPE_UNTRACKED', 'Unpaid leave has no balance to credit');
      if (input.policyId && (await this.ledger.config.findPolicy(tx, workspaceId, input.policyId)) === null) {
        throw new NotFoundError('Leave policy', input.policyId);
      }
      const today = todayIso();
      const year = yearOf(today);
      await this.ledger.ensure(tx, context, employee, type, year);
      const accrualId = await this.accruals.insertAccrual(tx, {
        workspaceId,
        runId: null,
        employeeId: employee.id,
        leaveTypeId: type.id,
        policyId: input.policyId ?? null,
        days: input.days,
        accrualDate: today,
        periodKey: null,
        description: input.description ?? 'Manual credit',
        createdBy: actor.userId,
      });
      await this.ledger.move(tx, {
        workspaceId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        year,
        entryType: 'accrual',
        delta: { allocated: input.days },
        referenceType: 'leave_accrual',
        referenceId: accrualId,
        note: input.description ?? 'Manual credit',
        actorUserId: actor.userId,
      });
      await this.ledger.sync(tx, employee.id, year);
      if (employee.userId !== null) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'leave.accrued',
          title: 'Leave credited',
          body: `${input.days} day(s) of ${type.name} were added to your balance.`,
          actionUrl: leaveUrl(scope),
          actorId: actor.userId,
        });
      }
      return { id: accrualId, employeeId: employee.id, leaveTypeId: type.id, days: input.days, accrualDate: today };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListAccrualsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      let employeeId = query.employeeId;
      if (employeeId === undefined && !scope.isHr && !scope.isManager) employeeId = this.access.requireSelf(scope);
      if (employeeId !== undefined) {
        const employee = await this.ledger.config.employee(tx, workspaceId, employeeId);
        if (employee === null) throw new NotFoundError('Employee', employeeId);
        this.access.requireView(scope, employee);
      }
      const found = await this.accruals.listAccruals(
        tx,
        workspaceId,
        {
          employeeId,
          leaveTypeId: query.leaveTypeId,
          year: query.year,
          managerId: employeeId === undefined ? (this.access.teamFilter(scope) ?? undefined) : undefined,
        },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async runs(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      return { items: await this.accruals.listRuns(tx, workspaceId) };
    });
  }
}
