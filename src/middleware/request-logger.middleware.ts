import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Request, RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';

import type { PinoLogger } from '../common/logger.js';

export class RequestLoggerMiddleware {
  readonly handler: RequestHandler;

  constructor(logger: PinoLogger) {
    this.handler = pinoHttp({
      logger: logger.pino,
      autoLogging: {
        ignore: (req) => req.url === '/health',
      },
      genReqId: (req: IncomingMessage): string => {
        return (req as Request).context?.requestId ?? '';
      },
      customProps: (req: IncomingMessage): { requestId: string } => ({
        requestId: (req as Request).context?.requestId ?? '',
      }),
      serializers: {
        req: (req) => ({
          method: req.method,
          url: req.url,
        }),
        res: (res) => ({
          status: res.statusCode,
        }),
      },
      customLogLevel: (
        _req: IncomingMessage,
        res: ServerResponse,
        error?: Error,
      ) => {
        if (error || res.statusCode >= 400) {
          return 'silent';
        }
        return 'info';
      },
      customSuccessMessage: (req, res) =>
        `${req.method} ${req.url} ${res.statusCode}`,
      customErrorMessage: (req, res) =>
        `${req.method} ${req.url} ${res.statusCode}`,
    }) as unknown as RequestHandler;
  }
}
