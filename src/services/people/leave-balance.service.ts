import type { AdjustBalanceBody, BalancesQuery, LedgerQuery } from '../../dtos/people/leave.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleNotifier } from './people-notifier.js';
import { LeaveAccess, leaveUrl, round2 } from './leave-common.js';
import type { LeaveLedger } from './leave-ledger.js';

/** Balance reads (self / team / HR), the movement ledger, and HR adjustments. */
export class LeaveBalanceService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
  ) {}

  /** The caller's own balances for a year (creates missing rows on first view). */
  async mine(actor: Actor, workspaceId: string, year = new Date().getUTCFullYear()) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const employeeId = this.access.requireSelf(scope);
      return this.forEmployee(tx, scope.workspaceId, employeeId, year);
    });
  }

  async forEmployeeId(actor: Actor, workspaceId: string, employeeId: string, year = new Date().getUTCFullYear()) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const employee = await this.ledger.config.employee(tx, workspaceId, employeeId);
      if (employee === null) throw new NotFoundError('Employee', employeeId);
      this.access.requireView(scope, employee);
      return this.forEmployee(tx, workspaceId, employeeId, year);
    });
  }

  private async forEmployee(
    tx: SqlExecutor,
    workspaceId: string,
    employeeId: string,
    year: number,
  ) {
    const employee = await this.ledger.config.employee(tx, workspaceId, employeeId);
    if (employee === null) throw new NotFoundError('Employee', employeeId);
    if (employee.status === 'active' || employee.status === 'on_leave') {
      const context = await this.ledger.context(tx, workspaceId);
      await this.ledger.ensureAll(tx, context, employee, year);
    }
    const items = await this.ledger.balances.forEmployee(tx, employeeId, year);
    return { employeeId, employeeName: employee.name, year, items };
  }

  /** HR sees everyone; managers see their direct reports. */
  async list(actor: Actor, workspaceId: string, query: BalancesQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      if (!scope.isHr && !scope.isManager) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR and managers can view team balances');
      }
      const found = await this.ledger.balances.list(
        tx,
        workspaceId,
        {
          year: query.year ?? new Date().getUTCFullYear(),
          employeeId: query.employeeId,
          leaveTypeId: query.leaveTypeId,
          departmentId: query.departmentId,
          search: query.search,
          managerId: this.access.teamFilter(scope) ?? undefined,
        },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async statement(actor: Actor, workspaceId: string, query: LedgerQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      let employeeId = query.employeeId;
      if (employeeId === undefined && !scope.isHr && !scope.isManager) {
        employeeId = this.access.requireSelf(scope);
      }
      if (employeeId !== undefined) {
        const employee = await this.ledger.config.employee(tx, workspaceId, employeeId);
        if (employee === null) throw new NotFoundError('Employee', employeeId);
        this.access.requireView(scope, employee);
      }
      const found = await this.ledger.balances.ledger(
        tx,
        workspaceId,
        {
          year: query.year ?? new Date().getUTCFullYear(),
          employeeId,
          leaveTypeId: query.leaveTypeId,
          managerId: employeeId === undefined ? (this.access.teamFilter(scope) ?? undefined) : undefined,
        },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  /** HR correction: positive adds days, negative removes them. Always leaves a ledger row. */
  async adjust(actor: Actor, workspaceId: string, input: AdjustBalanceBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      const year = input.year ?? new Date().getUTCFullYear();
      const employee = await this.ledger.config.employee(tx, workspaceId, input.employeeId);
      if (employee === null) throw new NotFoundError('Employee', input.employeeId);
      const context = await this.ledger.context(tx, workspaceId);
      const type = context.types.find((entry) => entry.id === input.leaveTypeId);
      if (type === undefined) throw new NotFoundError('Leave type', input.leaveTypeId);
      if (!type.isPaid) throw new DomainError('LEAVE_TYPE_UNTRACKED', 'Unpaid leave has no balance to adjust');

      const row = await this.ledger.ensure(tx, context, employee, type, year);
      if (round2(row.available + input.days) < 0) {
        throw new DomainError('BALANCE_BELOW_ZERO', 'That adjustment would take the balance below zero', {
          available: row.available,
        });
      }
      await this.ledger.move(tx, {
        workspaceId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        year,
        entryType: 'adjustment',
        delta: { allocated: input.days },
        referenceType: 'adjustment',
        note: input.note,
        actorUserId: actor.userId,
      });
      await this.ledger.sync(tx, employee.id, year);
      if (employee.userId !== null) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'leave.adjusted',
          title: 'Leave balance adjusted',
          body: `${input.days > 0 ? '+' : ''}${input.days} day(s) of ${type.name}: ${input.note}`,
          actionUrl: leaveUrl(scope),
          actorId: actor.userId,
        });
      }
      return (await this.ledger.balances.find(tx, employee.id, type.id, year))!;
    });
  }
}
