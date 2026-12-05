import type {
  CreateCandidateBody,
  ListCandidatesQuery,
  UpdateCandidateBody,
} from '../../../dtos/people/extended/candidate.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { CandidateRepository } from '../../../repositories/people/extended/candidate.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess } from '../people-access.js';
import { ExtendedAccess } from './extended-access.js';

export const CANDIDATES_SLUG = 'people.candidates';

export class CandidateService {
  private readonly repo = new CandidateRepository();
  private readonly access: ExtendedAccess;

  constructor(private readonly sql: UnitOfWork, access: PeopleAccess) {
    this.access = new ExtendedAccess(access);
  }

  private canEdit(scope: Awaited<ReturnType<ExtendedAccess['scope']>>, ownerId: string | null): boolean {
    return scope.isHr || ownerId === scope.userId || ownerId === null;
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const { ownerIds } = await this.access.ownerUserFilter(tx, scope, scope.isHr ? 'all' : 'mine');
      const counts = await this.repo.overviewCounts(tx, workspaceId, ownerIds);
      return { isHr: scope.isHr, isManager: scope.isManager, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListCandidatesQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const { ownerIds, empty } = await this.access.ownerUserFilter(tx, scope, query.scope);
      if (empty) return pageOf([], 0, page);
      const found = await this.repo.list(
        tx,
        workspaceId,
        { ownerIds, status: query.status ?? 'active', stage: query.stage, jobId: query.jobId, q: query.q },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Candidate', id);
      if (!this.canEdit(scope, row.ownerId) && row.ownerId !== scope.userId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot view this candidate');
      }
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateCandidateBody) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const id = await this.repo.insert(tx, workspaceId, {
        jobId: body.jobId ?? null,
        fullName: body.fullName,
        email: body.email,
        phone: body.phone ?? null,
        source: body.source,
        stage: body.stage,
        status: 'active',
        ownerId: body.ownerId ?? actor.userId,
        resumeSummary: body.resumeSummary ?? null,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateCandidateBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Candidate', id);
      if (!this.canEdit(scope, row.ownerId)) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot edit this candidate');
      }
      await this.repo.update(tx, workspaceId, id, body);
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.advance(actor, workspaceId, id, 'screening');
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    return this.advance(actor, workspaceId, id, 'interview');
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Candidate', id);
      if (!this.canEdit(scope, row.ownerId)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot reject this candidate');
      await this.repo.update(tx, workspaceId, id, { stage: 'rejected', status: 'archived' });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Candidate', id);
      if (!this.canEdit(scope, row.ownerId)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot archive this candidate');
      await this.repo.update(tx, workspaceId, id, { status: 'archived' });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  private async advance(actor: Actor, workspaceId: string, id: string, stage: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Candidate', id);
      if (!this.canEdit(scope, row.ownerId)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot update this candidate');
      await this.repo.update(tx, workspaceId, id, { stage });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      this.access.requireHr(scope);
      return { counts: await this.repo.overviewCounts(tx, workspaceId, null) };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CANDIDATES_SLUG);
      this.access.requireHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId);
      return { rows: rows.map((r) => ({ id: r.id, name: r.fullName, email: r.email, stage: r.stage, job: r.jobTitle })) };
    });
  }
}
