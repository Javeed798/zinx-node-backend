import type {
  CreatePromotionBody,
  ListPromotionsQuery,
  UpdatePromotionBody,
} from '../../../dtos/people/extended/promotion.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { PromotionRepository } from '../../../repositories/people/extended/promotion.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess } from '../people-access.js';
import type { PeopleNotifier } from '../people-notifier.js';
import type { EmploymentChanges } from './employment-changes.js';
import { ExtendedAccess } from './extended-access.js';

export const PROMOTIONS_SLUG = 'people.promotions';

export class PromotionService {
  private readonly repo = new PromotionRepository();
  private readonly access: ExtendedAccess;

  constructor(
    private readonly sql: UnitOfWork,
    access: PeopleAccess,
    private readonly notifier: PeopleNotifier,
    private readonly changes: EmploymentChanges | null = null,
  ) {
    this.access = new ExtendedAccess(access);
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      const visible = await this.access.time.visibleIds(tx, scope);
      const counts = await this.repo.overviewCounts(tx, workspaceId, visible);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListPromotionsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      const { employeeIds, empty } = await this.access.employeeListFilter(tx, scope, query.scope);
      if (empty) return pageOf([], 0, page);
      let ids = employeeIds;
      if (query.employeeId) {
        this.access.time.assertVisible(ids, query.employeeId);
        ids = [query.employeeId];
      }
      const found = await this.repo.list(
        tx,
        workspaceId,
        { employeeIds: ids, status: query.status, q: query.q, from: query.from, to: query.to },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Promotion', id);
      this.access.time.assertVisible(await this.access.time.visibleIds(tx, scope), row.employeeId);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreatePromotionBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      const employee = await this.access.time.actingFor(tx, scope, body.employeeId);
      const id = await this.repo.insert(tx, workspaceId, {
        employeeId: employee.id,
        fromDesignationId: body.fromDesignationId ?? null,
        toDesignationId: body.toDesignationId,
        effectiveDate: body.effectiveDate,
        payChangePct: body.payChangePct ?? null,
        justification: body.justification,
        requestedBy: actor.userId,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdatePromotionBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Promotion', id);
      if (existing.status !== 'draft' && existing.status !== 'pending') {
        throw new ConflictError('NOT_EDITABLE', 'Only draft or pending promotions can be edited');
      }
      if (!scope.isHr && existing.requestedBy !== actor.userId && existing.employeeId !== scope.selfEmployeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot edit this promotion');
      }
      await this.repo.update(tx, workspaceId, id, body);
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['draft'], 'pending', null);
  }

  async approve(actor: Actor, workspaceId: string, id: string, note?: string) {
    return this.transition(actor, workspaceId, id, ['pending'], 'approved', note ?? null, true);
  }

  async reject(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.transition(actor, workspaceId, id, ['pending'], 'rejected', reason, true);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['draft', 'pending'], 'cancelled', null);
  }

  private async transition(
    actor: Actor,
    workspaceId: string,
    id: string,
    from: readonly string[],
    to: string,
    note: string | null,
    review = false,
  ) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Promotion', id);
      const employee = await this.access.time.employeeOrThrow(tx, scope, row.employeeId);
      if (to === 'cancelled') {
        if (!scope.isHr && row.requestedBy !== actor.userId && row.employeeId !== scope.selfEmployeeId) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot cancel this promotion');
        }
      } else if (to === 'pending') {
        if (!scope.isHr && row.requestedBy !== actor.userId && row.employeeId !== scope.selfEmployeeId) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot submit this promotion');
        }
      } else if (review) {
        this.access.time.requireReviewer(scope, employee);
      }
      if (!(await this.repo.setStatus(tx, id, from, to, review ? actor.userId : null, note))) {
        throw new ConflictError('INVALID_STATUS', 'This promotion cannot move to that status');
      }
      if (to === 'approved' && this.changes) await this.changes.applyDue(tx, { kind: 'promotion', id });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      this.access.requireHr(scope);
      const counts = await this.repo.overviewCounts(tx, workspaceId, null);
      return { counts };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROMOTIONS_SLUG);
      this.access.requireHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId, null);
      return {
        rows: rows.map((r) => ({
          id: r.id,
          employee: r.employeeName,
          toDesignation: r.toDesignationName,
          effectiveDate: r.effectiveDate,
          status: r.status,
          payChangePct: r.payChangePct,
        })),
      };
    });
  }
}
