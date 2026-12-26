import { describe, expect, it } from 'vitest';

import {
  DEFAULT_POLICY,
  emailSendAt,
  quietHoursRelease,
  SMS_FOOTER,
  SMS_TEMPLATES,
  smsContent,
  smsSendAt,
  withSignature,
} from '../../src/recruit/messaging/comms-policy.js';
import { fitSms, maskPhone, normalizePhone, parseKeyword, PermanentTextError, smsSize } from '../../src/recruit/messaging/text-channel.js';
import { TwilioSmsChannel, twilioSignature } from '../../src/recruit/messaging/twilio-sms.channel.js';

describe('phone numbers', () => {
  it('accepts international formats only', () => {
    expect(normalizePhone('+91 98765 43210')).toBe('+919876543210');
    expect(normalizePhone('0044 (20) 7946-0958')).toBe('+442079460958');
    expect(normalizePhone('+1-415-555-0100')).toBe('+14155550100');
    for (const bad of ['98765 43210', '+0123456789', '+1', '+12345678901234567', '+1 415 555 0100 ext 2', 'abc', '+1+415']) expect(normalizePhone(bad), bad).toBeNull();
  });

  it('masks numbers for logs', () => {
    expect(maskPhone('+919876543210')).toBe('+91•••••••210');
  });

  it('recognises carrier opt-out and opt-in keywords', () => {
    for (const w of ['STOP', 'stop', ' Stop. ', 'UNSUBSCRIBE', 'cancel', 'QUIT']) expect(parseKeyword(w), w).toBe('stop');
    for (const w of ['START', 'unstop', 'Yes']) expect(parseKeyword(w), w).toBe('start');
    for (const w of ['stop sending me these please', 'Thanks!', '']) expect(parseKeyword(w), w).toBeNull();
  });
});

describe('SMS sizing', () => {
  it('counts GSM-7 segments, with extension characters as two units', () => {
    expect(smsSize('a'.repeat(160))).toEqual({ encoding: 'gsm7', units: 160, segments: 1 });
    expect(smsSize('a'.repeat(161)).segments).toBe(2);
    expect(smsSize('a'.repeat(306)).segments).toBe(2);
    expect(smsSize('€'.repeat(80))).toEqual({ encoding: 'gsm7', units: 160, segments: 1 });
  });

  it('switches to UCS-2 for anything outside GSM-7', () => {
    expect(smsSize('Interview at 10:00 ✅')).toMatchObject({ encoding: 'ucs2', segments: 1 });
    expect(smsSize('…'.repeat(71)).segments).toBe(2);
  });

  it('shortens content but always keeps the footer within the segment budget', () => {
    const text = fitSms(`Interview details ${'x'.repeat(600)} https://app.test/i/1`, SMS_FOOTER, 3);
    expect(text.endsWith(`\n${SMS_FOOTER}`)).toBe(true);
    expect(smsSize(text)).toMatchObject({ encoding: 'gsm7' });
    expect(smsSize(text).segments).toBeLessThanOrEqual(3);
    expect(text).toContain('...');
    expect(fitSms('Short', SMS_FOOTER)).toBe(`Short\n${SMS_FOOTER}`);
  });
});

