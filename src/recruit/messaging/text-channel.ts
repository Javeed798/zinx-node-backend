export type TextChannelId = 'sms';

export type OutboundText = {
  /** E.164 number. */
  to: string;
  body: string;
  /** Where the provider posts delivery receipts (null: receipts disabled). */
  statusCallbackUrl: string | null;
};

/** The provider refuses this message for good (invalid or opted-out number); never retried. */
export class PermanentTextError extends Error {
  constructor(
    message: string,
    /** The recipient opted out at the carrier or provider (e.g. replied STOP). */
    readonly optedOut = false,
  ) {
    super(message);
    this.name = 'PermanentTextError';
  }
}

/**
 * Port for a text-messaging provider (SMS today; WhatsApp or RCS later behind the same port).
 * Adapters are stateless; delivery state, retries and consent live in `TextOutbox`.
 */
export interface TextChannel {
  readonly id: TextChannelId;
  readonly label: string;
  /** Posts signed delivery receipts and inbound replies to our webhooks. */
  readonly supportsReceipts: boolean;
  send(message: OutboundText): Promise<{ providerMessageId: string }>;
  /** Authenticates a provider webhook (delivery receipt or inbound reply). */
  verifyWebhook(input: { url: string; params: Record<string, string>; signature: string | null }): boolean;
  /** Maps a delivery receipt onto our states; `null` for intermediate states. */
  parseReceipt(params: Record<string, string>): { providerMessageId: string; status: 'sent' | 'delivered' | 'undelivered'; error: string | null } | null;
  parseInbound(params: Record<string, string>): { from: string; body: string } | null;
}

/**
 * Normalises user input to E.164. International format is required (a leading `+` or `00`):
 * guessing a country from a bare national number texts the wrong person.
 */
export function normalizePhone(input: string): string | null {
  const trimmed = input.trim();
  if (!/^(\+|00)/.test(trimmed)) return null;
  if (/[^\d\s().-]/.test(trimmed.replace(/^(\+|00)/, ''))) return null;
  const digits = trimmed.replace(/^00/, '').replace(/\D/g, '');
  const e164 = `+${digits}`;
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
}

/** `+919876543210` → `+91•••••••210` for logs and UI. */
export function maskPhone(e164: string): string {
  if (e164.length < 7) return '•••';
  return `${e164.slice(0, 3)}${'•'.repeat(Math.max(0, e164.length - 6))}${e164.slice(-3)}`;
}

/** Carrier-standard opt-out / opt-in keywords (CTIA; also honoured by Twilio and Indian DLT). */
const STOP_WORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE']);
const START_WORDS = new Set(['START', 'UNSTOP', 'YES', 'OPTIN']);

export function parseKeyword(body: string): 'stop' | 'start' | null {
  const word = body.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (STOP_WORDS.has(word)) return 'stop';
  if (START_WORDS.has(word)) return 'start';
  return null;
}

// GSM 03.38 basic set; the extension characters cost two septets each.
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const GSM_EXTENDED = new Set('^{}\\[~]|€');

export type SmsSize = { encoding: 'gsm7' | 'ucs2'; units: number; segments: number };

/** How many billable segments a message takes (concatenated SMS lose header space per part). */
export function smsSize(text: string): SmsSize {
  const chars = [...text];
  const gsm = chars.every((c) => GSM_BASIC.has(c) || GSM_EXTENDED.has(c));
  if (gsm) {
    const units = chars.reduce((n, c) => n + (GSM_EXTENDED.has(c) ? 2 : 1), 0);
    return { encoding: 'gsm7', units, segments: units <= 160 ? 1 : Math.ceil(units / 153) };
  }
  const units = text.length; // UTF-16 code units
  return { encoding: 'ucs2', units, segments: units <= 70 ? 1 : Math.ceil(units / 67) };
}

/**
 * Fits `content` + `footer` into `maxSegments`, shortening only the content so links and the
 * opt-out instruction always survive. The ellipsis is ASCII: `…` is outside GSM-7 and would
 * switch the whole message to UCS-2, more than halving its capacity.
 */
export function fitSms(content: string, footer: string, maxSegments = 3): string {
  const join = (c: string) => (footer ? `${c}\n${footer}` : c);
  if (smsSize(join(content)).segments <= maxSegments) return join(content);
  const chars = [...content];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (smsSize(join(`${chars.slice(0, mid).join('').trimEnd()}...`)).segments <= maxSegments) lo = mid;
    else hi = mid - 1;
  }
  return join(`${chars.slice(0, lo).join('').trimEnd()}...`);
}
