import type { NextFunction, Request, Response } from 'express';

import { AuthenticationError } from '../errors/authentication-error.js';
import type { AuthService } from '../services/auth.service.js';

export class AuthenticateMiddleware {
  constructor(private readonly authService: AuthService) {}

  handler = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const header = req.get('authorization');

    if (header === undefined || header.length === 0) {
      next();
      return;
    }

    const [scheme, token] = header.split(' ');

    if (scheme !== 'Bearer' || token === undefined || token.length === 0) {
      next(new AuthenticationError('UNAUTHENTICATED', 'Invalid access token'));
      return;
    }

    try {
      const actor = await this.authService.resolveAccessToken(token);
      req.context.actor = actor;
      req.context.organizationId = actor.organizationId;
      req.context.workspaceId = actor.workspaceId;
      next();
    } catch (error) {
      next(error);
    }
  };
}
