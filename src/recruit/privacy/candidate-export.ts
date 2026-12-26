import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { candidateFacingStatus } from '../application-core.js';

export const EXPORT_FORMAT_VERSION = '1';

/** Runs queries one after another: a transaction owns a single connection, which cannot pipeline. */
async function inOrder<T extends unknown[]>(thunks: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  const out: unknown[] = [];
  for (const thunk of thunks as Array<() => Promise<unknown>>) out.push(await thunk());
  return out as T;
}

/**
 * Data-subject access export of everything one workspace holds about a candidate
 * (GDPR Art. 15 / DPDP s.11). Secrets (token hashes, password hashes) are never exported.
 */
export async function exportWorkspaceCandidate(tx: SqlExecutor, workspaceId: string, candidateId: string) {
  const ids = (await tx.query<{ id: string }>(`SELECT id FROM ats_candidates WHERE workspace_id = $1 AND (id = $2 OR merged_into_id = $2)`, [workspaceId, candidateId])).map((r) => r.id);
  const q = <T extends Record<string, unknown>>(sql: string, params: unknown[] = [ids]) => tx.query<T>(sql, params);
  const [candidate] = await q(
    `SELECT id, first_name AS "firstName", last_name AS "lastName", email, phone, photo_url AS "photoUrl", headline, current_company AS "currentCompany",
            current_designation AS "currentDesignation", location, total_experience_years AS "totalExperienceYears", skills, education, experience,
            certifications, links, source, source_detail AS "sourceDetail", tags, consent_at AS "consentAt", created_at AS "createdAt", updated_at AS "updatedAt"
       FROM ats_candidates WHERE id = $1`,
    [candidateId],
  );
  const applications = await q(
    `SELECT a.id, j.title AS "jobTitle", a.status, s.name AS "stage", a.source, a.applied_at AS "appliedAt", a.answers, a.cover_letter AS "coverLetter",
            a.expected_salary AS "expectedSalary", a.salary_currency AS "salaryCurrency", a.notice_period_days AS "noticePeriodDays",
            a.match_score AS "matchScore", a.rating, a.rejection_note AS "rejectionNote", a.rejected_at AS "rejectedAt", a.withdrawn_at AS "withdrawnAt", a.hired_at AS "hiredAt"
       FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id LEFT JOIN ats_pipeline_stages s ON s.id = a.stage_id
      WHERE a.candidate_id = ANY($1::uuid[]) ORDER BY a.applied_at`,
  );
  const appIds = applications.map((a) => a.id as string);
  const [timeline, notes, resumes, communications, interviews, feedback, assessments, offers, roomMessages, roomFiles, referrals, talentPools, surveys, selfIdentification, backgroundChecks, references] = await inOrder([
    () => q(`SELECT type, actor_type AS "actorType", actor_name AS "actorName", data, created_at AS "at" FROM ats_application_events WHERE candidate_id = ANY($1::uuid[]) ORDER BY created_at`),
    () => q(`SELECT kind, visibility, body, created_at AS "createdAt" FROM ats_notes WHERE (candidate_id = ANY($1::uuid[]) OR application_id = ANY($2::uuid[])) AND deleted_at IS NULL ORDER BY created_at`, [ids, appIds]),
    () => q(`SELECT label, file_name AS "fileName", mime_type AS "mimeType", parsed, created_at AS "createdAt" FROM ats_resumes WHERE candidate_id = ANY($1::uuid[]) AND deleted_at IS NULL`),
    () => q(`SELECT channel, category, to_address AS "to", subject, body, status, sent_at AS "sentAt", created_at AS "createdAt" FROM ats_communications WHERE candidate_id = ANY($1::uuid[]) ORDER BY created_at`),
    () => q(
      `SELECT title, type, format, status, starts_at AS "startsAt", ends_at AS "endsAt", timezone, candidate_response AS "candidateResponse"
         FROM ats_interviews WHERE application_id = ANY($1::uuid[]) ORDER BY starts_at NULLS LAST`,
      [appIds],
    ),
    () => q(
      `SELECT recommendation, overall_score AS "overallScore", ratings, strengths, improvements, summary, submitted_at AS "submittedAt"
         FROM ats_feedback WHERE application_id = ANY($1::uuid[]) AND status = 'submitted' ORDER BY submitted_at`,
      [appIds],
    ),
    () => q(
      `SELECT a.name, i.status, i.started_at AS "startedAt", i.submitted_at AS "submittedAt", i.score_pct AS "scorePct", i.answers,
              i.integrity, i.proctoring->'consent' AS "proctoringConsent",
              (SELECT count(*)::int FROM ats_proctor_snapshots s WHERE s.invite_id = i.id) AS "proctoringSnapshots",
              i.activity AS "activityAggregates", i.proctoring->'identity' AS "identityVerdict",
              (SELECT coalesce(json_agg(json_build_object('startedAt', x.started_at, 'lastSeenAt', x.last_seen_at, 'network', x.ip_prefix, 'browser', x.user_agent) ORDER BY x.started_at), '[]')
                 FROM ats_attempt_sessions x WHERE x.invite_id = i.id) AS "sessions",
              (SELECT coalesce(json_agg(json_build_object('kind', p.kind, 'message', p.message, 'at', p.created_at) ORDER BY p.created_at), '[]')
                 FROM ats_proctor_actions p WHERE p.invite_id = i.id AND p.kind IN ('warn','terminate','extend')) AS "proctorMessages"
         FROM ats_assessment_invites i JOIN ats_assessments a ON a.id = i.assessment_id WHERE i.candidate_id = ANY($1::uuid[]) ORDER BY i.created_at`,
    ),
    () => q(
      `SELECT version, status, job_title AS "jobTitle", employment_type AS "employmentType", work_location AS "workLocation", joining_date AS "joiningDate",
              base_salary AS "baseSalary", currency, bonus, equity, benefits, components, sent_at AS "sentAt", responded_at AS "respondedAt", decline_reason AS "declineReason"
         FROM ats_offers WHERE application_id = ANY($1::uuid[]) ORDER BY created_at`,
      [appIds],
    ),
    () => q(
      `SELECT m.kind AS channel, m.sender_type AS "senderType", m.sender_name AS "senderName", m.body, m.created_at AS "createdAt"
         FROM ats_room_messages m JOIN ats_interviews i ON i.id = m.interview_id WHERE i.application_id = ANY($1::uuid[]) ORDER BY m.created_at`,
      [appIds],
    ),
    () => q(
      `SELECT f.file_name AS "fileName", f.mime_type AS "mimeType", f.size_bytes AS "sizeBytes", f.channel, f.uploader_type AS "uploaderType", f.status, f.shared_at AS "sharedAt"
         FROM ats_room_files f JOIN ats_interviews i ON i.id = f.interview_id WHERE i.application_id = ANY($1::uuid[]) AND f.status <> 'staged' ORDER BY f.created_at`,
      [appIds],
    ),
    () => q(
      `SELECT f.candidate_name AS "name", f.candidate_email AS "email", f.candidate_phone AS "phone", f.linkedin_url AS "linkedinUrl", f.relationship, f.note,
              j.title AS "jobTitle", f.via, f.created_at AS "createdAt"
         FROM ats_referrals f JOIN ats_jobs j ON j.id = f.job_id WHERE f.candidate_id = ANY($1::uuid[]) OR f.application_id = ANY($2::uuid[]) ORDER BY f.created_at`,
      [ids, appIds],
    ),
    () => q(
      `SELECT p.name AS pool, m.source, m.note, m.added_at AS "addedAt",
              (SELECT coalesce(json_agg(json_build_object('sequence', s.name, 'status', e.status, 'lastSentAt', e.last_sent_at)), '[]')
                 FROM ats_nurture_enrollments e JOIN ats_nurture_sequences s ON s.id = e.sequence_id WHERE e.candidate_id = m.candidate_id AND s.pool_id = p.id) AS nurture
         FROM ats_talent_pool_members m JOIN ats_talent_pools p ON p.id = m.pool_id WHERE m.candidate_id = ANY($1::uuid[])`,
    ),
    () => q(`SELECT s.name, i.sent_at AS "sentAt", i.responded_at AS "respondedAt", i.nps, i.answers, i.comment FROM ats_survey_invites i JOIN ats_surveys s ON s.id = i.survey_id WHERE i.candidate_id = ANY($1::uuid[]) ORDER BY i.sent_at`),
    () => q(`SELECT application_id AS "applicationId", gender, ethnicity, veteran, disability, age_band AS "ageBand", updated_at AS "updatedAt" FROM ats_diversity_responses WHERE application_id = ANY($1::uuid[])`, [appIds]),
    () => q(
      `SELECT package, checks, status, consented_at AS "consentedAt", consent_name AS "consentName", result_summary AS "resultSummary", adjudication,
              pre_adverse_at AS "preAdverseAt", adverse_at AS "adverseAt", requested_at AS "requestedAt", completed_at AS "completedAt"
         FROM ats_background_checks WHERE candidate_id = ANY($1::uuid[]) ORDER BY requested_at`,
    ),
    // Referees' answers are third-party opinions given in confidence: the export lists the requests, not the answers.
    () => q(`SELECT referee_name AS "refereeName", company, relationship, status, requested_at AS "requestedAt", completed_at AS "completedAt" FROM ats_reference_checks WHERE candidate_id = ANY($1::uuid[]) ORDER BY requested_at`),
  ]);
  return {
    format: 'zinx.recruiting.candidate-export',
    version: EXPORT_FORMAT_VERSION,
    generatedAt: new Date().toISOString(),
    scope: { workspaceId, candidateIds: ids },
    candidate: candidate ?? null,
    applications,
    timeline,
    notes,
    resumes,
    communications,
    interviews,
    feedback,
    assessments,
    offers,
    interviewRoom: { messages: roomMessages, files: roomFiles },
    referrals,
    talentPools,
    surveys,
    selfIdentification,
    backgroundChecks,
    references,
  };
}