describe('quiet hours', () => {
  const night = { start: '20:00', end: '08:00' };

  it('holds until the end of a window that wraps midnight (workspace timezone)', () => {
    // 22:30 in Kolkata (UTC+5:30) → released 08:00 next day local = 02:30Z.
    expect(quietHoursRelease(new Date('2027-03-01T17:00:00Z'), night, 'Asia/Kolkata')?.toISOString()).toBe('2027-03-02T02:30:00.000Z');
    // 06:00 local, after midnight → 08:00 the same day.
    expect(quietHoursRelease(new Date('2027-03-01T00:30:00Z'), night, 'Asia/Kolkata')?.toISOString()).toBe('2027-03-01T02:30:00.000Z');
    expect(quietHoursRelease(new Date('2027-03-01T06:00:00Z'), night, 'Asia/Kolkata')).toBeNull();
  });

  it('handles same-day windows and DST', () => {
    const lunch = { start: '12:00', end: '13:00' };
    expect(quietHoursRelease(new Date('2027-03-01T12:30:00Z'), lunch, 'UTC')?.toISOString()).toBe('2027-03-01T13:00:00.000Z');
    expect(quietHoursRelease(new Date('2027-03-01T13:00:00Z'), lunch, 'UTC')).toBeNull();
    // New York springs forward on 2027-03-14: 08:00 EDT is 12:00Z.
    expect(quietHoursRelease(new Date('2027-03-14T05:00:00Z'), night, 'America/New_York')?.toISOString()).toBe('2027-03-14T12:00:00.000Z');
  });

  it('holds non-urgent email only', () => {
    const policy = { ...DEFAULT_POLICY, quietHours: night, timezone: 'UTC' };
    const now = new Date('2027-03-01T22:00:00Z');
    expect(emailSendAt(policy, 'rejected', now, now)?.toISOString()).toBe('2027-03-02T08:00:00.000Z');
    expect(emailSendAt(policy, 'custom', now, now)?.toISOString()).toBe('2027-03-02T08:00:00.000Z');
    expect(emailSendAt(policy, 'interview_invite', now, now)).toBeNull();
    expect(emailSendAt(policy, 'auth', now, now)).toBeNull();
    expect(emailSendAt(DEFAULT_POLICY, 'rejected', now, now)).toBeNull();
    // A delayed rejection that lands in quiet hours moves to their end.
    const day = new Date('2027-03-01T15:00:00Z');
    expect(emailSendAt(policy, 'rejected', new Date('2027-03-01T21:00:00Z'), day)?.toISOString()).toBe('2027-03-02T08:00:00.000Z');
    expect(emailSendAt(policy, 'rejected', new Date('2027-03-01T17:00:00Z'), day)?.toISOString()).toBe('2027-03-01T17:00:00.000Z');
  });

  it('texts default to a 21:00 to 08:00 quiet window, except urgent ones', () => {
    const late = new Date('2027-03-01T23:00:00Z');
    expect(smsSendAt(DEFAULT_POLICY, 'offer', late)?.toISOString()).toBe('2027-03-02T08:00:00.000Z');
    expect(smsSendAt(DEFAULT_POLICY, 'interview_reminder', late)).toBeNull();
    expect(smsSendAt(DEFAULT_POLICY, 'auth', late)).toBeNull();
    expect(smsSendAt(DEFAULT_POLICY, 'offer', new Date('2027-03-01T10:00:00Z'))).toBeNull();
  });
});

describe('message content', () => {
  it('renders short texts only for whitelisted categories', () => {
    const text = smsContent('interview_invite', { company: { name: 'Acme' }, job: { title: 'SRE' }, interview: { when: 'Tue 5 Jan, 10:00', link: 'https://app.test/i/1' } });
    expect(text).toBe('Acme: interview for SRE on Tue 5 Jan, 10:00. Details: https://app.test/i/1');
    expect(smsContent('rejected', {})).toBeNull();
    expect(smsContent('custom', {})).toBeNull();
    expect(Object.keys(SMS_TEMPLATES)).not.toContain('rejected');
  });

  it('appends the workspace signature except on account mail', () => {
    const policy = { ...DEFAULT_POLICY, signature: 'The Acme talent team' };
    expect(withSignature('Hi Ada', policy, 'shortlisted')).toBe('Hi Ada\n\nThe Acme talent team');
    expect(withSignature('Your code', policy, 'auth')).toBe('Your code');
    expect(withSignature('Hi', DEFAULT_POLICY, 'shortlisted')).toBe('Hi');
  });
});

