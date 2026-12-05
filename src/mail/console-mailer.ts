import type { Logger } from '../common/logger.js';
import { ExternalServiceError } from '../errors/external-service-error.js';
import type { Mailer, MailMessage } from '../ports/mailer.port.js';

export class ConsoleMailer implements Mailer {
  constructor(private readonly logger: Logger) {}

  async send(message: MailMessage): Promise<void> {
    try {
      this.logger.info(
        {
          to: message.to,
          subject: message.subject,
          text: message.text,
        },
        'mailer: console delivery',
      );
    } catch (error) {
      throw new ExternalServiceError('MAIL_FAILED', 'Could not send email', {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
