import type { Request } from 'express';

import { AuthenticationError } from '../errors/authentication-error.js';
import type { Actor } from '../types/actor.js';

export function actorOf(req: Request): Actor {
  if (req.context.actor === null) {
    throw new AuthenticationError('UNAUTHENTICATED', 'Authentication required');
  }

  return req.context.actor;
}
