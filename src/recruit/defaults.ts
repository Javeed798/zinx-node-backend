import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { slugify } from './common.js';

export type StageCategory =
  | 'applied'
  | 'screening'
  | 'review'
  | 'shortlisted'
  | 'assessment'
  | 'interview'
  | 'final'
  | 'selected'
  | 'offer'
  | 'hired'
  | 'rejected'
  | 'withdrawn';

export const TERMINAL_CATEGORIES: ReadonlySet<StageCategory> = new Set(['hired', 'rejected', 'withdrawn']);

export const DEFAULT_STAGES: readonly { key: string; name: string; category: StageCategory; color: string; template?: string }[] = [
  { key: 'new', name: 'New Application', category: 'applied', color: '#64748b', template: 'application_received' },
  { key: 'resume_screening', name: 'Resume Screening', category: 'screening', color: '#0ea5e9' },
  { key: 'under_review', name: 'Under Review', category: 'review', color: '#6366f1' },
  { key: 'shortlisted', name: 'Shortlisted', category: 'shortlisted', color: '#8b5cf6', template: 'shortlisted' },
  { key: 'assessment_pending', name: 'Assessment Pending', category: 'assessment', color: '#f59e0b' },
  { key: 'assessment_completed', name: 'Assessment Completed', category: 'assessment', color: '#eab308' },
  { key: 'interview_1', name: 'Interview Round 1', category: 'interview', color: '#14b8a6' },
  { key: 'interview_2', name: 'Interview Round 2', category: 'interview', color: '#10b981' },
  { key: 'technical_interview', name: 'Technical Interview', category: 'interview', color: '#22c55e' },
  { key: 'hr_interview', name: 'HR Interview', category: 'interview', color: '#84cc16' },
  { key: 'final_review', name: 'Final Review', category: 'final', color: '#f97316' },
  { key: 'selected', name: 'Selected', category: 'selected', color: '#2563eb' },
  { key: 'offer_released', name: 'Offer Released', category: 'offer', color: '#7c3aed' },
  { key: 'offer_accepted', name: 'Offer Accepted', category: 'offer', color: '#9333ea' },
  { key: 'hired', name: 'Hired', category: 'hired', color: '#16a34a' },
  { key: 'rejected', name: 'Rejected', category: 'rejected', color: '#dc2626', template: 'rejected' },
  { key: 'withdrawn', name: 'Withdrawn', category: 'withdrawn', color: '#94a3b8' },
];

const DEFAULT_REASONS: readonly { label: string; category: 'company' | 'candidate' }[] = [
  { label: 'Skills do not match the role requirements', category: 'company' },
  { label: 'Insufficient relevant experience', category: 'company' },
  { label: 'Overqualified for the role', category: 'company' },
  { label: 'Salary expectations misaligned', category: 'company' },
  { label: 'Location or work arrangement mismatch', category: 'company' },
  { label: 'Did not pass the assessment', category: 'company' },
  { label: 'Interview performance', category: 'company' },
  { label: 'Position filled', category: 'company' },
  { label: 'Candidate accepted another offer', category: 'candidate' },
  { label: 'Candidate unresponsive', category: 'candidate' },
  { label: 'Candidate withdrew', category: 'candidate' },
];

export const TEMPLATE_VARIABLES = [
  'candidate.firstName',
  'candidate.lastName',
  'candidate.fullName',
  'candidate.email',
  'job.title',
  'job.location',
  'company.name',
  'recruiter.name',
  'interview.title',
  'interview.when',
  'interview.duration',
  'interview.link',
  'interview.type',
  'assessment.name',
  'assessment.link',
  'assessment.deadline',
  'offer.link',
  'offer.expires',
  'schedule.link',
  'portal.link',
] as const;

export const DEFAULT_TEMPLATES: readonly { category: string; name: string; subject: string; body: string }[] = [
  {
    category: 'application_received',
    name: 'Application received',
    subject: 'We received your application for {{job.title}}',
    body: `Hi {{candidate.firstName}},

Thank you for applying for the {{job.title}} role at {{company.name}}. Our team is reviewing your application and will get back to you soon.

You can track your application status any time at {{portal.link}}.

Best regards,
{{company.name}} Talent Team`,
  },
  {
    category: 'shortlisted',
    name: 'Shortlisted',
    subject: 'Good news about your {{job.title}} application',
    body: `Hi {{candidate.firstName}},

We enjoyed reviewing your profile and would like to move you forward for the {{job.title}} role. We will be in touch shortly with the next steps.

Best regards,
{{recruiter.name}}
{{company.name}}`,
  },
  {
    category: 'rejected',
    name: 'Rejection',
    subject: 'Your application for {{job.title}}',
    body: `Hi {{candidate.firstName}},

Thank you for your interest in {{company.name}} and for the time you invested in the {{job.title}} process. After careful consideration we have decided not to move forward at this time.

We will keep your profile on file and encourage you to apply for future openings.

Kind regards,
{{company.name}} Talent Team`,
  },
  {
    category: 'assessment_invite',
    name: 'Assessment invitation',
    subject: 'Assessment for {{job.title}} at {{company.name}}',
    body: `Hi {{candidate.firstName}},

As the next step for the {{job.title}} role, please complete the "{{assessment.name}}" assessment by {{assessment.deadline}}.

Start here: {{assessment.link}}

Make sure you have a stable internet connection and uninterrupted time before you begin.

Good luck!
{{company.name}} Talent Team`,
  },
  {
    category: 'interview_invite',
    name: 'Interview invitation',
    subject: 'Interview invitation: {{interview.title}} — {{job.title}}',
    body: `Hi {{candidate.firstName}},

You are invited to a {{interview.type}} interview for the {{job.title}} role.

When: {{interview.when}}
Duration: {{interview.duration}} minutes
Join: {{interview.link}}

Please accept or decline the invitation from your candidate portal: {{portal.link}}

Best regards,
{{recruiter.name}}`,
  },
  {
    category: 'interview_reminder',
    name: 'Interview reminder',
    subject: 'Reminder: {{interview.title}} at {{interview.when}}',
    body: `Hi {{candidate.firstName}},

This is a friendly reminder about your interview for {{job.title}} at {{interview.when}}.

Join: {{interview.link}}

See you soon!`,
  },
  {
    category: 'interview_rescheduled',
    name: 'Interview rescheduled',
    subject: 'Updated time: {{interview.title}}',
    body: `Hi {{candidate.firstName}},

Your interview for {{job.title}} has been moved to {{interview.when}}.

Join: {{interview.link}}

Best regards,
{{recruiter.name}}`,
  },
  {
    category: 'interview_cancelled',
    name: 'Interview cancelled',
    subject: 'Cancelled: {{interview.title}}',
    body: `Hi {{candidate.firstName}},

Your interview for {{job.title}} scheduled at {{interview.when}} has been cancelled. We will reach out with next steps.

Best regards,
{{recruiter.name}}`,
  },
  {
    category: 'self_schedule',
    name: 'Pick an interview time',
    subject: 'Choose a time for your {{job.title}} interview',
    body: `Hi {{candidate.firstName}},

Please choose a time that works for you for the next interview for the {{job.title}} role:

{{schedule.link}}

Best regards,
{{recruiter.name}}`,
  },
  {
    category: 'offer',
    name: 'Offer letter',
    subject: 'Your offer from {{company.name}}',
    body: `Hi {{candidate.firstName}},

We are delighted to offer you the position of {{job.title}} at {{company.name}}!

Review and respond to your offer here: {{offer.link}}
This offer is valid until {{offer.expires}}.

Congratulations,
{{company.name}}`,
  },
];

