import { randomUUID } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

const REQUEST_ID_HEADER = 'x-request-id';
const MAX_REQUEST_ID_LENGTH = 128;

export class RequestIdMiddleware {
  handler = (req: Request, res: Response, next: NextFunction): void => {
    const requestId = RequestIdMiddleware.resolve(req.get(REQUEST_ID_HEADER));

    req.context = {
      requestId,
      organizationId: null,
      workspaceId: null,
      entityId: null,
      actor: null,
    };

    res.setHeader(REQUEST_ID_HEADER, requestId);
    next();
  };

  private static resolve(incoming: string | undefined): string {
    const trimmed = incoming?.trim();

    if (
      trimmed !== undefined &&
      trimmed.length > 0 &&
      trimmed.length <= MAX_REQUEST_ID_LENGTH
    ) {
      return trimmed;
    }

    return randomUUID();
  }
}
