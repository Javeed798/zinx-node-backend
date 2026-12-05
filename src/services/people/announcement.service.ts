import { randomUUID } from 'node:crypto';

import type {
  CreateAnnouncementBody,
  ListAnnouncementsQuery,
  UpdateAnnouncementBody,
} from '../../dtos/people/announcement.schema.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import {
  AnnouncementRepository,
  type AnnouncementRow,
} from '../../repositories/people/announcement.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';
import type { PeopleNotifier } from './people-notifier.js';

export const ANNOUNCEMENTS_SLUG = 'people.announcements';

const KIND_BY_PRIORITY = { urgent: 'error', high: 'warning', medium: 'info', low: 'info' } as const;

export class AnnouncementService {
  private readonly repo = new AnnouncementRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  /** Members only ever see published, current items for their department; HR sees everything. */
  async list(actor: Actor, workspaceId: string, query: ListAnnouncementsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ANNOUNCEMENTS_SLUG);
      const department = scope.isHr ? null : await this.repo.viewerDepartment(tx, workspaceId, actor.userId);
      const found = await this.repo.list(tx, workspaceId, query, scope.isHr, department, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string): Promise<AnnouncementRow> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ANNOUNCEMENTS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Announcement', id);
      if (!scope.isHr) await this.assertVisible(tx, workspaceId, actor.userId, row);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateAnnouncementBody): Promise<AnnouncementRow> {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ANNOUNCEMENTS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'Only HR can post announcements');
      await this.assertDepartment(tx, scope, input.targetDepartmentId);
      const publishing = input.status === 'published';
      await this.repo.insert(tx, id, workspaceId, actor.userId, {
        ...input,
        publishedAt: publishing ? (input.publishedAt ?? new Date().toISOString()) : (input.publishedAt ?? null),
      });
      if (publishing) await this.announce(tx, scope, id, input.title, input.priority ?? 'medium', input.targetDepartmentId ?? null);
    });
    return this.fetch(workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateAnnouncementBody): Promise<AnnouncementRow> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ANNOUNCEMENTS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'Only HR can edit announcements');
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Announcement', id);
      await this.assertDepartment(tx, scope, input.targetDepartmentId);

      const firstPublish = existing.status !== 'published' && input.status === 'published';
      await this.repo.update(tx, workspaceId, id, actor.userId, {
        ...input,
        publishedAt: firstPublish && !existing.publishedAt && !input.publishedAt ? new Date().toISOString() : input.publishedAt,
      });
      if (firstPublish) {
        await this.announce(
          tx,
          scope,
          id,
          input.title ?? existing.title,
          input.priority ?? existing.priority,
          input.targetDepartmentId === undefined ? existing.targetDepartmentId : input.targetDepartmentId,
        );
      }
    });
    return this.fetch(workspaceId, id);
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ANNOUNCEMENTS_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'Only HR can delete announcements');
      if ((await this.repo.find(tx, workspaceId, id)) === null) throw new NotFoundError('Announcement', id);
      await this.repo.softDelete(tx, workspaceId, id);
    });
  }

  private async fetch(workspaceId: string, id: string): Promise<AnnouncementRow> {
    return this.sql.read(async (tx) => {
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Announcement', id);
      return row;
    });
  }

  private async assertDepartment(tx: SqlExecutor, scope: PeopleScope, departmentId: string | null | undefined) {
    if (!departmentId) return;
    if (!(await this.repo.departmentValid(tx, scope.organizationId, departmentId))) {
      throw new ValidationError({ targetDepartmentId: 'Unknown department' });
    }
  }

  private async assertVisible(tx: SqlExecutor, workspaceId: string, userId: string, row: AnnouncementRow) {
    const department = await this.repo.viewerDepartment(tx, workspaceId, userId);
    const now = Date.now();
    const live =
      row.status === 'published' &&
      (row.publishedAt === null || new Date(row.publishedAt).getTime() <= now) &&
      (row.expiresAt === null || new Date(row.expiresAt).getTime() > now);
    const targeted = row.targetDepartmentId === null || row.targetDepartmentId === department;
    if (!live || !targeted) throw new NotFoundError('Announcement', row.id);
  }

  private async announce(
    tx: SqlExecutor,
    scope: PeopleScope,
    id: string,
    title: string,
    priority: 'low' | 'medium' | 'high' | 'urgent',
    departmentId: string | null,
  ) {
    const audience = await this.repo.audience(tx, scope.workspaceId, departmentId);
    await this.notifier.notifyMany(tx, audience, {
      workspaceId: scope.workspaceId,
      kind: KIND_BY_PRIORITY[priority],
      title: 'New announcement',
      body: title,
      actionUrl: `/org/${scope.organizationId}/w/${scope.workspaceId}/people/announcements`,
      metadata: { announcementId: id, priority },
      actorId: scope.userId,
    });
  }
}
