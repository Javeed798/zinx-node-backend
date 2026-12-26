/**
 * Record of processing for candidate personal data (documentation as code).
 *
 * Every `ats_*` table that can hold data about a candidate is listed with how erasure treats
 * it. `CandidateEraser` must handle exactly these tables (enforced by tests), and
 * `scripts/recruit-privacy-check.ts` fails if the live schema grows a candidate-linked table
 * that is missing here, so new features cannot silently leak personal data past erasure.
 *
 * Erasure anonymises rather than deletes where the row carries business facts (stage moves,
 * dates, scores, offer amounts): funnel and time-to-hire analytics stay correct, while nothing
 * left can identify the person.
 */

export type Treatment =
  /** Identifying fields replaced or cleared; the row stays for aggregate reporting. */
  | 'anonymize'
  /** Free-text / content fields cleared; structured facts kept. */
  | 'redact'
  /** Rows removed. */
  | 'delete'
  /** Kept on purpose (see `reason`). */
  | 'retain';

export type DataMapEntry = { scope: 'workspace' | 'account'; treatment: Treatment; personal: readonly string[]; reason: string };

export const CANDIDATE_DATA_MAP = {
  ats_candidates: {
    scope: 'workspace',
    treatment: 'anonymize',
    personal: ['first_name', 'last_name', 'email', 'phone', 'photo_url', 'headline', 'current_company', 'current_designation', 'location', 'skills', 'education', 'experience', 'certifications', 'links', 'tags', 'source_detail'],
    reason: 'Row kept as an anonymous placeholder so applications and reports keep their foreign keys',
  },
  ats_applications: {
    scope: 'workspace',
    treatment: 'anonymize',
    personal: ['profile_snapshot', 'answers', 'cover_letter', 'documents', 'expected_salary', 'notice_period_days', 'rejection_note', 'match_report', 'resume_id', 'account_id'],
    reason: 'Stage, status, dates and match score feed funnel analytics',
  },
  ats_application_events: {
    scope: 'workspace',
    treatment: 'redact',
    personal: ['actor_name (candidate)', 'data free-text keys'],
    reason: 'Timeline facts (who moved what, when) kept for audit; free text removed',
  },
  ats_resumes: { scope: 'workspace', treatment: 'delete', personal: ['file', 'parsed', 'parsed_text'], reason: 'Files purged through the reference-checked storage queue' },
  ats_notes: { scope: 'workspace', treatment: 'delete', personal: ['body'], reason: 'Recruiter notes are free text about the person' },
  ats_communications: { scope: 'workspace', treatment: 'redact', personal: ['to_address', 'subject', 'body', 'error'], reason: 'Delivery facts kept for the communications report' },
  ats_mail_outbox: { scope: 'workspace', treatment: 'redact', personal: ['to_address', 'subject', 'text_body', 'html_body', 'ics'], reason: 'Pending mail cancelled; delivered rows purge on retention' },
  ats_text_outbox: { scope: 'workspace', treatment: 'redact', personal: ['to_address', 'body'], reason: 'Pending texts cancelled; delivery facts kept until retention purges the row' },
  ats_interviews: { scope: 'workspace', treatment: 'redact', personal: ['candidate_response', 'join_token_hash'], reason: 'Upcoming interviews cancelled; schedule facts kept for workload analytics' },
  ats_interview_notes: { scope: 'workspace', treatment: 'delete', personal: ['body'], reason: 'Private interviewer notes' },
  ats_feedback: { scope: 'workspace', treatment: 'redact', personal: ['strengths', 'improvements', 'summary'], reason: 'Ratings and recommendation kept for interviewer calibration' },
  ats_room_files: { scope: 'workspace', treatment: 'delete', personal: ['file', 'file_name', 'uploader_name'], reason: 'Files shared in the interview room, by either side; purged through the storage queue' },
  ats_room_messages: { scope: 'workspace', treatment: 'redact', personal: ['body', 'file', 'sender_name'], reason: 'Interview chat is personal conversation' },
  ats_recordings: { scope: 'workspace', treatment: 'delete', personal: ['media'], reason: 'Marked due; the recording retention job deletes media and records the deletion' },
  ats_code_sessions: { scope: 'workspace', treatment: 'redact', personal: ['ydoc', 'files'], reason: 'Candidate-authored code' },
  ats_code_snapshots: { scope: 'workspace', treatment: 'delete', personal: ['files'], reason: 'Candidate-authored code' },
  ats_code_executions: { scope: 'workspace', treatment: 'redact', personal: ['stdout', 'stderr'], reason: 'Pass/fail counts kept; output may echo personal data' },
  ats_proctor_snapshots: { scope: 'workspace', treatment: 'delete', personal: ['file'], reason: 'Webcam stills from proctored attempts; purged through the storage queue' },
  ats_attempt_sessions: { scope: 'workspace', treatment: 'delete', personal: ['ip_hash', 'ip_prefix', 'user_agent', 'environment'], reason: 'Browser sessions of proctored attempts' },
  ats_proctor_actions: { scope: 'workspace', treatment: 'delete', personal: ['message'], reason: 'Staff warnings and verdicts about one attempt' },
  ats_code_fingerprints: { scope: 'workspace', treatment: 'delete', personal: ['fingerprints'], reason: 'Derived from candidate-authored code' },
  ats_assessment_invites: { scope: 'workspace', treatment: 'redact', personal: ['answers', 'breakdown', 'integrity', 'proctoring', 'activity', 'reviewer_notes', 'token_hash'], reason: 'Scores kept for assessment calibration' },
  ats_offers: { scope: 'workspace', treatment: 'redact', personal: ['letter_html', 'attachments', 'decline_reason', 'response_token_hash'], reason: 'Open offers withdrawn; amounts kept for (anonymous) compensation analytics' },
  ats_scheduling_links: { scope: 'workspace', treatment: 'redact', personal: ['token'], reason: 'Self-schedule links expired' },
  ats_candidate_notifications: { scope: 'workspace', treatment: 'delete', personal: ['title', 'body'], reason: 'In-app notices from this employer' },
  ats_privacy_requests: { scope: 'workspace', treatment: 'retain', personal: ['candidate_id'], reason: 'Proof that the request was fulfilled (accountability)' },
  ats_audit_log: { scope: 'workspace', treatment: 'retain', personal: ['entity_id'], reason: 'Security audit trail holds identifiers only' },
  ats_hires: { scope: 'workspace', treatment: 'retain', personal: [], reason: 'Hired candidates are employees; erasure is refused and handled under HR retention' },
  ats_employee_backgrounds: { scope: 'workspace', treatment: 'retain', personal: ['education', 'employment_history'], reason: 'Part of the employee record (HR retention)' },
  ats_event_outbox: { scope: 'workspace', treatment: 'retain', personal: [], reason: 'Thin payloads carry identifiers only' },
  ats_referrals: {
    scope: 'workspace',
    treatment: 'anonymize',
    personal: ['candidate_name', 'candidate_email', 'candidate_phone', 'linkedin_url', 'relationship', 'note'],
    reason: 'Referrer and bonus facts stay for payroll and program reporting; the referred person is removed',
  },
  ats_talent_pool_members: { scope: 'workspace', treatment: 'delete', personal: ['note'], reason: 'Sourcing lists' },
  ats_nurture_enrollments: { scope: 'workspace', treatment: 'delete', personal: [], reason: 'Marketing sequence membership' },
  ats_survey_invites: { scope: 'workspace', treatment: 'redact', personal: ['comment', 'answers (text)', 'token_hash'], reason: 'NPS and numeric ratings kept for anonymous experience reporting' },
  ats_diversity_responses: { scope: 'workspace', treatment: 'delete', personal: ['gender', 'ethnicity', 'veteran', 'disability', 'age_band'], reason: 'Special-category data; never kept past erasure' },
  ats_background_checks: {
    scope: 'workspace',
    treatment: 'redact',
    personal: ['checks (notes)', 'result_summary', 'consent_name', 'external_ref', 'consent_token_hash'],
    reason: 'Open checks cancelled; status and adjudication dates kept as evidence the adverse-action process was followed',
  },
  ats_reference_checks: { scope: 'workspace', treatment: 'delete', personal: ['referee_name', 'referee_email', 'answers', 'rating', 'would_rehire'], reason: 'Third-party opinions about the person' },
  ats_communication_clicks: { scope: 'workspace', treatment: 'delete', personal: ['url'], reason: 'Email engagement detail for erased communications' },

  ats_candidate_accounts: { scope: 'account', treatment: 'anonymize', personal: ['email', 'password_hash', 'google_sub', 'linkedin_sub', 'first_name', 'last_name'], reason: 'Tombstone keeps foreign keys valid' },
  ats_candidate_profiles: { scope: 'account', treatment: 'delete', personal: ['*'], reason: 'Portal profile' },
  ats_candidate_sessions: { scope: 'account', treatment: 'delete', personal: ['user_agent'], reason: 'Sign-in sessions' },
  ats_candidate_tokens: { scope: 'account', treatment: 'delete', personal: [], reason: 'Verification / reset tokens' },
  ats_job_alerts: { scope: 'account', treatment: 'delete', personal: ['criteria'], reason: 'Preferences' },
  ats_saved_jobs: { scope: 'account', treatment: 'delete', personal: [], reason: 'Preferences' },
  ats_candidate_phones: { scope: 'account', treatment: 'delete', personal: ['phone_e164'], reason: 'Texting number and SMS consent record; the candidate controls it from the portal' },
} as const satisfies Record<string, DataMapEntry>;

