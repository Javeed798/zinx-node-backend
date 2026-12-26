import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

import { ConflictError } from '../../errors/conflict-error.js';
import { RateLimitError } from '../../errors/rate-limit-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { normalizePhone } from './text-channel.js';
import { optOut, SENSITIVE_TEXT_CATEGORY, type TextOutbox } from './text-outbox.js';

const CODE_TTL_MS = 10 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const RESEND_AFTER_MS = 60_000;
const MAX_CODES_PER_DAY = 5;

/** Shown next to the consent checkbox and stored by version with each opt-in. */
export const SMS_CONSENT = {
  version: 'sms-v1',
  text:
    'I agree to receive text messages about my applications (interview times and reminders, assessments and offers) from employers I apply to. ' +
    'Message frequency varies with your applications. Message and data rates may apply. Reply STOP to opt out at any time.',
} as const;

export type PhoneView = {
  available: boolean;
  consent: typeof SMS_CONSENT;
  phone: string | null;
  verified: boolean;
  smsOptIn: boolean;
  optedOutAt: string | null;
  optOutSource: string | null;
  pendingVerification: boolean;
  canResendAt: string | null;
};

type Row = {
  phone: string;
  verifiedAt: string | null;
  smsOptIn: boolean;
  optedOutAt: string | null;
  optOutSource: string | null;
  codeHash: string | null;
  codeExpiresAt: string | null;
  codeAttempts: number;
  codesSent: number;
  windowStart: string | null;
  lastSentAt: string | null;
};

const COLUMNS = `phone_e164 AS phone, verified_at AS "verifiedAt", sms_opt_in AS "smsOptIn", opted_out_at AS "optedOutAt", opt_out_source AS "optOutSource",
  code_hash AS "codeHash", code_expires_at AS "codeExpiresAt", code_attempts AS "codeAttempts", codes_sent AS "codesSent",
  codes_window_start AS "windowStart", last_code_sent_at AS "lastSentAt"`;

/**
 * The candidate's text-message number and consent. A number is texted only after the candidate
 * proved they hold it (one-time code) and explicitly agreed to `SMS_CONSENT`; changing the
 * number resets both. Codes are HMAC'd with a server secret (a 6-digit space is too small for
 * a plain hash), bound to the account, single-use and short-lived, with attempt and send caps
 * against guessing and SMS pumping fraud.
 */
