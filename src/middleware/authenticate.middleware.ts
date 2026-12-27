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
    // Customer portal sessions are opaque Bearer tokens, not staff JWTs.
    const path = (req.originalUrl.split('?')[0] ?? req.path);
    if (path.startsWith('/api/v1/public/customer-portal')) {
      next();
      return;
    }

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

    // Workspace automation API/MCP keys are not JWTs; the automations routes validate them.
    if (token.startsWith('hqn_')) {
      next();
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
