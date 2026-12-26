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

/** Passes when any one of several slugs reaches the level (e.g. the same API reached from Work and People). */
export class RequireAnyPermissionMiddleware {
  constructor(
    private readonly permissions: PermissionService,
    private readonly navSlugs: readonly string[],
    private readonly minLevel: number,
  ) {}

  handler = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const actor = actorOf(req);
      const subject = { userId: actor.userId, isSuper: actor.isSuper, isOrgAdmin: actor.isOrgAdmin };
      for (const slug of this.navSlugs) {
        if ((await this.permissions.levelFor(subject, slug)) >= this.minLevel) {
          next();
          return;
        }
      }
      next(
        new AuthorizationError('FORBIDDEN', 'You do not have permission', {
          required: this.navSlugs.join(' | '),
          minLevel: this.minLevel,
        }),
      );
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

  requireAny(navSlugs: readonly string[], minLevel: number): RequireAnyPermissionMiddleware {
    return new RequireAnyPermissionMiddleware(this.permissions, navSlugs, minLevel);
  }

  requireFamily(familyPrefix: string, minLevel: number): RequirePermissionFamilyMiddleware {
    return new RequirePermissionFamilyMiddleware(this.permissions, familyPrefix, minLevel);
  }
}