export class CandidatePhoneService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly texts: TextOutbox | null,
    private readonly pepper: string,
    private readonly now: () => number = Date.now,
  ) {}

  async get(accountId: string): Promise<PhoneView> {
    const row = await this.sql.read(async (tx) => (await tx.query<Row>(`SELECT ${COLUMNS} FROM ats_candidate_phones WHERE account_id = $1`, [accountId]))[0]);
    return this.view(row ?? null);
  }

  async startVerification(accountId: string, input: { phone: string }): Promise<PhoneView> {
    if (!this.texts) throw new ConflictError('SMS_UNAVAILABLE', 'Text messages are not available yet');
    const texts = this.texts;
    const phone = normalizePhone(input.phone);
    if (!phone) throw new ValidationError({ phone: 'Enter the number in international format, starting with + and the country code' });
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = this.now();
    const row = await this.sql.run(async (tx) => {
      const [current] = await tx.query<Row>(`SELECT ${COLUMNS} FROM ats_candidate_phones WHERE account_id = $1 FOR UPDATE`, [accountId]);
      if (current?.verifiedAt && current.phone === phone) throw new ConflictError('PHONE_ALREADY_VERIFIED', 'This number is already verified');
      if (current?.lastSentAt && now - new Date(current.lastSentAt).getTime() < RESEND_AFTER_MS) {
        throw new RateLimitError('CODE_RECENTLY_SENT', 'A code was just sent. Please wait a minute before asking for another.');
      }
      const windowOpen = current?.windowStart && now - new Date(current.windowStart).getTime() < 86_400_000;
      const sentToday = windowOpen ? (current?.codesSent ?? 0) : 0;
      if (sentToday >= MAX_CODES_PER_DAY) throw new RateLimitError('TOO_MANY_CODES', 'Too many codes requested today. Please try again tomorrow.');
      const changed = !current || current.phone !== phone;
      const [saved] = await tx.query<Row>(
        `INSERT INTO ats_candidate_phones (account_id, phone_e164, code_hash, code_expires_at, code_attempts, codes_sent, codes_window_start, last_code_sent_at)
         VALUES ($1,$2,$3,$4,0,1,$5,$5)
         ON CONFLICT (account_id) DO UPDATE SET
           phone_e164 = EXCLUDED.phone_e164, code_hash = EXCLUDED.code_hash, code_expires_at = EXCLUDED.code_expires_at, code_attempts = 0,
           codes_sent = $6, codes_window_start = $7, last_code_sent_at = EXCLUDED.last_code_sent_at,
           verified_at = CASE WHEN $8 THEN NULL ELSE ats_candidate_phones.verified_at END,
           sms_opt_in = CASE WHEN $8 THEN false ELSE ats_candidate_phones.sms_opt_in END,
           opted_in_at = CASE WHEN $8 THEN NULL ELSE ats_candidate_phones.opted_in_at END,
           updated_at = now()
         RETURNING ${COLUMNS}`,
        [
          accountId,
          phone,
          this.hash(accountId, code),
          new Date(now + CODE_TTL_MS).toISOString(),
          new Date(now).toISOString(),
          sentToday + 1,
          windowOpen ? current!.windowStart : new Date(now).toISOString(),
          changed,
        ],
      );
      if (changed) {
        await tx.query(`UPDATE ats_text_outbox SET status = 'cancelled', last_error = 'Number changed', locked_until = NULL WHERE account_id = $1 AND status = 'pending'`, [accountId]);
      }
      await texts.enqueue(tx, {
        workspaceId: null,
        accountId,
        category: SENSITIVE_TEXT_CATEGORY,
        to: phone,
        body: `Your Holqen Careers verification code is ${code}. It expires in 10 minutes. Do not share it with anyone.`,
      });
      return saved!;
    });
    return this.view(row);
  }

  async confirm(accountId: string, input: { code: string; consent: boolean }): Promise<PhoneView> {
    if (!/^\d{6}$/.test(input.code)) throw new ValidationError({ code: 'Enter the 6-digit code' });
    const result = await this.sql.run(async (tx) => {
      const [row] = await tx.query<Row>(`SELECT ${COLUMNS} FROM ats_candidate_phones WHERE account_id = $1 FOR UPDATE`, [accountId]);
      if (!row?.codeHash || !row.codeExpiresAt) return { error: new ConflictError('NO_PENDING_CODE', 'Ask for a new code first') };
      if (new Date(row.codeExpiresAt).getTime() < this.now()) return { error: new ConflictError('CODE_EXPIRED', 'That code expired. Ask for a new one.') };
      if (row.codeAttempts >= MAX_CODE_ATTEMPTS) return { error: new ConflictError('TOO_MANY_ATTEMPTS', 'Too many wrong codes. Ask for a new one.') };
      if (!safeEqual(row.codeHash, this.hash(accountId, input.code))) {
        // Committed even though the request fails, so wrong guesses always count.
        await tx.query(`UPDATE ats_candidate_phones SET code_attempts = code_attempts + 1, updated_at = now() WHERE account_id = $1`, [accountId]);
        return { error: new ValidationError({ code: 'That code is not right' }) };
      }
      const [saved] = await tx.query<Row>(
        `UPDATE ats_candidate_phones SET verified_at = now(), code_hash = NULL, code_expires_at = NULL, code_attempts = 0,
                sms_opt_in = $2, consent_version = CASE WHEN $2 THEN $3 ELSE consent_version END,
                opted_in_at = CASE WHEN $2 THEN now() ELSE opted_in_at END,
                opted_out_at = CASE WHEN $2 THEN NULL ELSE opted_out_at END, opt_out_source = CASE WHEN $2 THEN NULL ELSE opt_out_source END,
                updated_at = now()
          WHERE account_id = $1 RETURNING ${COLUMNS}`,
        [accountId, input.consent, SMS_CONSENT.version],
      );
      return { row: saved! };
    });
    if ('error' in result) throw result.error;
    return this.view(result.row);
  }

  async setOptIn(accountId: string, input: { smsOptIn: boolean; consent?: boolean }): Promise<PhoneView> {
    await this.sql.run(async (tx) => {
      const [row] = await tx.query<Row>(`SELECT ${COLUMNS} FROM ats_candidate_phones WHERE account_id = $1 FOR UPDATE`, [accountId]);
      if (!row?.verifiedAt) throw new ConflictError('PHONE_NOT_VERIFIED', 'Verify your number first');
      if (!input.smsOptIn) {
        await optOut(tx, { accountId }, 'candidate');
        return;
      }
      if (input.consent !== true) throw new ValidationError({ consent: 'Please agree to receive text messages' });
      await tx.query(
        `UPDATE ats_candidate_phones SET sms_opt_in = true, consent_version = $2, opted_in_at = now(), opted_out_at = NULL, opt_out_source = NULL, updated_at = now()
          WHERE account_id = $1`,
        [accountId, SMS_CONSENT.version],
      );
    });
    return this.get(accountId);
  }

  async remove(accountId: string): Promise<PhoneView> {
    await this.sql.run(async (tx) => {
      await optOut(tx, { accountId }, 'candidate');
      await tx.query(`UPDATE ats_text_outbox SET status = 'cancelled', last_error = 'Number removed', locked_until = NULL WHERE account_id = $1 AND status = 'pending'`, [accountId]);
      await tx.query(`DELETE FROM ats_candidate_phones WHERE account_id = $1`, [accountId]);
    });
    return this.view(null);
  }

  private hash(accountId: string, code: string): string {
    return createHmac('sha256', this.pepper).update(`${accountId}:${code}`).digest('hex');
  }

  private view(row: Row | null): PhoneView {
    const pending = Boolean(row?.codeHash && row.codeExpiresAt && new Date(row.codeExpiresAt).getTime() > this.now());
    return {
      available: this.texts !== null,
      consent: SMS_CONSENT,
      phone: row?.phone ?? null,
      verified: Boolean(row?.verifiedAt),
      smsOptIn: row?.smsOptIn ?? false,
      optedOutAt: row?.optedOutAt ?? null,
      optOutSource: row?.optOutSource ?? null,
      pendingVerification: pending,
      canResendAt: row?.lastSentAt ? new Date(new Date(row.lastSentAt).getTime() + RESEND_AFTER_MS).toISOString() : null,
    };
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
