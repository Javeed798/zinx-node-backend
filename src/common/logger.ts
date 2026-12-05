import pino, { type Logger as Pino } from 'pino';

import type { AppConfig } from '../config/app-config.js';

export interface LogFields {
  readonly [key: string]: unknown;
}

export interface Logger {
  info(fields: LogFields, message: string): void;
  warn(fields: LogFields, message: string): void;
  error(fields: LogFields, message: string): void;
}

export class PinoLogger implements Logger {
  private constructor(readonly pino: Pino) {}

  static create(config: AppConfig): PinoLogger {
    const destination = config.isProduction
      ? undefined
      : pino.transport({
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:standard',
            ignore: 'pid,hostname,service,req,res,responseTime',
            singleLine: true,
          },
        });

    const instance = pino(
      {
        level: config.logLevel,
        base: { service: config.serviceName },
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'password',
            'token',
            'otp',
            'refreshToken',
            'DATABASE_URL',
          ],
          remove: true,
        },
      },
      destination,
    );

    return new PinoLogger(instance);
  }

  info(fields: LogFields, message: string): void {
    this.pino.info(fields, message);
  }

  warn(fields: LogFields, message: string): void {
    this.pino.warn(fields, message);
  }

  error(fields: LogFields, message: string): void {
    this.pino.error(fields, message);
  }
}
