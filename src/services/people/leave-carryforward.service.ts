import type { ListByStatusQuery, RequestCarryforwardBody } from '../../dtos/people/leave.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { LeaveAccrualRepository, type CarryforwardRow } from '../../repositories/people/leave-accrual.repository.js';
import type { LeaveEmployee, LeaveTypeRow } from '../../repositories/people/leave-config.repository.js';
import type { Actor } from '../../types/actor.js';
import { LEAVE_SLUG, LeaveAccess, leaveUrl, round2, yearOf, todayIso, type LeaveScope } from './leave-common.js';
import type { LeaveContext, LeaveLedger } from './leave-ledger.js';
import type { PeopleNotifier } from './people-notifier.js';

/**
 * Year-end carry-forward. Cap per employee/type = min(policy limit, unused days).
 * Employees request, their manager or HR approves; HR can also run it in bulk.
 */
export class LeaveCarryforwardService {
  private readonly repo = new LeaveAccrualRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
  ) {}

  async list(actor: Actor, workspaceId: string, query: ListByStatusQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const filter = { status: query.status, year: query.year, employeeId: query.employeeId, managerId: undefined as string | undefined };
      if (query.scope === 'mine') {
        filter.employeeId = this.access.requireSelf(scope);
      } else if (!scope.isHr) {
        // "all" for a manager means their team.
        if (!scope.isManager || scope.selfEmployeeId === null) return pageOf([], 0, page);
        filter.managerId = scope.selfEmployeeId;
      }
      const found = await this.repo.listCarryforwards(tx, workspaceId, filter, page);
      return pageOf(found.items.map((row) => this.decorate(scope, row)), found.total, page);
    });
  }

  async request(actor: Actor, workspaceId: string, input: RequestCarryforwardBody) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const employee = await this.target(tx, scope, input.employeeId);
      const context = await this.ledger.context(tx, workspaceId);
      const type = this.carryableType(context, input.leaveTypeId);
      this.assertYear(input.fromYear);
      await this.assertNoOpen(tx, employee.id, type.id, input.fromYear);
      const limit = await this.maxDays(tx, context, employee, type, input.fromYear);
      if (input.days > limit + 1e-9) {
        throw new DomainError('CARRYFORWARD_LIMIT', `At most ${round2(limit)} day(s) of ${type.name} can be carried forward`, { limit });
      }
      const created = await this.repo.insertCarryforward(tx, {
        workspaceId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        fromYear: input.fromYear,
        days: input.days,
        status: 'pending',
        isAutomatic: false,
        note: input.note ?? null,
        requestedBy: actor.userId,
        decidedBy: null,
      });
      const approvers =
        employee.managerUserId !== null
          ? [employee.managerUserId]
          : await this.notifier.hrRecipients(tx, workspaceId, LEAVE_SLUG);
      await this.notifier.notifyMany(tx, approvers, {
        workspaceId,
        kind: 'leave.carryforward.requested',
        title: 'Carry-forward request',
        body: `${employee.name} asked to carry ${input.days} day(s) of ${type.name} into ${input.fromYear + 1}.`,
        actionUrl: leaveUrl(scope),
        actorId: actor.userId,
      });
      return created;
    });
    return this.one(actor, workspaceId, id);
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.pending(tx, workspaceId, id);
      this.access.requireDecider(scope, { id: row.employeeId, managerId: row.managerId });
      const employee = await this.employeeOf(tx, workspaceId, row.employeeId);
      const context = await this.ledger.context(tx, workspaceId);
      const type = context.types.find((entry) => entry.id === row.leaveTypeId);
      if (type === undefined) throw new NotFoundError('Leave type', row.leaveTypeId);
      // Re-check against today's numbers: the balance may have moved since the request.
      const limit = await this.maxDays(tx, context, employee, type, row.fromYear);
      if (row.requestedDays > limit + 1e-9) {
        throw new DomainError('CARRYFORWARD_LIMIT', `Only ${round2(limit)} day(s) can be carried forward now`, { limit });
      }
      await this.apply(tx, context, employee, type, row.fromYear, row.requestedDays, row.id, actor.userId);
      await this.repo.decideCarryforward(tx, id, 'approved', actor.userId, row.requestedDays, null);
      await this.tell(tx, scope, employee, row, 'approved', actor.userId);
    });
    return this.one(actor, workspaceId, id);
  }

  async reject(actor: Actor, workspaceId: string, id: string, reason?: string | null) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.pending(tx, workspaceId, id);
      this.access.requireDecider(scope, { id: row.employeeId, managerId: row.managerId });
      await this.repo.decideCarryforward(tx, id, 'rejected', actor.userId, 0, reason ?? null);
      await this.tell(tx, scope, await this.employeeOf(tx, workspaceId, row.employeeId), row, 'rejected', actor.userId);
    });
    return this.one(actor, workspaceId, id);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.pending(tx, workspaceId, id);
      if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only cancel your own request');
      }
      await this.repo.cancelCarryforward(tx, id);
    });
    return this.one(actor, workspaceId, id);
  }

  /** HR bulk run at year end: carry the capped unused balance for everyone eligible. */
  async runBulk(actor: Actor, workspaceId: string, fromYear: number) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      this.assertYear(fromYear);
      const context = await this.ledger.context(tx, workspaceId);
      const employees = await this.ledger.config.accruableEmployees(tx, workspaceId);
      let created = 0;
      let totalDays = 0;
      for (const employee of employees) {
        for (const type of context.types) {
          if (!type.isActive || !type.isPaid || type.isCompOff) continue;
          if (!this.ledger.rule(context, type, employee).carryforwardAllowed) continue;
          if ((await this.repo.openCarryforward(tx, employee.id, type.id, fromYear)) !== null) continue;
          const days = round2(await this.maxDays(tx, context, employee, type, fromYear));
          if (days <= 0) continue;
          const id = await this.repo.insertCarryforward(tx, {
            workspaceId,
            employeeId: employee.id,
            leaveTypeId: type.id,
            fromYear,
            days,
            status: 'approved',
            isAutomatic: true,
            note: 'Year-end bulk carry-forward',
            requestedBy: actor.userId,
            decidedBy: actor.userId,
          });
          await this.apply(tx, context, employee, type, fromYear, days, id, actor.userId);
          created += 1;
          totalDays += days;
        }
      }
      return { fromYear, toYear: fromYear + 1, created, daysCarried: round2(totalDays) };
    });
  }

  // -- internals -----------------------------------------------------------

  /** Moves the days out of `fromYear` and into the following year. */
  private async apply(
    tx: SqlExecutor,
    context: LeaveContext,
    employee: LeaveEmployee,
    type: LeaveTypeRow,
    fromYear: number,
    days: number,
    carryforwardId: string,
    actorUserId: string,
  ): Promise<void> {
    await this.ledger.ensure(tx, context, employee, type, fromYear);
    await this.ledger.move(tx, {
      workspaceId: employee.workspaceId,
      employeeId: employee.id,
      leaveTypeId: type.id,
      year: fromYear,
      entryType: 'carry_out',
      delta: { carriedOut: days },
      referenceType: 'leave_carryforward',
      referenceId: carryforwardId,
      note: `Carried into ${fromYear + 1}`,
      actorUserId,
    });
    await this.ledger.ensure(tx, context, employee, type, fromYear + 1);
    await this.ledger.move(tx, {
      workspaceId: employee.workspaceId,
      employeeId: employee.id,
      leaveTypeId: type.id,
      year: fromYear + 1,
      entryType: 'carry_in',
      delta: { allocated: days },
      referenceType: 'leave_carryforward',
      referenceId: carryforwardId,
      note: `Carried from ${fromYear}`,
      actorUserId,
    });
    await this.ledger.sync(tx, employee.id, fromYear);
    await this.ledger.sync(tx, employee.id, fromYear + 1);
  }

  /** min(carry-forward limit, unused days) for this employee/type/year. */
  private async maxDays(
    tx: SqlExecutor,
    context: LeaveContext,
    employee: LeaveEmployee,
    type: LeaveTypeRow,
    fromYear: number,
  ): Promise<number> {
    const rule = this.ledger.rule(context, type, employee);
    if (!rule.carryforwardAllowed) return 0;
    const balance = await this.ledger.balances.find(tx, employee.id, type.id, fromYear);
    const unused = Math.max(balance?.available ?? 0, 0);
    return rule.carryforwardLimit === null ? unused : Math.min(unused, rule.carryforwardLimit);
  }

  private carryableType(context: LeaveContext, id: string): LeaveTypeRow {
    const type = context.types.find((entry) => entry.id === id && entry.isActive);
    if (type === undefined) throw new NotFoundError('Leave type', id);
    if (!type.isPaid || type.isCompOff) {
      throw new DomainError('CARRYFORWARD_NOT_ALLOWED', `${type.name} cannot be carried forward`);
    }
    return type;
  }

  private assertYear(fromYear: number): void {
    if (fromYear > yearOf(todayIso())) {
      throw new DomainError('CARRYFORWARD_FUTURE_YEAR', 'You can only carry forward from the current or an earlier year');
    }
  }

  private async assertNoOpen(tx: SqlExecutor, employeeId: string, typeId: string, fromYear: number): Promise<void> {
    const open = await this.repo.openCarryforward(tx, employeeId, typeId, fromYear);
    if (open !== null) {
      throw new ConflictError('CARRYFORWARD_EXISTS', `A ${open.status} carry-forward already exists for that year`);
    }
  }

  private async pending(tx: SqlExecutor, workspaceId: string, id: string): Promise<CarryforwardRow> {
    const row = await this.repo.findCarryforward(tx, workspaceId, id, true);
    if (row === null) throw new NotFoundError('Carry-forward', id);
    if (row.status !== 'pending') throw new ConflictError('CARRYFORWARD_NOT_PENDING', `This request is already ${row.status}`);
    return row;
  }

  private async one(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.repo.findCarryforward(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Carry-forward', id);
      this.access.requireView(scope, { id: row.employeeId, managerId: row.managerId });
      return this.decorate(scope, row);
    });
  }

  private decorate(scope: LeaveScope, row: CarryforwardRow) {
    const self = scope.selfEmployeeId;
    const own = self !== null && self === row.employeeId;
    const canDecide = row.status === 'pending' && (scope.isHr || row.managerId === self) && (!own || scope.privileged);
    return { ...row, canDecide, canCancel: row.status === 'pending' && (own || scope.isHr) };
  }

  private async target(tx: SqlExecutor, scope: LeaveScope, employeeId: string | undefined): Promise<LeaveEmployee> {
    let id: string;
    if (employeeId !== undefined && employeeId !== scope.selfEmployeeId) {
      this.access.requireHr(scope, 'Only HR can file this for someone else');
      id = employeeId;
    } else {
      id = this.access.requireSelf(scope);
    }
    return this.employeeOf(tx, scope.workspaceId, id);
  }

  private async employeeOf(tx: SqlExecutor, workspaceId: string, id: string): Promise<LeaveEmployee> {
    const employee = await this.ledger.config.employee(tx, workspaceId, id);
    if (employee === null) throw new NotFoundError('Employee', id);
    return employee;
  }

  private async tell(
    tx: SqlExecutor,
    scope: LeaveScope,
    employee: LeaveEmployee,
    row: CarryforwardRow,
    outcome: 'approved' | 'rejected',
    actorUserId: string,
  ): Promise<void> {
    if (employee.userId === null) return;
    await this.notifier.notify(tx, {
      userId: employee.userId,
      workspaceId: scope.workspaceId,
      kind: `leave.carryforward.${outcome}`,
      title: `Carry-forward ${outcome}`,
      body: `Your carry-forward of ${row.requestedDays} day(s) of ${row.leaveTypeName} was ${outcome}.`,
      actionUrl: leaveUrl(scope),
      actorId: actorUserId,
    });
  }
}