/**
 * Self-service export for a candidate account: the portal profile and everything the
 * candidate submitted or received, across employers. Internal evaluations (notes, scorecards)
 * are held by each employer and are provided through that employer's access request.
 */
export async function exportCandidateAccount(tx: SqlExecutor, accountId: string) {
  const one = async <T extends Record<string, unknown>>(sql: string) => (await tx.query<T>(sql, [accountId]))[0] ?? null;
  const many = <T extends Record<string, unknown>>(sql: string) => tx.query<T>(sql, [accountId]);
  const [account, profile, resumes, savedJobs, alerts, notifications, applications, interviews, offers, privacyRequests, textMessaging] = await inOrder([
    () => one(`SELECT email, first_name AS "firstName", last_name AS "lastName", email_verified_at AS "emailVerifiedAt", last_login_at AS "lastLoginAt", created_at AS "createdAt",
                (google_sub IS NOT NULL) AS "googleLinked", (linkedin_sub IS NOT NULL) AS "linkedinLinked"
           FROM ats_candidate_accounts WHERE id = $1`),
    () => one(`SELECT headline, summary, phone, photo_url AS "photoUrl", location, total_experience_years AS "totalExperienceYears", current_company AS "currentCompany",
                current_designation AS "currentDesignation", employment_history AS "employmentHistory", education, skills, soft_skills AS "softSkills", certifications,
                projects, portfolio_url AS "portfolioUrl", linkedin_url AS "linkedinUrl", github_url AS "githubUrl", website_url AS "websiteUrl",
                preferred_locations AS "preferredLocations", expected_salary AS "expectedSalary", salary_currency AS "salaryCurrency",
                notice_period_days AS "noticePeriodDays", employment_preferences AS "employmentPreferences", notification_prefs AS "notificationPrefs", open_to_work AS "openToWork"
           FROM ats_candidate_profiles WHERE account_id = $1`),
    () => many(`SELECT label, file_name AS "fileName", mime_type AS "mimeType", is_primary AS "isPrimary", parsed, created_at AS "createdAt"
            FROM ats_resumes WHERE account_id = $1 AND candidate_id IS NULL AND deleted_at IS NULL ORDER BY created_at`),
    () => many(`SELECT j.title, s.created_at AS "savedAt" FROM ats_saved_jobs s JOIN ats_jobs j ON j.id = s.job_id WHERE s.account_id = $1`),
    () => many(`SELECT name, criteria, frequency, is_active AS "isActive", created_at AS "createdAt" FROM ats_job_alerts WHERE account_id = $1`),
    () => many(`SELECT kind, title, body, read_at AS "readAt", created_at AS "createdAt" FROM ats_candidate_notifications WHERE account_id = $1 ORDER BY created_at`),
    () => many(`SELECT a.id, cp.name AS "company", j.title AS "jobTitle", a.status, s.category, a.applied_at AS "appliedAt", a.answers, a.cover_letter AS "coverLetter",
                 a.expected_salary AS "expectedSalary", a.salary_currency AS "salaryCurrency", a.notice_period_days AS "noticePeriodDays"
            FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id
            LEFT JOIN ats_pipeline_stages s ON s.id = a.stage_id
            LEFT JOIN ats_company_profiles cp ON cp.workspace_id = a.workspace_id
           WHERE a.account_id = $1 ORDER BY a.applied_at`),
    () => many(`SELECT i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.timezone, i.candidate_response AS "response"
            FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id WHERE a.account_id = $1 AND i.status <> 'pending_schedule' ORDER BY i.starts_at`),
    () => many(`SELECT o.job_title AS "jobTitle", o.status, o.base_salary AS "baseSalary", o.currency, o.joining_date AS "joiningDate", o.sent_at AS "sentAt", o.responded_at AS "respondedAt"
            FROM ats_offers o JOIN ats_applications a ON a.id = o.application_id
           WHERE a.account_id = $1 AND o.sent_at IS NOT NULL ORDER BY o.sent_at`),
    () => many(`SELECT cp.name AS "company", r.status, r.requested_at AS "requestedAt", r.due_at AS "dueAt", r.resolved_at AS "resolvedAt", r.decline_reason AS "declineReason"
            FROM ats_privacy_requests r LEFT JOIN ats_company_profiles cp ON cp.workspace_id = r.workspace_id WHERE r.account_id = $1 ORDER BY r.requested_at`),
    () => one(`SELECT phone_e164 AS phone, verified_at AS "verifiedAt", sms_opt_in AS "smsOptIn", consent_version AS "consentVersion",
                opted_in_at AS "optedInAt", opted_out_at AS "optedOutAt", opt_out_source AS "optOutSource"
           FROM ats_candidate_phones WHERE account_id = $1`),
  ]);
  return {
    format: 'zinx.careers.account-export',
    version: EXPORT_FORMAT_VERSION,
    generatedAt: new Date().toISOString(),
    account,
    profile,
    resumes,
    savedJobs,
    alerts,
    notifications,
    applications: applications.map((a) => ({ ...a, status: candidateFacingStatus(String(a.category ?? ''), String(a.status)), category: undefined })),
    interviews,
    offers,
    privacyRequests,
    textMessaging,
  };
}
