import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { Mailer } from '../ports/mailer.port.js';
import { ConsoleMailer } from './console-mailer.js';
import { NodemailerMailer } from './nodemailer-mailer.js';

export function createMailer(config: AppConfig, logger: Logger): Mailer {
  if (config.smtpConfigured) {
    return new NodemailerMailer(config, logger);
  }

  if (config.isProduction) {
    throw new Error('SMTP is required in production');
  }

  logger.warn({}, 'SMTP is not configured — mail goes to the console');
  return new ConsoleMailer(logger);
}
