import type { NextFunction, Request, Response } from 'express';

import { AuthenticationError } from '../errors/authentication-error.js';

export { actorOf } from '../http/actor.js';

export class RequireAuthMiddleware {
  handler = (req: Request, _res: Response, next: NextFunction): void => {
    if (req.context.actor === null) {
      next(new AuthenticationError('UNAUTHENTICATED', 'Authentication required'));
      return;
    }

    next();
  };
}