export type CandidateTable = keyof typeof CANDIDATE_DATA_MAP;

export const CANDIDATE_TABLES = Object.keys(CANDIDATE_DATA_MAP) as CandidateTable[];

/** Columns that, if present on an `ats_*` table, mean it can hold candidate data. */
export const CANDIDATE_LINK_COLUMNS = ['candidate_id', 'account_id', 'application_id', 'interview_id', 'invite_id', 'session_id'] as const;

/** Tables that carry a link column but never hold candidate data. */
export const NON_PERSONAL_TABLES: Readonly<Record<string, string>> = {
  ats_interview_participants: 'Interviewer assignments (staff only)',
  ats_recording_access_log: 'Staff access audit for recordings',
  ats_webhook_deliveries: 'Delivery metadata for identifier-only events',
  ats_job_views: 'Aggregate counters',
  ats_calendar_events: 'Interview to staff-calendar event mapping; remote events are deleted once the interview is cancelled or the candidate erased',
  ats_sla_breaches: 'Service-level timers holding identifiers only',
  ats_blind_reveals: 'Staff audit of identity reveals (identifiers and the staff reason)',
};

/** Free-text keys stripped from timeline event `data` on erasure. */
export const EVENT_FREE_TEXT_KEYS = ['note', 'reason', 'comment', 'preview', 'subject', 'fileName', 'title', 'summary', 'jobTitle', 'assessmentName', 'eligibilityFlags'] as const;

export const ERASED_NAME = { first: 'Erased', last: 'candidate' } as const;

export function erasedEmail(candidateId: string): string {
  return `erased+${candidateId}@invalid`;
}

/** Months of inactivity → cutoff date for the retention sweep. */
export function retentionCutoff(months: number, now: Date): Date {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

export function requestDueAt(days: number, now: Date): Date {
  return new Date(now.getTime() + days * 86_400_000);
}
