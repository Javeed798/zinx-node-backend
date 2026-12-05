import type { NextFunction, Request, Response } from 'express';

import { AuthorizationError } from '../errors/authorization-error.js';
import { actorOf } from '../http/actor.js';
import type { PermissionService } from '../rbac/permission-service.js';

/**
 * Gates a route behind a navigation slug and a minimum access level. Super
 * roles bypass the check entirely; everyone else must have an effective level
 * (role grants unioned with direct grants) at or above the minimum.
 */
export class RequirePermissionMiddleware {
  constructor(
    private readonly permissions: PermissionService,
    private readonly navSlug: string,
    private readonly minLevel: number,
  ) {}

  handler = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const actor = actorOf(req);
      const level = await this.permissions.levelFor(
        {
          userId: actor.userId,
          isSuper: actor.isSuper,
          isOrgAdmin: actor.isOrgAdmin,
        },
        this.navSlug,
      );

      if (level < this.minLevel) {
        next(
          new AuthorizationError('FORBIDDEN', 'You do not have permission', {
            required: this.navSlug,
            minLevel: this.minLevel,
          }),
        );
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

export class RequirePermissionFamilyMiddleware {
  constructor(
    private readonly permissions: PermissionService,
    private readonly familyPrefix: string,
    private readonly minLevel: number,
  ) {}

  handler = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const actor = actorOf(req);
      const level = await this.permissions.levelForFamily(
        {
          userId: actor.userId,
          isSuper: actor.isSuper,
          isOrgAdmin: actor.isOrgAdmin,
        },
        this.familyPrefix,
      );

      if (level < this.minLevel) {
        next(
          new AuthorizationError('FORBIDDEN', 'You do not have permission', {
            required: `${this.familyPrefix}.*`,
            minLevel: this.minLevel,
          }),
        );
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}

export class RequirePermissionFactory {
  constructor(private readonly permissions: PermissionService) {}

  require(navSlug: string, minLevel: number): RequirePermissionMiddleware {
    return new RequirePermissionMiddleware(this.permissions, navSlug, minLevel);
  }

  requireFamily(familyPrefix: string, minLevel: number): RequirePermissionFamilyMiddleware {
    return new RequirePermissionFamilyMiddleware(this.permissions, familyPrefix, minLevel);
  }
}
