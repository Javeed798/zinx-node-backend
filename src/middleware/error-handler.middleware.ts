import type { NextFunction, Request, Response } from 'express';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import { ProblemDetailsDto } from '../dtos/problem-details.dto.js';
import { AppError } from '../errors/app-error.js';
import { fromDatabaseError } from '../errors/database-error.js';

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

export class ErrorHandlerMiddleware {
  constructor(
    private readonly logger: Logger,
    private readonly config: AppConfig,
  ) {}

  handler = (
    error: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void => {
    const appError = error instanceof AppError ? error : fromDatabaseError(error);
    const status = appError?.statusCode ?? 500;
    const code = appError?.code ?? 'INTERNAL_ERROR';
    const detail = appError?.message ?? 'An unexpected error occurred';
    const requestId = req.context?.requestId ?? 'unknown';

    if (status >= 500) {
      this.logger.error(
        {
          requestId,
          traceId: req.context?.trace?.traceId,
          code,
          method: req.method,
          path: req.path,
          ...(this.config.isProduction ? {} : { err: serializeUnknown(error) }),
        },
        detail,
      );
    } else {
      this.logger.warn(
        { requestId, traceId: req.context?.trace?.traceId, code, method: req.method, path: req.path, status },
        detail,
      );
    }

    const body = new ProblemDetailsDto({
      type: `https://zinx.dev/errors/${code}`,
      title: STATUS_TITLES[status] ?? 'Error',
      status,
      code,
      detail:
        status >= 500 && this.config.isProduction
          ? 'An unexpected error occurred'
          : detail,
      instance: req.originalUrl,
      requestId,
      details: appError?.details,
    });

    const retryAfter = appError?.details?.retryAfterSeconds;
    if (status === 503 && typeof retryAfter === 'number') res.setHeader('Retry-After', String(retryAfter));
    res.status(status).type('application/problem+json').json(body);
  };
}

function serializeUnknown(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }

  return { value: String(error) };
}
