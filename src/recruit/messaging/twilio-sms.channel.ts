import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { maskPhone, type OutboundText, PermanentTextError, type TextChannel } from './text-channel.js';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Twilio error codes that will never succeed on retry. */
const PERMANENT_CODES = new Set([21211, 21214, 21217, 21401, 21407, 21408, 21421, 21606, 21612, 21614, 21610]);
const OPTED_OUT_CODE = 21610;

export type TwilioConfig = {
  accountSid: string;
  authToken: string;
  /** A sender number (E.164) or, preferably, a Messaging Service (sender pool, compliance). */
  from?: string | null;
  messagingServiceSid?: string | null;
};

/** Twilio Programmable Messaging adapter. */
export class TwilioSmsChannel implements TextChannel {
  readonly id = 'sms' as const;
  readonly label = 'SMS (Twilio)';
  readonly supportsReceipts = true;

  constructor(
    private readonly config: TwilioConfig,
    private readonly fetcher: FetchLike = fetch,
  ) {
    if (!config.from && !config.messagingServiceSid) throw new Error('Twilio needs TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID');
  }

  async send(message: OutboundText): Promise<{ providerMessageId: string }> {
    const form = new URLSearchParams({ To: message.to, Body: message.body });
    if (this.config.messagingServiceSid) form.set('MessagingServiceSid', this.config.messagingServiceSid);
    else form.set('From', this.config.from!);
    if (message.statusCallbackUrl) form.set('StatusCallback', message.statusCallbackUrl);
    const res = await this.fetcher(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.config.accountSid)}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${this.config.accountSid}:${this.config.authToken}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { sid?: string; code?: number; message?: string };
    if (res.ok && body.sid) return { providerMessageId: body.sid };
    const detail = `twilio ${res.status}${body.code ? ` (${body.code})` : ''}: ${body.message ?? 'request failed'}`.slice(0, 300);
    if (body.code && PERMANENT_CODES.has(body.code)) throw new PermanentTextError(detail, body.code === OPTED_OUT_CODE);
    // Everything else (throttling, 5xx, bad credentials or sender) is retried with backoff, so
    // messages survive an outage or an operator fixing the configuration.
    throw new Error(detail);
  }

  verifyWebhook(input: { url: string; params: Record<string, string>; signature: string | null }): boolean {
    if (!input.signature) return false;
    const expected = twilioSignature(this.config.authToken, input.url, input.params);
    const a = Buffer.from(expected);
    const b = Buffer.from(input.signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  parseReceipt(params: Record<string, string>) {
    const providerMessageId = params.MessageSid ?? params.SmsSid;
    const status = params.MessageStatus ?? params.SmsStatus;
    if (!providerMessageId || !status) return null;
    if (status === 'delivered' || status === 'read') return { providerMessageId, status: 'delivered' as const, error: null };
    if (status === 'sent') return { providerMessageId, status: 'sent' as const, error: null };
    if (status === 'undelivered' || status === 'failed') {
      return { providerMessageId, status: 'undelivered' as const, error: params.ErrorCode ? `carrier error ${params.ErrorCode}` : status };
    }
    return null;
  }

  parseInbound(params: Record<string, string>) {
    return params.From && typeof params.Body === 'string' ? { from: params.From, body: params.Body } : null;
  }
}

/** Twilio request signature: base64(HMAC-SHA1(authToken, url + sorted key/value pairs)). */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

/** Development driver: logs (masked) instead of sending; receipts and replies are not supported. */
export class ConsoleTextChannel implements TextChannel {
  readonly id = 'sms' as const;
  readonly label = 'SMS (console)';
  readonly supportsReceipts = false;

  constructor(private readonly logger: Logger) {}

  async send(message: OutboundText) {
    this.logger.info({ to: maskPhone(message.to), length: message.body.length }, 'sms (console driver): not sent');
    return { providerMessageId: `console-${randomUUID()}` };
  }

  verifyWebhook() {
    return false;
  }

  parseReceipt() {
    return null;
  }

  parseInbound() {
    return null;
  }
}

/**
 * `SMS_PROVIDER=twilio` (with `TWILIO_*`) or `console`; anything else disables texting.
 * Production never falls back to the console driver silently.
 */
export function textChannelFromEnv(logger: Logger, isProduction: boolean): TextChannel | null {
  const provider = process.env.SMS_PROVIDER?.trim().toLowerCase();
  if (provider === 'twilio') {
    const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
    if (!accountSid || !authToken) {
      logger.warn({}, 'SMS_PROVIDER=twilio but TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are missing; SMS disabled');
      return null;
    }
    return new TwilioSmsChannel({
      accountSid,
      authToken,
      from: process.env.TWILIO_FROM?.trim() || null,
      messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID?.trim() || null,
    });
  }
  if (provider === 'console' && !isProduction) return new ConsoleTextChannel(logger);
  return null;
}
