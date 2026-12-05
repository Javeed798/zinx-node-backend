import type { CreateJobBody, ListJobsQuery, UpdateJobBody } from '../../../dtos/people/extended/job.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { JobRepository } from '../../../repositories/people/extended/job.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess } from '../people-access.js';
import { ExtendedAccess } from './extended-access.js';

export const JOBS_SLUG = 'people.jobs';

export class JobService {
  private readonly repo = new JobRepository();
  private readonly access: ExtendedAccess;

  constructor(private readonly sql: UnitOfWork, access: PeopleAccess) {
    this.access = new ExtendedAccess(access);
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      const { ownerIds } = await this.access.ownerUserFilter(tx, scope, scope.isHr ? 'all' : 'mine');
      const counts = await this.repo.overviewCounts(tx, workspaceId, ownerIds);
      return { isHr: scope.isHr, isManager: scope.isManager, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListJobsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      const { ownerIds, empty } = await this.access.ownerUserFilter(tx, scope, query.scope);
      if (empty) return pageOf([], 0, page);
      const found = await this.repo.list(tx, workspaceId, { creatorIds: ownerIds, status: query.status, q: query.q }, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Job posting', id);
      if (!scope.isHr && row.createdBy !== scope.userId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot view this job posting');
      }
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateJobBody) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      const id = await this.repo.insert(tx, workspaceId, actor.userId, {
        title: body.title,
        departmentId: body.departmentId ?? null,
        locationText: body.locationText ?? null,
        employmentType: body.employmentType,
        description: body.description,
        requirements: body.requirements ?? null,
        salaryMin: body.salaryMin ?? null,
        salaryMax: body.salaryMax ?? null,
        currency: body.currency,
        openings: body.openings,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateJobBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Job posting', id);
      if (!scope.isHr && row.createdBy !== scope.userId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot edit this job posting');
      }
      if (row.status === 'closed') throw new ConflictError('CLOSED', 'Closed jobs cannot be edited');
      await this.repo.update(tx, workspaceId, id, {
        title: body.title,
        departmentId: body.departmentId,
        locationText: body.locationText,
        employmentType: body.employmentType,
        description: body.description,
        requirements: body.requirements,
        salaryMin: body.salaryMin,
        salaryMax: body.salaryMax,
        currency: body.currency,
        openings: body.openings,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, ['draft'], 'open', true);
  }

  async pause(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, ['open'], 'paused');
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, ['paused'], 'open', true);
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, ['open', 'paused'], 'closed');
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, ['draft', 'open', 'paused'], 'closed');
  }

  private async setStatus(actor: Actor, workspaceId: string, id: string, from: readonly string[], to: string, publish = false) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Job posting', id);
      if (!scope.isHr && row.createdBy !== scope.userId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot change this job posting');
      }
      if (!(await this.repo.setStatus(tx, id, from, to, publish))) {
        throw new ConflictError('INVALID_STATUS', 'This job cannot move to that status');
      }
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      this.access.requireHr(scope);
      const pipeline = await tx.query<{ stage: string; count: number }>(
        `SELECT stage, count(*)::int AS count FROM peo_candidates
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'
          GROUP BY stage`,
        [workspaceId],
      );
      return { jobs: await this.repo.overviewCounts(tx, workspaceId, null), pipeline };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, JOBS_SLUG);
      this.access.requireHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId);
      return { rows: rows.map((r) => ({ id: r.id, title: r.title, status: r.status, openings: r.openings })) };
    });
  }
}
