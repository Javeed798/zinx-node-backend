import { ConflictError } from '../../errors/conflict-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { type ActorRef, audit, recordEvent } from '../common.js';
import { CANDIDATE_DATA_MAP, type CandidateTable, ERASED_NAME, EVENT_FREE_TEXT_KEYS } from './data-map.js';
import type { StoragePurgeQueue } from './storage-purge.js';

/** Identifiers resolved once, then shared by every step. */
export type ErasureContext = {
  workspaceId: string;
  /** The candidate plus any duplicates already merged into it (same person). */
  candidateIds: string[];
  applicationIds: string[];
  interviewIds: string[];
  inviteIds: string[];
  accountIds: string[];
};

type Step = (tx: SqlExecutor, ctx: ErasureContext, purge: StoragePurgeQueue) => Promise<number>;

const count = async (p: Promise<unknown[]>) => (await p).length;
const ERASED = '[erased]';

/**
 * One step per table in `CANDIDATE_DATA_MAP`. The `satisfies` clause makes the compiler reject
 * a data-map entry without a step, so the map and the implementation cannot drift apart.
 * Steps run in declaration order, which is foreign-key order: rows are detached
 * (e.g. `ats_applications.resume_id`) before the rows they point at are deleted.
 */
export const ERASURE_STEPS = {
  ats_interviews: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_interviews
            SET status = CASE WHEN status IN ('pending_schedule','scheduled') THEN 'cancelled' ELSE status END,
                cancel_reason = CASE WHEN status IN ('pending_schedule','scheduled') THEN 'Candidate data erased' ELSE cancel_reason END,
                join_token_hash = NULL, updated_at = now()
          WHERE id = ANY($1::uuid[]) RETURNING id`,
        [c.interviewIds],
      ),
    ),
  ats_interview_notes: (tx, c) => count(tx.query(`DELETE FROM ats_interview_notes WHERE interview_id = ANY($1::uuid[]) RETURNING interview_id`, [c.interviewIds])),
  ats_room_files: async (tx, c, purge) => {
    const rows = await tx.query<{ storageKey: string | null }>(`DELETE FROM ats_room_files WHERE interview_id = ANY($1::uuid[]) RETURNING storage_key AS "storageKey"`, [c.interviewIds]);
    await purge.enqueue(tx, rows.map((r) => r.storageKey).filter((k): k is string => Boolean(k)), 'candidate erased');
    return rows.length;
  },
  ats_room_messages: (tx, c) =>
    count(tx.query(`UPDATE ats_room_messages SET body = $2, file = NULL, sender_name = CASE WHEN sender_type = 'candidate' THEN NULL ELSE sender_name END WHERE interview_id = ANY($1::uuid[]) RETURNING id`, [c.interviewIds, ERASED])),
  ats_recordings: (tx, c) =>
    count(tx.query(`UPDATE ats_recordings SET retention_until = current_date - 1 WHERE interview_id = ANY($1::uuid[]) AND deleted_at IS NULL RETURNING id`, [c.interviewIds])),
  ats_code_snapshots: (tx, c) =>
    count(
      tx.query(
        `DELETE FROM ats_code_snapshots WHERE session_id IN (SELECT id FROM ats_code_sessions WHERE interview_id = ANY($1::uuid[]) OR invite_id = ANY($2::uuid[])) RETURNING id`,
        [c.interviewIds, c.inviteIds],
      ),
    ),
  ats_code_sessions: (tx, c) =>
    count(tx.query(`UPDATE ats_code_sessions SET ydoc = NULL, files = '[]'::jsonb, updated_at = now() WHERE interview_id = ANY($1::uuid[]) OR invite_id = ANY($2::uuid[]) RETURNING id`, [c.interviewIds, c.inviteIds])),
  ats_code_executions: (tx, c) =>
    count(tx.query(`UPDATE ats_code_executions SET stdout = NULL, stderr = NULL WHERE interview_id = ANY($1::uuid[]) OR invite_id = ANY($2::uuid[]) RETURNING id`, [c.interviewIds, c.inviteIds])),
  ats_proctor_snapshots: async (tx, c, purge) => {
    const rows = await tx.query<{ storageKey: string }>(`DELETE FROM ats_proctor_snapshots WHERE invite_id = ANY($1::uuid[]) RETURNING storage_key AS "storageKey"`, [c.inviteIds]);
    await purge.enqueue(tx, rows.map((r) => r.storageKey), 'candidate erased');
    return rows.length;
  },
  ats_attempt_sessions: (tx, c) => count(tx.query(`DELETE FROM ats_attempt_sessions WHERE invite_id = ANY($1::uuid[]) RETURNING id`, [c.inviteIds])),
  ats_proctor_actions: (tx, c) => count(tx.query(`DELETE FROM ats_proctor_actions WHERE invite_id = ANY($1::uuid[]) RETURNING id`, [c.inviteIds])),
  ats_code_fingerprints: (tx, c) => count(tx.query(`DELETE FROM ats_code_fingerprints WHERE invite_id = ANY($1::uuid[]) RETURNING invite_id`, [c.inviteIds])),
  ats_referrals: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_referrals SET candidate_name = $3, candidate_email = 'erased+' || id || '@invalid', candidate_phone = NULL, linkedin_url = NULL,
                relationship = NULL, note = NULL, updated_at = now()
          WHERE candidate_id = ANY($1::uuid[]) OR application_id = ANY($2::uuid[]) RETURNING id`,
        [c.candidateIds, c.applicationIds, ERASED],
      ),
    ),
  ats_talent_pool_members: (tx, c) => count(tx.query(`DELETE FROM ats_talent_pool_members WHERE candidate_id = ANY($1::uuid[]) RETURNING pool_id`, [c.candidateIds])),
  ats_nurture_enrollments: (tx, c) => count(tx.query(`DELETE FROM ats_nurture_enrollments WHERE candidate_id = ANY($1::uuid[]) RETURNING id`, [c.candidateIds])),
  ats_survey_invites: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_survey_invites
            SET comment = NULL, token_hash = 'erased:' || id, expires_at = LEAST(expires_at, now()),
                answers = (SELECT jsonb_object_agg(key, value) FROM jsonb_each(COALESCE(answers, '{}'::jsonb)) WHERE jsonb_typeof(value) = 'number')
          WHERE candidate_id = ANY($1::uuid[]) RETURNING id`,
        [c.candidateIds],
      ),
    ),
  ats_diversity_responses: (tx, c) => count(tx.query(`DELETE FROM ats_diversity_responses WHERE application_id = ANY($1::uuid[]) RETURNING application_id`, [c.applicationIds])),
  ats_background_checks: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_background_checks
            SET status = CASE WHEN status IN ('consent_pending','in_progress') THEN 'cancelled' ELSE status END,
                checks = (SELECT COALESCE(jsonb_agg(item - 'note'), '[]'::jsonb) FROM jsonb_array_elements(checks) item),
                result_summary = NULL, consent_name = NULL, external_ref = NULL, consent_token_hash = NULL, updated_at = now()
          WHERE candidate_id = ANY($1::uuid[]) RETURNING id`,
        [c.candidateIds],
      ),
    ),
  ats_reference_checks: (tx, c) => count(tx.query(`DELETE FROM ats_reference_checks WHERE candidate_id = ANY($1::uuid[]) RETURNING id`, [c.candidateIds])),
  ats_communication_clicks: (tx, c) =>
    count(
      tx.query(
        `DELETE FROM ats_communication_clicks WHERE communication_id IN (SELECT id FROM ats_communications WHERE candidate_id = ANY($1::uuid[])) RETURNING communication_id`,
        [c.candidateIds],
      ),
    ),
  ats_assessment_invites: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_assessment_invites
            SET status = CASE WHEN status IN ('invited','started') THEN 'cancelled' ELSE status END,
                answers = '{}'::jsonb, breakdown = '[]'::jsonb, integrity = '{}'::jsonb, proctoring = '{}'::jsonb, activity = '{}'::jsonb, reviewer_notes = NULL,
                token_hash = 'erased:' || id, updated_at = now()
          WHERE id = ANY($1::uuid[]) RETURNING id`,
        [c.inviteIds],
      ),
    ),
  ats_feedback: (tx, c) =>
    count(tx.query(`UPDATE ats_feedback SET strengths = NULL, improvements = NULL, summary = NULL, updated_at = now() WHERE application_id = ANY($1::uuid[]) RETURNING id`, [c.applicationIds])),
  ats_offers: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_offers
            SET status = CASE WHEN status IN ('draft','pending_approval','approved','rejected','sent') THEN 'withdrawn' ELSE status END,
                letter_html = NULL, attachments = '[]'::jsonb, decline_reason = NULL, response_token_hash = NULL, updated_at = now()
          WHERE application_id = ANY($1::uuid[]) RETURNING id`,
        [c.applicationIds],
      ),
    ),
  ats_scheduling_links: (tx, c) =>
    count(tx.query(`UPDATE ats_scheduling_links SET expires_at = LEAST(expires_at, now()), token_hash = 'erased:' || id WHERE application_id = ANY($1::uuid[]) RETURNING id`, [c.applicationIds])),
  ats_mail_outbox: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_mail_outbox
            SET status = CASE WHEN status IN ('pending','sending') THEN 'cancelled' ELSE status END,
                to_address = 'erased@invalid', subject = $3, text_body = $3, html_body = NULL, ics = NULL, locked_until = NULL
          WHERE application_id = ANY($1::uuid[])
             OR communication_id IN (SELECT id FROM ats_communications WHERE candidate_id = ANY($2::uuid[]))
          RETURNING id`,
        [c.applicationIds, c.candidateIds, ERASED],
      ),
    ),
  ats_text_outbox: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_text_outbox
            SET status = CASE WHEN status IN ('pending','sending') THEN 'cancelled' ELSE status END,
                to_address = '+0', body = $3, locked_until = NULL
          WHERE workspace_id = $4
            AND (application_id = ANY($1::uuid[]) OR communication_id IN (SELECT id FROM ats_communications WHERE candidate_id = ANY($2::uuid[])))
          RETURNING id`,
        [c.applicationIds, c.candidateIds, ERASED, c.workspaceId],
      ),
    ),
  ats_communications: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_communications SET to_address = 'erased@invalid', subject = $2, body = $2, error = NULL,
                status = CASE WHEN status = 'queued' THEN 'skipped' ELSE status END
          WHERE candidate_id = ANY($1::uuid[]) RETURNING id`,
        [c.candidateIds, ERASED],
      ),
    ),
  ats_notes: (tx, c) =>
    count(tx.query(`DELETE FROM ats_notes WHERE candidate_id = ANY($1::uuid[]) OR application_id = ANY($2::uuid[]) RETURNING id`, [c.candidateIds, c.applicationIds])),
  ats_candidate_notifications: (tx, c) =>
    count(tx.query(`DELETE FROM ats_candidate_notifications WHERE workspace_id = $1 AND account_id = ANY($2::uuid[]) RETURNING id`, [c.workspaceId, c.accountIds])),
  ats_application_events: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_application_events
            SET actor_name = CASE WHEN actor_type = 'candidate' THEN NULL ELSE actor_name END,
                actor_id = CASE WHEN actor_type = 'candidate' THEN NULL ELSE actor_id END,
                data = data - $2::text[]
          WHERE candidate_id = ANY($1::uuid[]) RETURNING id`,
        [c.candidateIds, [...EVENT_FREE_TEXT_KEYS]],
      ),
    ),
  // Resumes before applications/candidates: collect keys while the rows still exist.
  ats_applications: async (tx, c, purge) => {
    // Referenced files go to the purge queue, which only deletes them once nothing else points at them.
    const refs = await tx.query<{ storageKey: string }>(
      `SELECT DISTINCT r.storage_key AS "storageKey" FROM ats_applications a JOIN ats_resumes r ON r.id = a.resume_id
        WHERE a.id = ANY($1::uuid[]) AND r.storage_key IS NOT NULL`,
      [c.applicationIds],
    );
    const updated = await count(
      tx.query(
        `UPDATE ats_applications
            SET status = CASE WHEN status = 'active' THEN 'withdrawn' ELSE status END,
                withdrawn_at = CASE WHEN status = 'active' THEN now() ELSE withdrawn_at END,
                profile_snapshot = '{}'::jsonb, answers = '{}'::jsonb, cover_letter = NULL, documents = '[]'::jsonb,
                expected_salary = NULL, notice_period_days = NULL, rejection_note = NULL, match_report = '{}'::jsonb,
                resume_id = NULL, account_id = NULL, updated_at = now()
          WHERE id = ANY($1::uuid[]) RETURNING id`,
        [c.applicationIds],
      ),
    );
    await purge.enqueue(tx, refs.map((r) => r.storageKey), 'detached from erased application');
    return updated;
  },
  ats_resumes: async (tx, c, purge) => {
    const rows = await tx.query<{ storageKey: string | null }>(
      `DELETE FROM ats_resumes WHERE candidate_id = ANY($1::uuid[]) RETURNING storage_key AS "storageKey"`,
      [c.candidateIds],
    );
    await purge.enqueue(tx, rows.map((r) => r.storageKey).filter((k): k is string => Boolean(k)), 'candidate erased');
    return rows.length;
  },
  ats_candidates: (tx, c) =>
    count(
      tx.query(
        `UPDATE ats_candidates
            SET first_name = $2, last_name = $3, email = 'erased+' || id || '@invalid', phone = NULL, photo_url = NULL, headline = NULL,
                current_company = NULL, current_designation = NULL, location = NULL, total_experience_years = NULL,
                skills = '{}', education = '[]'::jsonb, experience = '[]'::jsonb, certifications = '[]'::jsonb, links = '{}'::jsonb,
                tags = '{}', source_detail = NULL, account_id = NULL, consent_at = NULL,
                erased_at = now(), deleted_at = COALESCE(deleted_at, now()), updated_at = now()
          WHERE id = ANY($1::uuid[]) RETURNING id`,
        [c.candidateIds, ERASED_NAME.first, ERASED_NAME.last],
      ),
    ),
  ats_privacy_requests: (tx, c) =>
    count(tx.query(`UPDATE ats_privacy_requests SET status = 'completed', resolved_at = now() WHERE candidate_id = ANY($1::uuid[]) AND status = 'pending' RETURNING id`, [c.candidateIds])),
  ats_audit_log: null,
  ats_hires: null,
  ats_employee_backgrounds: null,
  ats_event_outbox: null,
  // Account-scope tables are handled by `AccountEraser`.
  ats_candidate_accounts: null,
  ats_candidate_profiles: null,
  ats_candidate_sessions: null,
  ats_candidate_tokens: null,
  ats_job_alerts: null,
  ats_saved_jobs: null,
  ats_candidate_phones: null,
} satisfies Record<CandidateTable, Step | null>;

