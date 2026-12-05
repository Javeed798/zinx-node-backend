import type { NextFunction, Request, Response } from 'express';

import { AuthorizationError } from '../errors/authorization-error.js';
import { actorOf } from '../http/actor.js';

export class RequirePlatformOwnerMiddleware {
  handler = (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const actor = actorOf(req);
      if (!actor.isSuper) {
        next(
          new AuthorizationError(
            'FORBIDDEN',
            'Only the product owner can change the navigation tree',
          ),
        );
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
