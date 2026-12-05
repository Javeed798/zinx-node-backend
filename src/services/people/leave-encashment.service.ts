import type {
  ListByStatusQuery,
  RequestEncashmentBody,
} from '../../dtos/people/leave.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { LeaveBenefitRepository, type EncashmentRow } from '../../repositories/people/leave-benefit.repository.js';
import type { Actor } from '../../types/actor.js';
import { LEAVE_SLUG, LeaveAccess, leaveUrl, round2, todayIso, yearOf, type LeaveScope } from './leave-common.js';
import type { LeaveLedger } from './leave-ledger.js';
import type { PeopleNotifier } from './people-notifier.js';

/** Days in the month used to turn a monthly salary into a daily rate (as in the source). */
const DAYS_PER_MONTH = 30;

/**
 * Leave encashment. Requested days are held on the balance (`pending`) until HR
 * decides: approve converts them to `encashed`, reject/cancel gives them back.
 */
export class LeaveEncashmentService {
  private readonly repo = new LeaveBenefitRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
  ) {}

  async list(actor: Actor, workspaceId: string, query: ListByStatusQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const filter = { status: query.status, year: query.year, employeeId: query.employeeId };
      if (query.scope === 'mine') filter.employeeId = this.access.requireSelf(scope);
      else this.access.requireHr(scope);
      const found = await this.repo.listEncashments(tx, workspaceId, filter, page);
      return pageOf(found.items.map((row) => this.decorate(scope, row)), found.total, page);
    });
  }

  async request(actor: Actor, workspaceId: string, input: RequestEncashmentBody) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      let employeeId: string;
      if (input.employeeId !== undefined && input.employeeId !== scope.selfEmployeeId) {
        this.access.requireHr(scope, 'Only HR can file this for someone else');
        employeeId = input.employeeId;
      } else {
        employeeId = this.access.requireSelf(scope);
      }
      const employee = await this.ledger.config.employee(tx, workspaceId, employeeId);
      if (employee === null) throw new NotFoundError('Employee', employeeId);
      if (employee.status !== 'active' && employee.status !== 'on_leave') {
        throw new DomainError('EMPLOYEE_NOT_ACTIVE', 'Encashment is only available to active employees');
      }
      const context = await this.ledger.context(tx, workspaceId);
      const type = context.types.find((entry) => entry.id === input.leaveTypeId && entry.isActive);
      if (type === undefined) throw new NotFoundError('Leave type', input.leaveTypeId);
      if (!type.isPaid || type.isCompOff || !this.ledger.rule(context, type, employee).encashmentAllowed) {
        throw new DomainError('ENCASHMENT_NOT_ALLOWED', `${type.name} cannot be encashed`);
      }
      const year = input.year ?? yearOf(todayIso());
      const balance = await this.ledger.ensure(tx, context, employee, type, year);
      if (input.days > balance.available + 1e-9) {
        throw new DomainError('INSUFFICIENT_BALANCE', `Only ${round2(balance.available)} day(s) of ${type.name} are available`, {
          available: balance.available,
        });
      }
      const amount =
        employee.salary !== null ? round2((employee.salary / DAYS_PER_MONTH) * input.days) : null;
      const created = await this.repo.insertEncashment(tx, {
        workspaceId,
        employeeId,
        leaveTypeId: type.id,
        year,
        days: input.days,
        amount,
        currency: employee.currency,
        note: input.note ?? null,
        createdBy: actor.userId,
      });
      await this.ledger.move(tx, {
        workspaceId,
        employeeId,
        leaveTypeId: type.id,
        year,
        entryType: 'encashment_reserved',
        delta: { pending: input.days },
        referenceType: 'leave_encashment',
        referenceId: created,
        actorUserId: actor.userId,
      });
      await this.ledger.sync(tx, employeeId, year);
      await this.notifier.notifyMany(tx, await this.notifier.hrRecipients(tx, workspaceId, LEAVE_SLUG), {
        workspaceId,
        kind: 'leave.encashment.requested',
        title: 'Leave encashment request',
        body: `${employee.name} asked to encash ${input.days} day(s) of ${type.name}.`,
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
      this.access.requireHr(scope);
      const row = await this.lock(tx, workspaceId, id, ['pending']);
      this.assertNotSelf(scope, row);
      await this.ledger.move(tx, {
        workspaceId,
        employeeId: row.employeeId,
        leaveTypeId: row.leaveTypeId,
        year: row.year,
        entryType: 'encashment_reserved',
        delta: { pending: -row.days, encashed: row.days },
        referenceType: 'leave_encashment',
        referenceId: id,
        note: 'Encashment approved',
        actorUserId: actor.userId,
      });
      await this.repo.setEncashmentStatus(tx, id, 'approved', actor.userId);
      await this.ledger.sync(tx, row.employeeId, row.year);
      await this.tell(tx, scope, row, 'approved', actor.userId);
    });
    return this.one(actor, workspaceId, id);
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      const row = await this.lock(tx, workspaceId, id, ['pending']);
      this.assertNotSelf(scope, row);
      await this.release(tx, row, actor.userId, 'Encashment rejected');
      await this.repo.setEncashmentStatus(tx, id, 'rejected', actor.userId);
      await this.tell(tx, scope, row, 'rejected', actor.userId);
    });
    return this.one(actor, workspaceId, id);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.lock(tx, workspaceId, id, ['pending']);
      if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only cancel your own request');
      }
      await this.release(tx, row, actor.userId, 'Encashment cancelled');
      await this.repo.setEncashmentStatus(tx, id, 'cancelled', actor.userId);
    });
    return this.one(actor, workspaceId, id);
  }

  /** Records that the money went out. The balance was already settled at approval. */
  async markPaid(actor: Actor, workspaceId: string, id: string, paymentRef: string | undefined) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      const row = await this.lock(tx, workspaceId, id, ['approved']);
      await this.repo.setEncashmentStatus(tx, id, 'paid', actor.userId, { paymentRef: paymentRef ?? null });
      await this.ledger.balances.appendLedger(tx, {
        workspaceId,
        employeeId: row.employeeId,
        leaveTypeId: row.leaveTypeId,
        year: row.year,
        entryType: 'encashment_paid',
        delta: 0,
        balanceAfter: (await this.ledger.balances.find(tx, row.employeeId, row.leaveTypeId, row.year))?.available ?? 0,
        referenceType: 'leave_encashment',
        referenceId: id,
        note: paymentRef ? `Paid (ref ${paymentRef})` : 'Paid',
        actorUserId: actor.userId,
      });
      await this.tell(tx, scope, row, 'paid', actor.userId);
    });
    return this.one(actor, workspaceId, id);
  }

  // -- internals -----------------------------------------------------------

  private async release(tx: SqlExecutor, row: EncashmentRow, actorUserId: string, note: string): Promise<void> {
    await this.ledger.move(tx, {
      workspaceId: row.workspaceId,
      employeeId: row.employeeId,
      leaveTypeId: row.leaveTypeId,
      year: row.year,
      entryType: 'encashment_released',
      delta: { pending: -row.days },
      referenceType: 'leave_encashment',
      referenceId: row.id,
      note,
      actorUserId,
    });
    await this.ledger.sync(tx, row.employeeId, row.year);
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string, allowed: string[]): Promise<EncashmentRow> {
    const row = await this.repo.findEncashment(tx, workspaceId, id, true);
    if (row === null) throw new NotFoundError('Encashment', id);
    if (!allowed.includes(row.status)) {
      throw new ConflictError('ENCASHMENT_STATE', `This encashment is ${row.status}`);
    }
    return row;
  }

  private assertNotSelf(scope: LeaveScope, row: EncashmentRow): void {
    if (scope.selfEmployeeId === row.employeeId && !scope.privileged) {
      throw new AuthorizationError('LEAVE_SELF_APPROVAL', 'You cannot decide your own encashment');
    }
  }

  private async one(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.repo.findEncashment(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Encashment', id);
      this.access.requireView(scope, { id: row.employeeId, managerId: null });
      return this.decorate(scope, row);
    });
  }

  private decorate(scope: LeaveScope, row: EncashmentRow) {
    const own = scope.selfEmployeeId === row.employeeId;
    const canDecide = scope.isHr && (!own || scope.privileged);
    return {
      ...row,
      canApprove: canDecide && row.status === 'pending',
      canPay: scope.isHr && row.status === 'approved',
      canCancel: row.status === 'pending' && (own || scope.isHr),
    };
  }

  private async tell(
    tx: SqlExecutor,
    scope: LeaveScope,
    row: EncashmentRow,
    outcome: 'approved' | 'rejected' | 'paid',
    actorUserId: string,
  ): Promise<void> {
    if (row.employeeUserId === null) return;
    await this.notifier.notify(tx, {
      userId: row.employeeUserId,
      workspaceId: row.workspaceId,
      kind: `leave.encashment.${outcome}`,
      title: `Encashment ${outcome}`,
      body: `Your encashment of ${row.days} day(s) of ${row.leaveTypeName} was ${outcome}.`,
      actionUrl: leaveUrl(scope),
      actorId: actorUserId,
    });
  }
}