export type ErasureReport = { candidateId: string; erasedAt: string; affected: Partial<Record<CandidateTable, number>> };

/**
 * Erases one workspace's data about a candidate in the caller's transaction.
 * Hired candidates are refused (their data now belongs to the employee record).
 */
export class CandidateEraser {
  constructor(private readonly purge: StoragePurgeQueue) {}

  async erase(tx: SqlExecutor, workspaceId: string, candidateId: string, by: ActorRef, reason: string): Promise<ErasureReport> {
    const ctx = await this.context(tx, workspaceId, candidateId);
    const affected: Partial<Record<CandidateTable, number>> = {};
    for (const [table, step] of Object.entries(ERASURE_STEPS) as [CandidateTable, Step | null][]) {
      if (step && CANDIDATE_DATA_MAP[table].scope === 'workspace') affected[table] = await step(tx, ctx, this.purge);
    }
    await recordEvent(tx, { workspaceId, applicationId: null, candidateId, actor: { type: by.type, id: by.id }, type: 'erased', data: { candidates: ctx.candidateIds.length } });
    await audit(tx, { workspaceId, actor: by, entity: 'candidate', entityId: candidateId, action: 'erased', data: { reason: reason.slice(0, 200), affected } });
    return { candidateId, erasedAt: new Date().toISOString(), affected };
  }

