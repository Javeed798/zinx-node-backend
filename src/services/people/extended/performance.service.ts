import { randomUUID } from 'node:crypto';

import type {
  CreateFeedbackBody,
  CreateGoalBody,
  CreateReviewBody,
  FeedbackListQuery,
  GoalListQuery,
  ReviewListQuery,
  UpdateGoalBody,
  UpdateReviewBody,
} from '../../../dtos/people/extended/performance.schema.js';
import type { ExportQuery } from '../../../dtos/people/extended/common.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  FeedbackRepository,
  GoalRepository,
  ReviewRepository,
} from '../../../repositories/people/extended/performance.repositories.js';
import { TimeEmployeeRepository } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import { ExtendedAccess, toCsv, type ListScopeMode } from './extended-access.js';

export const REVIEWS_SLUG = 'people.reviews';
export const GOALS_SLUG = 'people.goals';
export const FEEDBACK_SLUG = 'people.feedback';

function listFilter(
  query: ReviewListQuery | GoalListQuery | FeedbackListQuery,
  employeeIds: readonly string[] | null,
  pendingOnly: boolean,
) {
  return {
    status: query.status,
    q: query.q,
    from: query.from,
    to: query.to,
    employeeId: query.employeeId,
    employeeIds,
    pendingOnly,
    kind: 'kind' in query ? query.kind : undefined,
  };
}

export class ReviewService {
  private readonly repo = new ReviewRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      const vis = await this.access.visibility(tx, scope, 'mine');
      const counts = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        employeeId: scope.selfEmployeeId,
        ...counts,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ReviewListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(
        tx,
        workspaceId,
        listFilter(query, vis.employeeIds, query.scope === 'approvals'),
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Review', id);
      const employee = await this.employees.find(tx, workspaceId, row.employeeId);
      if (employee === null) throw new NotFoundError('Employee', row.employeeId);
      this.access.requireView(scope, employee);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateReviewBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      const employeeId = body.employeeId ?? scope.selfEmployeeId;
      if (employeeId === null) throw new AuthorizationError('NO_EMPLOYEE_PROFILE', 'Employee required');
      if (body.employeeId && !scope.isHr) {
        this.access.requireHrOrSelf(scope, employeeId);
      }
      await this.repo.insert(tx, id, workspaceId, actor.userId, { ...body, employeeId });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateReviewBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Review', id);
      const employee = await this.employees.find(tx, workspaceId, existing.employeeId);
      if (employee === null) throw new NotFoundError('Employee', existing.employeeId);
      if (!scope.isHr && scope.selfEmployeeId !== existing.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only edit your own review');
      }
      if (body.status && body.status !== existing.status && !scope.isHr) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR can change review status directly');
      }
      await this.repo.update(tx, workspaceId, id, body);
    });
    return this.get(actor, workspaceId, id);
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, {
      from: ['draft', 'self_review'],
      to: 'manager_review',
      submittedAt: new Date().toISOString(),
    });
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, {
      from: ['manager_review', 'calibration'],
      to: 'finalized',
      finalizedAt: new Date().toISOString(),
      hrOrManager: true,
    });
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, {
      from: ['manager_review', 'calibration', 'self_review'],
      to: 'cancelled',
      hrOrManager: true,
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, { from: ['draft', 'self_review'], to: 'cancelled', self: true });
  }

  private async transition(
    actor: Actor,
    workspaceId: string,
    id: string,
    rule: {
      from: readonly string[];
      to: string;
      submittedAt?: string;
      finalizedAt?: string;
      hrOrManager?: boolean;
      self?: boolean;
    },
  ) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Review', id);
      if (!rule.from.includes(existing.status)) {
        throw new ConflictError('INVALID_STATUS', `Cannot move from ${existing.status}`);
      }
      const employee = await this.employees.find(tx, workspaceId, existing.employeeId);
      if (employee === null) throw new NotFoundError('Employee', existing.employeeId);
      if (rule.hrOrManager) {
        if (!scope.isHr && !(scope.isManager && employee.managerId === scope.selfEmployeeId)) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR or the manager can decide');
        }
      } else if (rule.self && scope.selfEmployeeId !== existing.employeeId && !scope.isHr) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Not your review');
      }
      await this.repo.update(tx, workspaceId, id, {
        status: rule.to,
        submittedAt: rule.submittedAt ?? existing.submittedAt,
        finalizedAt: rule.finalizedAt ?? existing.finalizedAt,
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      this.access.requireManagerOrHr(scope);
      return { byStatus: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, listFilter(query, vis.employeeIds, query.scope === 'approvals'));
      const csv = toCsv(
        ['id', 'employee', 'cycle', 'periodStart', 'periodEnd', 'status', 'selfRating', 'managerRating'],
        rows.map((r) => [r.id, r.employeeName, r.cycleName, r.periodStart, r.periodEnd, r.status, r.selfRating, r.managerRating]),
      );
      return { url: null, rows, csv };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REVIEWS_SLUG);
      this.access.requireUpdate(scope);
      if (!(await this.repo.softDelete(tx, workspaceId, id))) throw new NotFoundError('Review', id);
    });
  }
}

