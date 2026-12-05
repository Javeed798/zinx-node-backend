import type {
  CompleteInterviewBody,
  CreateInterviewBody,
  ListInterviewsQuery,
  UpdateInterviewBody,
} from '../../../dtos/people/extended/interview.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { InterviewRepository } from '../../../repositories/people/extended/interview.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess } from '../people-access.js';
import { ExtendedAccess } from './extended-access.js';

export const INTERVIEWS_SLUG = 'people.interviews';

export class InterviewService {
  private readonly repo = new InterviewRepository();
  private readonly access: ExtendedAccess;

  constructor(private readonly sql: UnitOfWork, access: PeopleAccess) {
    this.access = new ExtendedAccess(access);
  }

  private canEdit(scope: Awaited<ReturnType<ExtendedAccess['scope']>>, createdBy: string): boolean {
    return scope.isHr || createdBy === scope.userId;
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const { ownerIds } = await this.access.ownerUserFilter(tx, scope, scope.isHr ? 'all' : 'mine');
      const counts = await this.repo.overviewCounts(tx, workspaceId, ownerIds);
      return { isHr: scope.isHr, isManager: scope.isManager, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListInterviewsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const { ownerIds, empty } = await this.access.ownerUserFilter(tx, scope, query.scope);
      if (empty) return pageOf([], 0, page);
      const found = await this.repo.list(
        tx,
        workspaceId,
        { creatorIds: ownerIds, status: query.status, jobId: query.jobId, candidateId: undefined },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Interview', id);
      if (!this.canEdit(scope, row.createdBy)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot view this interview');
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateInterviewBody) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const id = await this.repo.insert(tx, workspaceId, actor.userId, {
        candidateId: body.candidateId,
        jobId: body.jobId ?? null,
        scheduledAt: body.scheduledAt,
        durationMinutes: body.durationMinutes,
        mode: body.mode,
        locationOrLink: body.locationOrLink ?? null,
        interviewerIds: body.interviewerIds,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateInterviewBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Interview', id);
      if (!this.canEdit(scope, row.createdBy)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot edit this interview');
      if (row.status !== 'scheduled') throw new ConflictError('NOT_EDITABLE', 'Only scheduled interviews can be edited');
      await this.repo.update(tx, workspaceId, id, body);
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.get(actor, workspaceId, id);
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    return this.complete(actor, workspaceId, id, {});
  }

  async complete(actor: Actor, workspaceId: string, id: string, body: CompleteInterviewBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Interview', id);
      if (!this.canEdit(scope, row.createdBy) && !row.interviewerIds.includes(scope.userId)) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot complete this interview');
      }
      await this.repo.update(tx, workspaceId, id, {
        status: 'completed',
        rating: body.rating ?? null,
        feedback: body.feedback ?? null,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    return this.cancel(actor, workspaceId, id);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Interview', id);
      if (!this.canEdit(scope, row.createdBy)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot cancel this interview');
      await this.repo.update(tx, workspaceId, id, { status: 'cancelled' });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      this.access.requireHr(scope);
      return { counts: await this.repo.overviewCounts(tx, workspaceId, null) };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, INTERVIEWS_SLUG);
      this.access.requireHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId);
      return {
        rows: rows.map((r) => ({
          id: r.id,
          candidate: r.candidateName,
          scheduledAt: r.scheduledAt.toISOString(),
          status: r.status,
          rating: r.rating,
        })),
      };
    });
  }
}
