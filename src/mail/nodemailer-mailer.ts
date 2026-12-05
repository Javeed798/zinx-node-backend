import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import { ExternalServiceError } from '../errors/external-service-error.js';
import type { Mailer, MailMessage } from '../ports/mailer.port.js';

export class NodemailerMailer implements Mailer {
  private readonly transport: Transporter;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.transport = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth: {
        user: config.smtpUser,
        pass: config.smtpPass,
      },
    });
  }

  async send(message: MailMessage): Promise<void> {
    try {
      const info = await this.transport.sendMail({
        from: this.config.mailFrom,
        to: message.to,
        subject: message.subject,
        text: message.text,
      });

      this.logger.info(
        { to: message.to, subject: message.subject, messageId: info.messageId },
        'mailer: smtp delivery',
      );
    } catch (error) {
      this.logger.error(
        {
          to: message.to,
          err: error instanceof Error ? error.message : String(error),
        },
        'mailer: smtp failed',
      );
      throw new ExternalServiceError('MAIL_FAILED', 'Could not send email', {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
