import type { CreateOfferBody, ListOffersQuery, UpdateOfferBody } from '../../../dtos/people/extended/offer.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { OfferRepository } from '../../../repositories/people/extended/offer.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess } from '../people-access.js';
import { ExtendedAccess } from './extended-access.js';

export const OFFERS_SLUG = 'people.offers';

export class OfferService {
  private readonly repo = new OfferRepository();
  private readonly access: ExtendedAccess;

  constructor(private readonly sql: UnitOfWork, access: PeopleAccess) {
    this.access = new ExtendedAccess(access);
  }

  private canEdit(scope: Awaited<ReturnType<ExtendedAccess['scope']>>, createdBy: string): boolean {
    return scope.isHr || createdBy === scope.userId;
  }

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      const { ownerIds } = await this.access.ownerUserFilter(tx, scope, scope.isHr ? 'all' : 'mine');
      const counts = await this.repo.overviewCounts(tx, workspaceId, ownerIds);
      return { isHr: scope.isHr, isManager: scope.isManager, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ListOffersQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      const { ownerIds, empty } = await this.access.ownerUserFilter(tx, scope, query.scope);
      if (empty) return pageOf([], 0, page);
      const found = await this.repo.list(tx, workspaceId, { creatorIds: ownerIds, status: query.status, jobId: query.jobId }, page);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Offer', id);
      if (!this.canEdit(scope, row.createdBy)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot view this offer');
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateOfferBody) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      const id = await this.repo.insert(tx, workspaceId, actor.userId, {
        candidateId: body.candidateId,
        jobId: body.jobId ?? null,
        salary: body.salary,
        currency: body.currency,
        startDate: body.startDate,
        expiryDate: body.expiryDate ?? null,
        letterBody: body.letterBody ?? null,
      });
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateOfferBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Offer', id);
      if (!this.canEdit(scope, row.createdBy)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot edit this offer');
      if (row.status !== 'draft') throw new ConflictError('NOT_EDITABLE', 'Only draft offers can be edited');
      await this.repo.update(tx, workspaceId, id, body);
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.send(actor, workspaceId, id);
  }

  async send(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['draft'], 'sent', { sent: true });
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['sent'], 'accepted', { responded: true });
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['sent'], 'declined', { responded: true });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.transition(actor, workspaceId, id, ['draft', 'sent'], 'withdrawn');
  }

  private async transition(
    actor: Actor,
    workspaceId: string,
    id: string,
    from: readonly string[],
    to: string,
    extras?: { sent?: boolean; responded?: boolean },
  ) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Offer', id);
      if (!this.canEdit(scope, row.createdBy)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot change this offer');
      if (!(await this.repo.setStatus(tx, id, from, to, extras))) {
        throw new ConflictError('INVALID_STATUS', 'This offer cannot move to that status');
      }
      return this.repo.find(tx, workspaceId, id);
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      this.access.requireHr(scope);
      return { counts: await this.repo.overviewCounts(tx, workspaceId, null) };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, OFFERS_SLUG);
      this.access.requireHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId);
      return {
        rows: rows.map((r) => ({
          id: r.id,
          candidate: r.candidateName,
          salary: r.salary,
          currency: r.currency,
          status: r.status,
          startDate: r.startDate,
        })),
      };
    });
  }
}
