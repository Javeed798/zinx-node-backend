import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Request, RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';

import type { PinoLogger } from '../common/logger.js';
import type { LogStore } from '../platform/logs/log-store.js';

export class RequestLoggerMiddleware {
  readonly handler: RequestHandler;

  constructor(logger: PinoLogger, logs?: LogStore) {
    const httpLogger = pinoHttp({
      logger: logger.pino,
      autoLogging: {
        ignore: (req) => req.url === '/health' || req.url === '/health/live' || req.url === '/health/ready' || req.url === '/metrics',
      },
      genReqId: (req: IncomingMessage): string => {
        return (req as Request).context?.requestId ?? '';
      },
      customProps: (req: IncomingMessage): { requestId: string; traceId?: string } => ({
        requestId: (req as Request).context?.requestId ?? '',
        traceId: (req as Request).context?.trace?.traceId,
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

    this.handler = (req, res, next) => {
      const started = Date.now();
      res.on('finish', () => {
        logs?.captureHttp(req, res.statusCode, Date.now() - started);
      });
      httpLogger(req, res, next);
    };
  }
}
