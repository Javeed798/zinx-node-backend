import { randomUUID } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

import { childTrace, formatTraceparent } from '../platform/observability/trace-context.js';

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
      // Continues the caller's W3C trace (or starts one); echoed so clients can correlate.
      trace: childTrace(req.get('traceparent')),
    };

    res.setHeader(REQUEST_ID_HEADER, requestId);
    res.setHeader('traceparent', formatTraceparent(req.context.trace!));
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
