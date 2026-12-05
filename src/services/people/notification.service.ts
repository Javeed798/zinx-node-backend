import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { NotificationRepository } from '../../repositories/people/notification.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess } from './people-access.js';
import { peopleNotificationBus } from './people-notifier.js';

export const NOTIFICATIONS_SLUG = 'people.notifications';

/** A user's own inbox. Nothing here is visible to anyone else, HR included. */
export class NotificationService {
  private readonly repo = new NotificationRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  async list(
    actor: Actor,
    workspaceId: string,
    query: { unread: boolean; kind?: string },
    page: PageQuery,
  ) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG);
      const found = await this.repo.list(tx, actor.userId, workspaceId, query.unread, query.kind, page.pageSize, page.offset);
      const unread = await this.repo.unreadCount(tx, actor.userId, workspaceId);
      return { ...pageOf(found.items, found.total, page), unread };
    });
  }

  async unreadCount(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG);
      return { unread: await this.repo.unreadCount(tx, actor.userId, workspaceId) };
    });
  }

  async markRead(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG);
      if (!(await this.repo.markRead(tx, actor.userId, workspaceId, id))) throw new NotFoundError('Notification', id);
      return { unread: await this.repo.unreadCount(tx, actor.userId, workspaceId) };
    });
  }

  async markAllRead(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG);
      return { updated: await this.repo.markAllRead(tx, actor.userId, workspaceId), unread: 0 };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG);
      if (!(await this.repo.remove(tx, actor.userId, workspaceId, id))) throw new NotFoundError('Notification', id);
    });
  }

  async clearRead(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG);
      return { removed: await this.repo.clearRead(tx, actor.userId, workspaceId) };
    });
  }

  /** Validates access once, then hands back an unsubscribe function for the SSE controller. */
  async subscribe(actor: Actor, workspaceId: string, onChange: () => void): Promise<() => void> {
    await this.sql.read((tx) => this.access.scope(tx, actor, workspaceId, NOTIFICATIONS_SLUG));
    const listener = (changedWorkspaceId: string) => {
      if (changedWorkspaceId === workspaceId) onChange();
    };
    peopleNotificationBus.on(actor.userId, listener);
    return () => peopleNotificationBus.off(actor.userId, listener);
  }
}
