import type { ApproveCompOffBody, RequestCompOffBody } from '../../dtos/people/leave.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { LeaveBenefitRepository, type CompOffRow } from '../../repositories/people/leave-benefit.repository.js';
import type { Actor } from '../../types/actor.js';
import { addDays, diffDays, LEAVE_SLUG, LeaveAccess, leaveUrl, round2, todayIso, yearOf, type LeaveScope } from './leave-common.js';
import type { LeaveLedger } from './leave-ledger.js';
import type { PeopleNotifier } from './people-notifier.js';

/** How far back an employee may claim compensation for extra work. */
const CLAIM_WINDOW_DAYS = 90;

/**
 * Compensatory off. Extra work is claimed here; approval credits days to the
 * balance of the workspace's comp-off leave type, and unused credits lapse after
 * the type's `comp_off_expiry_days` (see `expireCredits`, run by the scheduler).
 * Taking the day off is an ordinary leave request against that type.
 */
export class LeaveCompOffService {
  private readonly repo = new LeaveBenefitRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
  ) {}

  async list(
    actor: Actor,
    workspaceId: string,
    query: { scope: 'mine' | 'all'; status?: string; employeeId?: string },
    page: PageQuery,
  ) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const filter = { status: query.status, employeeId: query.employeeId, managerId: undefined as string | undefined };
      if (query.scope === 'mine') {
        filter.employeeId = this.access.requireSelf(scope);
      } else if (!scope.isHr) {
        if (!scope.isManager || scope.selfEmployeeId === null) return pageOf([], 0, page);
        filter.managerId = scope.selfEmployeeId;
      }
      const found = await this.repo.listCompOffs(tx, workspaceId, filter, page);
      return pageOf(found.items.map((row) => this.decorate(scope, row)), found.total, page);
    });
  }

  async request(actor: Actor, workspaceId: string, input: RequestCompOffBody) {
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
      const type = await this.ledger.config.compOffType(tx, workspaceId);
      if (type === null) {
        throw new DomainError('COMP_OFF_NOT_CONFIGURED', 'HR has not set up a compensatory-off leave type yet');
      }
      const today = todayIso();
      if (input.workedDate > today) throw new DomainError('COMP_OFF_FUTURE', 'The worked date cannot be in the future');
      if (diffDays(input.workedDate, today) > CLAIM_WINDOW_DAYS) {
        throw new DomainError('COMP_OFF_TOO_OLD', `Claims must be filed within ${CLAIM_WINDOW_DAYS} days of the work`);
      }
      if (await this.repo.workedDateTaken(tx, employeeId, input.workedDate)) {
        throw new ConflictError('COMP_OFF_EXISTS', 'You already claimed compensation for that date');
      }
      const created = await this.repo.insertCompOff(tx, {
        workspaceId,
        employeeId,
        leaveTypeId: type.id,
        workedDate: input.workedDate,
        days: input.days,
        reason: input.reason ?? null,
        createdBy: actor.userId,
      });
      const approvers =
        employee.managerUserId !== null
          ? [employee.managerUserId]
          : await this.notifier.hrRecipients(tx, workspaceId, LEAVE_SLUG);
      await this.notifier.notifyMany(tx, approvers, {
        workspaceId,
        kind: 'leave.compoff.requested',
        title: 'Compensatory-off claim',
        body: `${employee.name} claimed ${input.days} day(s) for work on ${input.workedDate}.`,
        actionUrl: leaveUrl(scope),
        actorId: actor.userId,
      });
      return created;
    });
    return this.one(actor, workspaceId, id);
  }

  async approve(actor: Actor, workspaceId: string, id: string, input: ApproveCompOffBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.pending(tx, workspaceId, id);
      this.access.requireDecider(scope, { id: row.employeeId, managerId: row.managerId });
      const context = await this.ledger.context(tx, workspaceId);
      const type = context.types.find((entry) => entry.id === row.leaveTypeId);
      const employee = await this.ledger.config.employee(tx, workspaceId, row.employeeId);
      if (type === undefined || employee === null) throw new NotFoundError('Leave type', row.leaveTypeId);

      const days = input.days ?? row.requestedDays;
      const today = todayIso();
      const expiresOn = input.expiresOn ?? addDays(row.workedDate, type.compOffExpiryDays);
      if (expiresOn < today) {
        throw new DomainError('COMP_OFF_EXPIRED', 'This compensation window has already closed');
      }
      const year = yearOf(today);
      await this.ledger.ensure(tx, context, employee, type, year);
      await this.ledger.move(tx, {
        workspaceId,
        employeeId: row.employeeId,
        leaveTypeId: type.id,
        year,
        entryType: 'comp_off',
        delta: { allocated: days },
        referenceType: 'leave_comp_off',
        referenceId: id,
        note: `Worked ${row.workedDate}; valid until ${expiresOn}`,
        actorUserId: actor.userId,
      });
      await this.repo.decideCompOff(tx, id, 'approved', actor.userId, {
        daysCredited: days,
        expiresOn,
        note: input.comment ?? null,
      });
      await this.ledger.sync(tx, row.employeeId, year);
      await this.tell(tx, scope, row, 'approved', actor.userId, `${days} day(s) credited, valid until ${expiresOn}.`);
    });
    return this.one(actor, workspaceId, id);
  }

  async reject(actor: Actor, workspaceId: string, id: string, reason: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.pending(tx, workspaceId, id);
      this.access.requireDecider(scope, { id: row.employeeId, managerId: row.managerId });
      await this.repo.decideCompOff(tx, id, 'rejected', actor.userId, { note: reason });
      await this.tell(tx, scope, row, 'rejected', actor.userId, reason);
    });
    return this.one(actor, workspaceId, id);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.pending(tx, workspaceId, id);
      if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only cancel your own claim');
      }
      await this.repo.decideCompOff(tx, id, 'cancelled', actor.userId, {});
    });
    return this.one(actor, workspaceId, id);
  }

  /**
   * Lapses unused comp-off days whose window has closed (oldest credit first).
   * Called by the expiry scheduler, inside its transaction.
   */
  async expireCredits(tx: SqlExecutor, workspaceId: string, asOf: string): Promise<number> {
    const credits = await this.repo.expirableCompOffs(tx, workspaceId, asOf);
    let lapsed = 0;
    for (const credit of credits) {
      const left = round2(credit.daysCredited - credit.expiredDays);
      const year = credit.decidedAt ? credit.decidedAt.getUTCFullYear() : yearOf(asOf);
      const balance = await this.ledger.balances.find(tx, credit.employeeId, credit.leaveTypeId, year, true);
      const expire = round2(Math.min(left, Math.max(balance?.available ?? 0, 0)));
      if (expire > 0) {
        await this.ledger.move(tx, {
          workspaceId,
          employeeId: credit.employeeId,
          leaveTypeId: credit.leaveTypeId,
          year,
          entryType: 'expiry',
          delta: { expired: expire },
          referenceType: 'leave_comp_off',
          referenceId: credit.id,
          note: `Comp-off for ${credit.workedDate} expired`,
        });
        await this.ledger.sync(tx, credit.employeeId, year);
        lapsed += expire;
      }
      // Whatever remained of this credit is settled (used up or lapsed) either way.
      await this.repo.addExpired(tx, credit.id, left);
    }
    return lapsed;
  }

  // -- internals -----------------------------------------------------------

  private async pending(tx: SqlExecutor, workspaceId: string, id: string): Promise<CompOffRow> {
    const row = await this.repo.findCompOff(tx, workspaceId, id, true);
    if (row === null) throw new NotFoundError('Comp-off claim', id);
    if (row.status !== 'pending') throw new ConflictError('COMP_OFF_NOT_PENDING', `This claim is already ${row.status}`);
    return row;
  }

  private async one(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.repo.findCompOff(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Comp-off claim', id);
      this.access.requireView(scope, { id: row.employeeId, managerId: row.managerId });
      return this.decorate(scope, row);
    });
  }

  private decorate(scope: LeaveScope, row: CompOffRow) {
    const self = scope.selfEmployeeId;
    const own = self !== null && self === row.employeeId;
    const canDecide = row.status === 'pending' && (scope.isHr || row.managerId === self) && (!own || scope.privileged);
    return { ...row, canDecide, canCancel: row.status === 'pending' && (own || scope.isHr) };
  }

  private async tell(
    tx: SqlExecutor,
    scope: LeaveScope,
    row: CompOffRow,
    outcome: 'approved' | 'rejected',
    actorUserId: string,
    detail: string,
  ): Promise<void> {
    if (row.employeeUserId === null) return;
    await this.notifier.notify(tx, {
      userId: row.employeeUserId,
      workspaceId: row.workspaceId,
      kind: `leave.compoff.${outcome}`,
      title: `Comp-off claim ${outcome}`,
      body: `Your claim for ${row.workedDate} was ${outcome}. ${detail}`,
      actionUrl: leaveUrl(scope),
      actorId: actorUserId,
    });
  }
}
