import type {
  CreateProbationBody,
  ExtendProbationBody,
  ListProbationsQuery,
  UpdateProbationBody,
} from '../../../dtos/people/extended/probation.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { ProbationRepository } from '../../../repositories/people/extended/probation.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess } from '../people-access.js';
import { ExtendedAccess } from './extended-access.js';

export const PROBATION_SLUG = 'people.probation';

export class ProbationService {
  private readonly repo = new ProbationRepository();
  private readonly access: ExtendedAccess;

  constructor(private readonly sql: UnitOfWork, access: PeopleAccess) {
    this.access = new ExtendedAccess(access);
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      const visible = await this.access.time.visibleIds(tx, scope);
      const counts = await this.repo.overviewCounts(tx, workspaceId, visible);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListProbationsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      const { employeeIds, empty } = await this.access.employeeListFilter(tx, scope, query.scope);
      if (empty) return pageOf([], 0, page);
      let ids = employeeIds;
      if (query.employeeId) {
        this.access.time.assertVisible(ids, query.employeeId);
        ids = [query.employeeId];
      }
      const found = await this.repo.list(tx, workspaceId, { employeeIds: ids, status: query.status, q: query.q }, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Probation', id);
      this.access.time.assertVisible(await this.access.time.visibleIds(tx, scope), row.employeeId);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateProbationBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      this.access.requireHr(scope, 'Only HR can start probation records');
      const employee = await this.access.time.employeeOrThrow(tx, scope, body.employeeId);
      const id = await this.repo.insert(tx, workspaceId, {
        employeeId: employee.id,
        startDate: body.startDate,
        endDate: body.endDate,
        reviewDate: body.reviewDate ?? null,
        mentorId: body.mentorId ?? null,
        notes: body.notes ?? null,
        createdBy: actor.userId,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateProbationBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Probation', id);
      if (!scope.isHr) {
        this.access.time.assertVisible(await this.access.time.visibleIds(tx, scope), existing.employeeId);
        if (body.employeeId !== undefined || body.startDate !== undefined) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR can change probation dates');
        }
      } else {
        this.access.requireHr(scope);
      }
      await this.repo.update(tx, workspaceId, id, body);
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async complete(actor: Actor, workspaceId: string, id: string, outcome?: string) {
    return this.status(actor, workspaceId, id, ['active', 'extended'], 'completed', outcome ?? 'passed');
  }

  async fail(actor: Actor, workspaceId: string, id: string, reason?: string) {
    return this.status(actor, workspaceId, id, ['active', 'extended'], 'failed', reason ?? 'failed');
  }

  async extend(actor: Actor, workspaceId: string, id: string, body: ExtendProbationBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      this.access.requireHr(scope);
      if (!(await this.repo.extend(tx, id, body.days))) {
        throw new ConflictError('INVALID_STATUS', 'This probation cannot be extended');
      }
      if (body.note) await this.repo.update(tx, workspaceId, id, { notes: body.note });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.status(actor, workspaceId, id, ['active', 'extended'], 'cancelled', null);
  }

  private async status(
    actor: Actor,
    workspaceId: string,
    id: string,
    from: readonly string[],
    to: string,
    outcome: string | null,
  ) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      this.access.requireHr(scope);
      if (!(await this.repo.setStatus(tx, id, from, to, outcome))) {
        throw new ConflictError('INVALID_STATUS', 'This probation cannot move to that status');
      }
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      this.access.requireHr(scope);
      return { counts: await this.repo.overviewCounts(tx, workspaceId, null) };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PROBATION_SLUG);
      this.access.requireHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId);
      return {
        rows: rows.map((r) => ({
          id: r.id,
          employee: r.employeeName,
          startDate: r.startDate,
          endDate: r.endDate,
          status: r.status,
          outcome: r.outcome,
        })),
      };
    });
  }
}
