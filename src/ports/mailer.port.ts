export interface MailAttachment {
  readonly filename: string;
  readonly content: string | Buffer;
  readonly contentType?: string;
}

export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  /** Sender display name; the address is always the configured, verified sender. */
  readonly fromName?: string;
  readonly replyTo?: string;
  readonly attachments?: readonly MailAttachment[];
  /** Raw iCalendar body sent as a calendar invite part (method REQUEST / CANCEL). */
  readonly icalEvent?: { readonly method: 'REQUEST' | 'CANCEL'; readonly content: string };
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}
