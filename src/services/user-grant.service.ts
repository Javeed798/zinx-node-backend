import type { Clock } from '../common/clock.js';
import type { User } from '../entities/user.js';
import { UserNavGrant } from '../entities/user-nav-grant.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { NavNodeRepository } from '../repositories/nav-node.repository.js';
import type { UserNavGrantRepository } from '../repositories/user-nav-grant.repository.js';
import type { UserRepository } from '../repositories/user.repository.js';
import type { Actor } from '../types/actor.js';

export class UserGrantService {
  constructor(
    private readonly clock: Clock,
    private readonly grants: UserNavGrantRepository,
    private readonly navNodes: NavNodeRepository,
    private readonly users: UserRepository,
    private readonly permissions: PermissionService,
  ) {}

  async listByUser(actor: Actor, userId: string): Promise<UserNavGrant[]> {
    await this.requireUser(userId, actor);
    return this.grants.listByUser(userId);
  }

  async setGrant(
    actor: Actor,
    userId: string,
    navNodeId: string,
    level: number,
  ): Promise<UserNavGrant> {
    await this.requireUser(userId, actor);
    await this.requireNavNode(navNodeId);
    const built = UserNavGrant.grant(
      {
        userId,
        navNodeId,
        level,
        grantedBy: actor.userId,
      },
      this.clock.now(),
    );
    await this.grants.upsert(built);
    await this.permissions.invalidate();
    return built;
  }

  async removeGrant(actor: Actor, userId: string, navNodeId: string): Promise<void> {
    await this.requireUser(userId, actor);
    const removed = await this.grants.remove(userId, navNodeId);
    if (removed) {
      await this.permissions.invalidate();
    }
  }

  private async requireUser(id: string, actor: Actor): Promise<User> {
    const user = await this.users.findById(id);

    if (user === null) {
      throw new NotFoundError('User', id);
    }

    if (!actor.isSuper && user.organizationId !== actor.organizationId) {
      throw new NotFoundError('User', id);
    }

    return user;
  }

  private async requireNavNode(id: string): Promise<void> {
    const node = await this.navNodes.findById(id);

    if (node === null) {
      throw new NotFoundError('NavNode', id);
    }
  }
}
