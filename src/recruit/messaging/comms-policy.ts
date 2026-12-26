import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { renderTemplate } from '../common.js';
import { hhmmToMinutes, localParts, safeTimezone, zonedToUtc, addDaysYmd } from '../scheduling/time.js';

export type QuietHours = { start: string; end: string };

/** A workspace's communication rules, read once per send from `ats_workspace_settings`. */
export type CommsPolicy = {
  timezone: string;
  quietHours: QuietHours | null;
  autoAcknowledge: boolean;
  signature: string | null;
  fromName: string | null;
  replyTo: string | null;
  smsEnabled: boolean;
};

export const DEFAULT_POLICY: CommsPolicy = {
  timezone: 'UTC',
  quietHours: null,
  autoAcknowledge: true,
  signature: null,
  fromName: null,
  replyTo: null,
  smsEnabled: false,
};

/** Time-critical messages, never held by quiet hours: the candidate has to act on them. */
export const URGENT_CATEGORIES: ReadonlySet<string> = new Set([
  'auth',
  'interview_invite',
  'interview_rescheduled',
  'interview_cancelled',
  'interview_reminder',
  'offer',
  'assessment_invite',
  'self_schedule',
]);

/**
 * Text messages go only to people who verified their number and opted in, only for these
 * categories (never rejections or marketing), each with a short template that links to the
 * full message. Texts outside `SMS_ANYTIME` wait for the end of the workspace's quiet hours
 * (or 21:00 to 08:00 when none are set): a text wakes people where an email does not.
 */
export const SMS_TEMPLATES: Readonly<Record<string, string>> = {
  interview_invite: '{{company.name}}: interview for {{job.title}} on {{interview.when}}. Details: {{interview.link}}',
  interview_rescheduled: '{{company.name}}: your {{job.title}} interview moved to {{interview.when}}. Details: {{interview.link}}',
  interview_cancelled: '{{company.name}}: your {{job.title}} interview on {{interview.when}} was cancelled. We will be in touch.',
  interview_reminder: 'Reminder: {{job.title}} interview with {{company.name}} at {{interview.when}}. Join: {{interview.link}}',
  self_schedule: '{{company.name}}: pick a time for your {{job.title}} interview: {{schedule.link}}',
  assessment_invite: '{{company.name}}: your assessment "{{assessment.name}}" is ready. Due {{assessment.deadline}}: {{assessment.link}}',
  offer: '{{company.name}} sent you an offer for {{job.title}}. Review it here: {{offer.link}}',
};

export const SMS_ANYTIME: ReadonlySet<string> = new Set(['auth', 'interview_reminder', 'interview_cancelled']);

const DEFAULT_SMS_QUIET: QuietHours = { start: '21:00', end: '08:00' };

export const SMS_FOOTER = 'Reply STOP to opt out.';

export async function loadCommsPolicy(tx: SqlExecutor, workspaceId: string): Promise<CommsPolicy> {
  const [row] = await tx.query<{ timezone: string | null; comms: Record<string, unknown> | null; smsEnabled: boolean | null }>(
    `SELECT w.timezone, s.comms, s.sms_enabled AS "smsEnabled"
       FROM core_workspaces w LEFT JOIN ats_workspace_settings s ON s.workspace_id = w.id
      WHERE w.id = $1`,
    [workspaceId],
  );
  if (!row) return DEFAULT_POLICY;
  const comms = row.comms ?? {};
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const quiet = comms.quietHours as QuietHours | null | undefined;
  return {
    timezone: safeTimezone(row.timezone),
    quietHours: quiet && /^\d{2}:\d{2}$/.test(quiet.start) && /^\d{2}:\d{2}$/.test(quiet.end) && quiet.start !== quiet.end ? quiet : null,
    autoAcknowledge: comms.autoAcknowledge !== false,
    signature: text(comms.signature),
    fromName: text(comms.fromName),
    replyTo: text(comms.replyTo),
    smsEnabled: row.smsEnabled === true,
  };
}

/**
 * If `at` falls inside the quiet window (wall clock in `timeZone`), the instant the window
 * ends; otherwise null. Windows may wrap midnight (20:00 to 08:00).
 */
export function quietHoursRelease(at: Date, quiet: QuietHours | null, timeZone: string): Date | null {
  if (!quiet) return null;
  const start = hhmmToMinutes(quiet.start);
  const end = hhmmToMinutes(quiet.end);
  if (start === end) return null;
  const local = localParts(at, timeZone);
  const now = local.minutes;
  const wraps = start > end;
  const inside = wraps ? now >= start || now < end : now >= start && now < end;
  if (!inside) return null;
  const endDay = wraps && now >= start ? addDaysYmd(local.ymd, 1) : local.ymd;
  return zonedToUtc(endDay, end, timeZone);
}

/** When an email may go out: as requested, but non-urgent mail is held through quiet hours. */
export function emailSendAt(policy: CommsPolicy, category: string, requested: Date, now = new Date()): Date | null {
  const at = requested.getTime() > now.getTime() ? requested : now;
  const release = URGENT_CATEGORIES.has(category) ? null : quietHoursRelease(at, policy.quietHours, policy.timezone);
  const final = release ?? at;
  return final.getTime() > now.getTime() + 1_000 ? final : null;
}

export function smsSendAt(policy: CommsPolicy, category: string, now = new Date()): Date | null {
  if (SMS_ANYTIME.has(category)) return null;
  return quietHoursRelease(now, policy.quietHours ?? DEFAULT_SMS_QUIET, policy.timezone);
}

export function withSignature(body: string, policy: CommsPolicy, category: string): string {
  if (!policy.signature || category === 'auth') return body;
  return `${body.trimEnd()}\n\n${policy.signature}`;
}

/** Short text for `category`, or null when the category is never texted. */
export function smsContent(category: string, vars: Record<string, unknown>): string | null {
  const template = SMS_TEMPLATES[category];
  if (!template) return null;
  return renderTemplate(template, vars).replace(/\s+/g, ' ').trim();
}
