import type { NextFunction, Request, Response } from 'express';

import { NotFoundError } from '../errors/not-found-error.js';

export class NotFoundMiddleware {
  handler = (req: Request, _res: Response, next: NextFunction): void => {
    next(new NotFoundError('Route', req.path));
  };
}