describe('Twilio adapter', () => {
  it('matches the request signature example in Twilio’s security docs', () => {
    const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' };
    const signature = twilioSignature('12345', 'https://mycompany.com/myapp.php?foo=1&bar=2', params);
    expect(signature).toBe('0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
    const channel = new TwilioSmsChannel({ accountSid: 'AC1', authToken: '12345', from: '+15005550006' });
    expect(channel.verifyWebhook({ url: 'https://mycompany.com/myapp.php?foo=1&bar=2', params, signature })).toBe(true);
    expect(channel.verifyWebhook({ url: 'https://mycompany.com/myapp.php?foo=1&bar=2', params: { ...params, Digits: '9999' }, signature })).toBe(false);
    expect(channel.verifyWebhook({ url: 'https://evil.test/myapp.php?foo=1&bar=2', params, signature })).toBe(false);
    expect(channel.verifyWebhook({ url: 'https://mycompany.com/myapp.php?foo=1&bar=2', params, signature: null })).toBe(false);
  });

  it('sends through the Messaging Service with a status callback', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const channel = new TwilioSmsChannel({ accountSid: 'AC1', authToken: 'tok', from: '+15005550006', messagingServiceSid: 'MG1' }, async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ sid: 'SM1', status: 'queued' }), { status: 201 });
    });
    expect(await channel.send({ to: '+14155550100', body: 'Hi', statusCallbackUrl: 'https://api.test/cb' })).toEqual({ providerMessageId: 'SM1' });
    expect(calls[0]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    const form = new URLSearchParams(String(calls[0]!.init?.body));
    expect(Object.fromEntries(form)).toEqual({ To: '+14155550100', Body: 'Hi', MessagingServiceSid: 'MG1', StatusCallback: 'https://api.test/cb' });
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('AC1:tok').toString('base64')}`);
  });

  it('separates permanent refusals from retryable failures', async () => {
    const replying = (status: number, body: object) => new TwilioSmsChannel({ accountSid: 'AC1', authToken: 't', from: '+15005550006' }, async () => new Response(JSON.stringify(body), { status }));
    const optedOut = await replying(400, { code: 21610, message: 'Attempt to send to unsubscribed recipient' }).send({ to: '+1', body: 'x', statusCallbackUrl: null }).catch((e: unknown) => e);
    expect(optedOut).toBeInstanceOf(PermanentTextError);
    expect((optedOut as PermanentTextError).optedOut).toBe(true);
    const invalid = await replying(400, { code: 21211, message: "The 'To' number is not valid" }).send({ to: '+1', body: 'x', statusCallbackUrl: null }).catch((e: unknown) => e);
    expect(invalid).toBeInstanceOf(PermanentTextError);
    expect((invalid as PermanentTextError).optedOut).toBe(false);
    const throttled = await replying(429, { code: 20429, message: 'Too Many Requests' }).send({ to: '+1', body: 'x', statusCallbackUrl: null }).catch((e: unknown) => e);
    expect(throttled).toBeInstanceOf(Error);
    expect(throttled).not.toBeInstanceOf(PermanentTextError);
  });

  it('maps delivery receipts and ignores intermediate states', () => {
    const channel = new TwilioSmsChannel({ accountSid: 'AC1', authToken: 't', from: '+15005550006' });
    expect(channel.parseReceipt({ MessageSid: 'SM1', MessageStatus: 'delivered' })).toEqual({ providerMessageId: 'SM1', status: 'delivered', error: null });
    expect(channel.parseReceipt({ MessageSid: 'SM1', MessageStatus: 'undelivered', ErrorCode: '30005' })).toEqual({ providerMessageId: 'SM1', status: 'undelivered', error: 'carrier error 30005' });
    expect(channel.parseReceipt({ MessageSid: 'SM1', MessageStatus: 'queued' })).toBeNull();
    expect(channel.parseInbound({ From: '+14155550100', Body: 'STOP' })).toEqual({ from: '+14155550100', body: 'STOP' });
  });
});