  private async context(tx: SqlExecutor, workspaceId: string, candidateId: string): Promise<ErasureContext> {
    const people = await tx.query<{ id: string; accountId: string | null; erasedAt: string | null }>(
      `SELECT id, account_id AS "accountId", erased_at AS "erasedAt" FROM ats_candidates
        WHERE workspace_id = $1 AND (id = $2 OR merged_into_id = $2)
        FOR UPDATE`,
      [workspaceId, candidateId],
    );
    if (!people.some((p) => p.id === candidateId)) throw new ConflictError('CANDIDATE_NOT_FOUND', 'Candidate not found in this workspace');
    const candidateIds = people.map((p) => p.id);
    const hired = await tx.query(`SELECT 1 FROM ats_applications WHERE candidate_id = ANY($1::uuid[]) AND status = 'hired' LIMIT 1`, [candidateIds]);
    if (hired[0]) throw new ConflictError('CANDIDATE_HIRED', 'Hired candidates are part of the employee record; handle erasure under HR retention rules');
    const applications = await tx.query<{ id: string; accountId: string | null }>(
      `SELECT id, account_id AS "accountId" FROM ats_applications WHERE candidate_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [candidateIds],
    );
    const applicationIds = applications.map((a) => a.id);
    const interviews = await tx.query<{ id: string }>(`SELECT id FROM ats_interviews WHERE application_id = ANY($1::uuid[]) OR candidate_id = ANY($2::uuid[])`, [applicationIds, candidateIds]);
    const invites = await tx.query<{ id: string }>(`SELECT id FROM ats_assessment_invites WHERE application_id = ANY($1::uuid[]) OR candidate_id = ANY($2::uuid[])`, [applicationIds, candidateIds]);
    const accountIds = [...new Set([...people.map((p) => p.accountId), ...applications.map((a) => a.accountId)].filter((v): v is string => Boolean(v)))];
    return { workspaceId, candidateIds, applicationIds, interviewIds: interviews.map((i) => i.id), inviteIds: invites.map((i) => i.id), accountIds };
  }
}