export class GoalService {
  private readonly repo = new GoalRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      const vis = await this.access.visibility(tx, scope, 'mine');
      const counts = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: GoalListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(tx, workspaceId, listFilter(query, vis.employeeIds, false), page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Goal', id);
      const employee = await this.employees.find(tx, workspaceId, row.employeeId);
      if (employee === null) throw new NotFoundError('Employee', row.employeeId);
      this.access.requireView(scope, employee);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateGoalBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      const employeeId = body.employeeId ?? scope.selfEmployeeId;
      if (employeeId === null) throw new AuthorizationError('NO_EMPLOYEE_PROFILE', 'Employee required');
      if (body.employeeId && body.employeeId !== scope.selfEmployeeId) this.access.requireManagerOrHr(scope);
      await this.repo.insert(tx, id, workspaceId, actor.userId, { ...body, employeeId });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateGoalBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Goal', id);
      const employee = await this.employees.find(tx, workspaceId, existing.employeeId);
      if (employee === null) throw new NotFoundError('Employee', existing.employeeId);
      if (!scope.isHr && scope.selfEmployeeId !== existing.employeeId) {
        this.access.requireView(scope, employee);
        if (body.employeeId && body.employeeId !== existing.employeeId) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Cannot reassign goal');
        }
      }
      await this.repo.update(tx, workspaceId, id, body);
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      this.access.requireManagerOrHr(scope);
      return { byStatus: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, listFilter(query, vis.employeeIds, false));
      const csv = toCsv(
        ['id', 'employee', 'title', 'status', 'dueDate', 'target', 'current'],
        rows.map((r) => [r.id, r.employeeName, r.title, r.status, r.dueDate, r.targetValue, r.currentValue]),
      );
      return { url: null, rows, csv };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, GOALS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Goal', id);
      if (!scope.isHr && scope.selfEmployeeId !== existing.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Cannot delete this goal');
      }
      await this.repo.softDelete(tx, workspaceId, id);
    });
  }
}

export class FeedbackService {
  private readonly repo = new FeedbackRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      const vis = await this.access.visibility(tx, scope, 'mine');
      const counts = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: FeedbackListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(tx, workspaceId, listFilter(query, vis.employeeIds, false), page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Feedback', id);
      const employee = await this.employees.find(tx, workspaceId, row.toEmployeeId);
      if (employee === null) throw new NotFoundError('Employee', row.toEmployeeId);
      this.access.requireView(scope, employee);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateFeedbackBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      const fromEmployeeId = body.fromEmployeeId ?? scope.selfEmployeeId;
      await this.repo.insert(tx, id, workspaceId, {
        toEmployeeId: body.toEmployeeId,
        fromEmployeeId,
        isAnonymous: body.isAnonymous ?? false,
        kind: body.kind ?? 'praise',
        body: body.body,
        visibility: body.visibility ?? 'manager',
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      this.access.requireManagerOrHr(scope);
      return { byKind: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, listFilter(query, vis.employeeIds, false));
      const csv = toCsv(
        ['id', 'to', 'from', 'kind', 'visibility', 'createdAt'],
        rows.map((r) => [r.id, r.toEmployeeName, r.fromEmployeeName ?? 'Anonymous', r.kind, r.visibility, r.createdAt]),
      );
      return { url: null, rows, csv };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, FEEDBACK_SLUG);
      this.access.requireUpdate(scope);
      if (!(await this.repo.softDelete(tx, workspaceId, id))) throw new NotFoundError('Feedback', id);
    });
  }
}
