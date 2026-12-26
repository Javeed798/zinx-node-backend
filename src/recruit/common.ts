import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { webhookData, webhookEventFor } from './domain/webhook-events.js';

export { hashToken, randomToken } from '../security/token-hash.js';

export const RECRUIT_SLUGS = {
  dashboard: 'people.recruit.dashboard',
  jobs: 'people.jobs',
  pipeline: 'people.recruit.pipeline',
  candidates: 'people.candidates',
  interviews: 'people.interviews',
  assessments: 'people.recruit.assessments',
  offers: 'people.offers',
  analytics: 'people.recruit.analytics',
  settings: 'people.recruit.settings',
  requisitions: 'people.recruit.requisitions',
  referrals: 'people.recruit.referrals',
  talent: 'people.recruit.talent',
  /** Voluntary self-identification reports: HR and admins only, never the hiring team. */
  diversity: 'people.recruit.diversity',
  /** Employee self-service: refer people and follow your referrals. */
  myReferrals: 'people.my-referrals',
} as const;

export type RecruitSlug = (typeof RECRUIT_SLUGS)[keyof typeof RECRUIT_SLUGS];

export function slugify(value: string, max = 80): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
  return slug.length > 0 ? slug : 'item';
}

export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of values) {
    const value = raw?.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (!seen.has(key)) seen.set(key, value);
  }
  return [...seen.values()];
}

export type ActorRef = {
  type: 'user' | 'candidate' | 'system';
  id: string | null;
  name?: string | null;
};

export type ApplicationEvent = {
  workspaceId: string;
  applicationId: string | null;
  candidateId: string | null;
  actor: ActorRef;
  type: string;
  fromStageId?: string | null;
  toStageId?: string | null;
  data?: Record<string, unknown>;
};

/**
 * Append-only audit trail for everything that happens to an application. Events that are
 * part of the public webhook catalog are also written to `ats_event_outbox` in the same
 * transaction (same id), so integrations see exactly the committed history.
 */
export async function recordEvent(tx: SqlExecutor, event: ApplicationEvent): Promise<void> {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO ats_application_events
       (id, workspace_id, application_id, candidate_id, actor_type, actor_id, actor_name, type, from_stage_id, to_stage_id, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      event.workspaceId,
      event.applicationId,
      event.candidateId,
      event.actor.type,
      event.actor.id,
      event.actor.name ?? null,
      event.type,
      event.fromStageId ?? null,
      event.toStageId ?? null,
      json(event.data ?? {}),
    ],
  );
  if (event.applicationId) {
    await tx.query(`UPDATE ats_applications SET last_activity_at = now() WHERE id = $1`, [event.applicationId]);
  }
  const publicType = webhookEventFor(event.type);
  if (publicType) {
    await tx.query(
      `INSERT INTO ats_event_outbox (id, workspace_id, type, payload)
       VALUES ($1, $2, $3, $4::jsonb || jsonb_build_object('jobId', (SELECT job_id FROM ats_applications WHERE id = $5::uuid)))`,
      [id, event.workspaceId, publicType, json(webhookData(publicType, event)), event.applicationId],
    );
  }
}

/** Security-relevant actions outside the application timeline (recordings, exports, code runs, hires). */
export async function audit(
  tx: SqlExecutor,
  entry: {
    workspaceId: string | null;
    actor: ActorRef;
    entity: string;
    entityId: string | null;
    action: string;
    data?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO ats_audit_log (id, workspace_id, actor_type, actor_id, entity, entity_id, action, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [randomUUID(), entry.workspaceId, entry.actor.type, entry.actor.id, entry.entity, entry.entityId, entry.action, json(entry.data ?? {})],
  );
}

export async function userName(tx: SqlExecutor, userId: string): Promise<string> {
  const rows = await tx.query<{ name: string }>(
    `SELECT trim(concat_ws(' ', first_name, last_name)) AS name FROM core_users WHERE id = $1`,
    [userId],
  );
  return rows[0]?.name || 'Team member';
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** `{{candidate.firstName}}` style interpolation; unknown variables render empty. */
export function renderTemplate(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    let current: unknown = vars;
    for (const part of path.split('.')) {
      if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part)) return '';
      current = (current as Record<string, unknown>)[part];
    }
    if (current === null || current === undefined) return '';
    return current instanceof Date ? current.toISOString() : String(current);
  });
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
}

export function textToHtml(value: string): string {
  return escapeHtml(value)
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br/>')}</p>`)
    .join('');
}
