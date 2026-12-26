import type {
  CreateOvertimeBody,
  OvertimeDecisionBody,
  OvertimeListQuery,
  OvertimeSummaryQuery,
  ThresholdBody,
} from '../../../dtos/people/time/overtime.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { OvertimeRepository } from '../../../repositories/people/time/overtime.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleNotifier } from '../people-notifier.js';
import { addDays } from './time-clock.js';
import { OVERTIME_SLUG, type TimeAccess } from './time-access.js';

/** Overtime requests after the daily threshold is exceeded. */
export class OvertimeService {
  private readonly overtime = new OvertimeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  async list(actor: Actor, workspaceId: string, query: OvertimeListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      let ids: readonly string[] | null;
      if (query.view === 'review') {
        await this.access.requireManagerOrHr(tx, scope);
        ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      } else {
        ids = [this.access.access.requireSelf(scope)];
      }
      const narrowed = this.access.narrow(ids, query.employeeId);
      const found = await this.overtime.list(
        tx,
        workspaceId,
        {
          ids: narrowed.ids,
          status: query.status,
          employeeId: narrowed.employeeId,
          from: query.from,
          to: query.to,
        },
        page,
      );
      return { ...pageOf(found.items, found.total, page), stats: found.stats };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      const row = await this.overtime.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Overtime request', id);
      this.access.assertVisible(await this.access.visibleIds(tx, scope), row.employeeId);
      return { request: row };
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateOvertimeBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      const employee = await this.access.actingFor(tx, scope, body.employeeId);
      if (await this.overtime.liveRequestExists(tx, employee.id, body.date)) {
        throw new ConflictError('OVERTIME_EXISTS', 'There is already a pending or approved request for that day');
      }
      const id = await this.overtime.insert(tx, {
        workspaceId,
        employeeId: employee.id,
        workDate: body.date,
        minutes: body.minutes,
        reason: body.reason,
        requestedBy: actor.userId,
      });
      const reviewers = await this.access.reviewerUsers(tx, this.notifier, workspaceId, employee, OVERTIME_SLUG);
      await this.notifier.notifyMany(tx, reviewers, {
        workspaceId,
        kind: 'overtime.requested',
        title: 'Overtime request',
        body: `${employee.name} requested ${body.minutes} minutes for ${body.date}.`,
        actionUrl: this.access.url(scope, 'overtime'),
        actorId: actor.userId,
      });
      return { request: await this.overtime.find(tx, workspaceId, id) };
    });
  }

  async approve(actor: Actor, workspaceId: string, id: string, body: OvertimeDecisionBody) {
    return this.decide(actor, workspaceId, id, 'approved', body.approvedMinutes ?? null, body.note ?? null);
  }

  async reject(actor: Actor, workspaceId: string, id: string, body: OvertimeDecisionBody) {
    return this.decide(actor, workspaceId, id, 'rejected', null, body.note ?? null);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.decide(actor, workspaceId, id, 'cancelled', null, null);
  }

  private async decide(
    actor: Actor,
    workspaceId: string,
    id: string,
    status: 'approved' | 'rejected' | 'cancelled',
    approvedMinutes: number | null,
    note: string | null,
  ) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      const row = await this.overtime.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Overtime request', id);
      const employee = await this.access.employeeOrThrow(tx, scope, row.employeeId);
      if (status === 'cancelled') {
        if (row.employeeId !== scope.selfEmployeeId && !scope.isHr) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only cancel your own request');
        }
      } else {
        this.access.requireReviewer(scope, employee);
      }
      if (!(await this.overtime.decide(tx, id, status, actor.userId, approvedMinutes, note))) {
        throw new ConflictError('ALREADY_DECIDED', 'This request was already decided');
      }
      if (employee.userId && status !== 'cancelled') {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: `overtime.${status}`,
          title: status === 'approved' ? 'Overtime approved' : 'Overtime rejected',
          body:
            status === 'approved'
              ? `Your overtime for ${row.workDate} was approved.`
              : `Your overtime for ${row.workDate} was rejected${note ? `: ${note}` : '.'}`,
          actionUrl: this.access.url(scope, 'overtime'),
          actorId: actor.userId,
        });
      }
      return { request: await this.overtime.find(tx, workspaceId, id) };
    });
  }

  async summary(actor: Actor, workspaceId: string, query: OvertimeSummaryQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      await this.access.requireManagerOrHr(tx, scope);
      const ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      const to = query.to ?? new Date().toISOString().slice(0, 10);
      const from = query.from ?? addDays(to, -30);
      const items = await this.overtime.summary(tx, workspaceId, ids, from, to);
      return { from, to, items };
    });
  }

  async alerts(actor: Actor, workspaceId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      const ids = await this.access.visibleIds(tx, scope);
      const found = await this.overtime.alerts(tx, workspaceId, ids, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async setThreshold(actor: Actor, workspaceId: string, employeeId: string, body: ThresholdBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, OVERTIME_SLUG);
      this.access.access.requireHr(scope);
      await this.access.employees.setOvertimeThreshold(tx, workspaceId, employeeId, body.minutes);
    });
  }
}
