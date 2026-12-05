import type { DecisionBody } from '../../../dtos/people/time/attendance.schema.js';
import type { SwapBody, SwapListQuery } from '../../../dtos/people/time/shift.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { AttendanceSettingsRepository } from '../../../repositories/people/time/attendance-settings.repository.js';
import { ShiftRepository } from '../../../repositories/people/time/shift.repository.js';
import { ShiftSwapRepository, type SwapRow } from '../../../repositories/people/time/shift-swap.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleNotifier } from '../people-notifier.js';
import type { PeopleScope } from '../people-access.js';
import { addDays, daysBetween, localDate } from './time-clock.js';
import { SHIFTS_SLUG, type TimeAccess } from './time-access.js';

const MAX_AHEAD_DAYS = 90;

/** Shift-swap requests: employees ask to work a different shift on a date; managers/HR decide. */
export class ShiftSwapService {
  private readonly swaps = new ShiftSwapRepository();
  private readonly shifts = new ShiftRepository();
  private readonly settings = new AttendanceSettingsRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  async list(actor: Actor, workspaceId: string, query: SwapListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      let ids: readonly string[] | null;
      if (query.view === 'review') {
        await this.access.requireManagerOrHr(tx, scope);
        ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      } else {
        ids = [this.access.access.requireSelf(scope)];
      }
      const narrowed = this.access.narrow(ids, query.employeeId);
      const found = await this.swaps.list(
        tx,
        workspaceId,
        { ids: narrowed.ids, status: query.status, employeeId: narrowed.employeeId },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async create(actor: Actor, workspaceId: string, body: SwapBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      const employee = await this.access.actingFor(tx, scope, body.employeeId);
      const settings = await this.settings.get(tx, workspaceId);
      const today = localDate(new Date(), settings.timezone);
      if (body.swapDate < today) throw new DomainError('SWAP_IN_PAST', 'Swap requests must be for today or later');
      if (daysBetween(today, body.swapDate) > MAX_AHEAD_DAYS) {
        throw new DomainError('SWAP_TOO_FAR', `Swap requests can be at most ${MAX_AHEAD_DAYS} days ahead`);
      }
      const shift = await this.shifts.find(tx, workspaceId, body.shiftId);
      if (shift === null) throw new NotFoundError('Shift', body.shiftId);
      if (await this.swaps.hasPending(tx, employee.id, body.swapDate)) {
        throw new ConflictError('SWAP_ALREADY_PENDING', 'You already have a pending swap request for that day');
      }
      let approver = null;
      if (body.approverId) {
        approver = await this.access.employees.find(tx, workspaceId, body.approverId);
        if (approver === null) throw new NotFoundError('Approver', body.approverId);
        if (approver.id === employee.id) throw new DomainError('SWAP_SELF_APPROVER', 'You cannot approve your own swap');
      }

      const id = await this.swaps.insert(tx, {
        workspaceId,
        requesterId: employee.id,
        approverId: approver?.id ?? null,
        shiftId: shift.id,
        swapDate: body.swapDate,
        reason: body.reason ?? null,
      });

      const recipients = new Set(await this.access.reviewerUsers(tx, this.notifier, workspaceId, employee, SHIFTS_SLUG));
      if (approver?.userId) recipients.add(approver.userId);
      await this.notifier.notifyMany(tx, [...recipients], {
        workspaceId,
        kind: 'shift.swap_requested',
        title: 'Shift swap requested',
        body: `${employee.name} asked to work ${shift.name} on ${body.swapDate}.`,
        actionUrl: this.access.url(scope, 'shifts'),
        actorId: actor.userId,
      });
      return { swap: await this.swaps.find(tx, workspaceId, id) };
    });
  }

  async approve(actor: Actor, workspaceId: string, id: string, body: DecisionBody) {
    return this.decide(actor, workspaceId, id, 'approved', body);
  }

  async reject(actor: Actor, workspaceId: string, id: string, body: DecisionBody) {
    return this.decide(actor, workspaceId, id, 'rejected', body);
  }

  private async decide(actor: Actor, workspaceId: string, id: string, status: 'approved' | 'rejected', body: DecisionBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      const swap = await this.loadPending(tx, scope, id);
      const requester = await this.access.employeeOrThrow(tx, scope, swap.requesterId);
      const isDesignated = swap.approverId !== null && swap.approverId === scope.selfEmployeeId && swap.requesterId !== scope.selfEmployeeId;
      if (!isDesignated) this.access.requireReviewer(scope, requester);

      if (!(await this.swaps.decide(tx, id, status, actor.userId, body.note ?? null))) {
        throw new ConflictError('ALREADY_DECIDED', 'This request was already decided');
      }
      if (status === 'approved') {
        await this.shifts.clearAssignments(tx, [swap.requesterId], swap.swapDate, swap.swapDate, 'swap');
        await this.shifts.insertAssignment(tx, {
          workspaceId,
          employeeId: swap.requesterId,
          shiftId: swap.shiftId,
          startDate: swap.swapDate,
          endDate: swap.swapDate,
          source: 'swap',
          createdBy: actor.userId,
        });
      }
      if (requester.userId) {
        await this.notifier.notify(tx, {
          userId: requester.userId,
          workspaceId,
          kind: `shift.swap_${status}`,
          title: status === 'approved' ? 'Shift swap approved' : 'Shift swap rejected',
          body:
            status === 'approved'
              ? `You are on ${swap.shiftName} on ${swap.swapDate}.`
              : `Your swap request for ${swap.swapDate} was rejected${body.note ? `: ${body.note}` : '.'}`,
          actionUrl: this.access.url(scope, 'shifts'),
          actorId: actor.userId,
        });
      }
      return { swap: await this.swaps.find(tx, workspaceId, id) };
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, SHIFTS_SLUG);
      const swap = await this.loadPending(tx, scope, id);
      if (swap.requesterId !== scope.selfEmployeeId && !scope.isHr) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the requester can cancel this');
      }
      await this.swaps.decide(tx, id, 'cancelled', actor.userId, null);
      return { swap: await this.swaps.find(tx, workspaceId, id) };
    });
  }

  private async loadPending(tx: SqlExecutor, scope: PeopleScope, id: string): Promise<SwapRow> {
    const swap = await this.swaps.find(tx, scope.workspaceId, id);
    if (swap === null) throw new NotFoundError('Shift swap', id);
    if (swap.status !== 'pending') throw new ConflictError('ALREADY_DECIDED', `This request is already ${swap.status}`);
    return swap;
  }
}

export { addDays };