/**
 * Idempotently provisions the recruiting defaults for a workspace: company profile,
 * the default pipeline template, rejection reasons and communication templates.
 */
export async function ensureWorkspaceDefaults(tx: SqlExecutor, workspaceId: string): Promise<void> {
  const profile = await tx.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ats_company_profiles WHERE workspace_id = $1) AS exists`,
    [workspaceId],
  );
  if (!profile[0]?.exists) {
    const ws = await tx.query<{ name: string; organizationId: string; orgName: string | null }>(
      `SELECT w.name, w.organization_id AS "organizationId", o.name AS "orgName"
         FROM core_workspaces w LEFT JOIN core_organizations o ON o.id = w.organization_id
        WHERE w.id = $1`,
      [workspaceId],
    );
    const row = ws[0];
    if (row) {
      const name = row.orgName ?? row.name;
      let slug = slugify(name, 60);
      const taken = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_company_profiles WHERE lower(slug) = lower($1)`,
        [slug],
      );
      if ((taken[0]?.n ?? 0) > 0) slug = `${slug}-${workspaceId.slice(0, 6)}`;
      await tx.query(
        `INSERT INTO ats_company_profiles (workspace_id, organization_id, slug, name, tagline)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (workspace_id) DO NOTHING`,
        [workspaceId, row.organizationId, slug, name, `Build your career at ${name}`],
      );
    }
  }

  const stages = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ats_pipeline_stages WHERE workspace_id = $1 AND job_id IS NULL AND deleted_at IS NULL`,
    [workspaceId],
  );
  if ((stages[0]?.n ?? 0) === 0) {
    for (const [position, stage] of DEFAULT_STAGES.entries()) {
      await tx.query(
        `INSERT INTO ats_pipeline_stages (id, workspace_id, job_id, key, name, category, position, color, is_system, auto_template)
         VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,true,$8)`,
        [randomUUID(), workspaceId, stage.key, stage.name, stage.category, position, stage.color, stage.template ?? null],
      );
    }
  }

  const reasons = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ats_rejection_reasons WHERE workspace_id = $1`,
    [workspaceId],
  );
  if ((reasons[0]?.n ?? 0) === 0) {
    for (const [position, reason] of DEFAULT_REASONS.entries()) {
      await tx.query(
        `INSERT INTO ats_rejection_reasons (id, workspace_id, label, category, position) VALUES ($1,$2,$3,$4,$5)`,
        [randomUUID(), workspaceId, reason.label, reason.category, position],
      );
    }
  }

  const templates = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ats_email_templates WHERE workspace_id = $1`,
    [workspaceId],
  );
  if ((templates[0]?.n ?? 0) === 0) {
    for (const template of DEFAULT_TEMPLATES) {
      await tx.query(
        `INSERT INTO ats_email_templates (id, workspace_id, category, name, subject, body, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,true)`,
        [randomUUID(), workspaceId, template.category, template.name, template.subject, template.body],
      );
    }
  }
}

/** Copies the workspace pipeline template onto a new job so each job can be customized. */
export async function copyStagesToJob(tx: SqlExecutor, workspaceId: string, jobId: string, sourceJobId: string | null = null) {
  await ensureWorkspaceDefaults(tx, workspaceId);
  await tx.query(
    `INSERT INTO ats_pipeline_stages (id, workspace_id, job_id, key, name, category, position, color, sla_days, is_system, auto_template)
     SELECT gen_random_uuid(), workspace_id, $2, key, name, category, position, color, sla_days, is_system, auto_template
       FROM ats_pipeline_stages
      WHERE workspace_id = $1 AND deleted_at IS NULL AND job_id IS NOT DISTINCT FROM $3
      ORDER BY position`,
    [workspaceId, jobId, sourceJobId],
  );
}
