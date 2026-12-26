import { describe, expect, it } from 'vitest';

import { backoffMs, nextAfterFailure, toMailMessage } from '../../src/recruit/infra/mail-outbox.js';

const mid = () => 0.5;

describe('mail outbox backoff', () => {
  it('doubles from 30s and caps at 6h', () => {
    expect(backoffMs(1, mid)).toBe(30_000);
    expect(backoffMs(2, mid)).toBe(60_000);
    expect(backoffMs(3, mid)).toBe(120_000);
    expect(backoffMs(30, mid)).toBe(6 * 3_600_000);
  });

  it('applies bounded ±20% jitter', () => {
    expect(backoffMs(1, () => 0)).toBe(24_000);
    expect(backoffMs(1, () => 1)).toBe(36_000);
  });

  it('is monotonic in the attempt number for a fixed jitter', () => {
    let previous = 0;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const delay = backoffMs(attempt, mid);
      expect(delay).toBeGreaterThanOrEqual(previous);
      previous = delay;
    }
  });

  it('retries until max attempts, then fails permanently', () => {
    expect(nextAfterFailure(1, 6, mid)).toEqual({ status: 'pending', delayMs: 30_000 });
    expect(nextAfterFailure(5, 6, mid).status).toBe('pending');
    expect(nextAfterFailure(6, 6, mid)).toEqual({ status: 'failed' });
    expect(nextAfterFailure(9, 6, mid)).toEqual({ status: 'failed' });
  });
});

describe('outbox row → mail message', () => {
  const base = { to: 'a@example.com', subject: 'Hi', text: 'Body', html: null, ics: null, attachIcs: false };

  it('omits optional parts when absent', () => {
    expect(toMailMessage(base)).toEqual({ to: 'a@example.com', subject: 'Hi', text: 'Body' });
  });

  it('adds the calendar part, and the attachment only when requested', () => {
    const ics = { method: 'REQUEST' as const, content: 'BEGIN:VCALENDAR' };
    const plain = toMailMessage({ ...base, ics });
    expect(plain.icalEvent).toEqual(ics);
    expect(plain.attachments).toBeUndefined();
    const attached = toMailMessage({ ...base, ics, attachIcs: true });
    expect(attached.attachments?.[0]).toMatchObject({ filename: 'invite.ics', contentType: 'text/calendar; method=REQUEST' });
  });

  it('accepts ics stored as a JSON string (pg returns jsonb as text in some drivers)', () => {
    const msg = toMailMessage({ ...base, ics: JSON.stringify({ method: 'CANCEL', content: 'X' }) });
    expect(msg.icalEvent).toEqual({ method: 'CANCEL', content: 'X' });
  });
});
