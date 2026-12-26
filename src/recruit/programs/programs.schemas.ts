import { z } from 'zod';

import { CHECK_TYPES } from './checks.service.js';
import { SELF_ID_OPTIONS } from './diversity.service.js';

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max);
const optText = (max: number) => text(max).nullable().optional();
const flag = z.enum(['true', 'false']).optional().transform((v) => v === 'true');
const page = { page: z.coerce.number().int().min(1).max(10_000).optional(), pageSize: z.coerce.number().int().min(1).max(200).optional() };

export const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(730).default(90), jobId: uuid.optional(), surveyId: uuid.optional() });

// --- Settings -------------------------------------------------------------------------------------

export const programsPatchBody = z.object({
  requisitions: z.object({ requireApproved: z.boolean().optional(), approverIds: z.array(uuid).max(10).optional() }).optional(),
  referrals: z
    .object({
      bonusAmount: z.number().min(0).max(1_000_000).nullable().optional(),
      bonusCurrency: z.string().trim().length(3).toUpperCase().optional(),
      eligibleAfterDays: z.number().int().min(0).max(730).optional(),
      ownershipDays: z.number().int().min(1).max(730).optional(),
    })
    .optional(),
  blind: z
    .object({
      enabled: z.boolean().optional(),
      revealAt: z.enum(['screen', 'interview', 'offer']).optional(),
      hideEducation: z.boolean().optional(),
      includeRecruiters: z.boolean().optional(),
    })
    .optional(),
  surveys: z.object({ minResponses: z.number().int().min(1).max(50).optional() }).optional(),
  diversity: z.object({ enabled: z.boolean().optional(), minGroupSize: z.number().int().min(3).max(50).optional(), intro: optText(2000) }).optional(),
  tracking: z.object({ emailEngagement: z.boolean().optional(), careersAnalytics: z.boolean().optional() }).optional(),
});

// --- Requisitions ---------------------------------------------------------------------------------

export const requisitionBody = z.object({
  title: text(200).min(2),
  department: optText(120),
  location: optText(200),
  employmentType: z.enum(['full_time', 'part_time', 'contract', 'intern', 'temporary', 'freelance']).optional(),
  headcount: z.number().int().min(1).max(500).optional(),
  reason: z.enum(['new', 'backfill', 'conversion']).optional(),
  backfillFor: optText(200),
  budgetMin: z.number().min(0).nullable().optional(),
  budgetMax: z.number().min(0).nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().nullable().optional(),
  targetStartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  hiringManagerId: uuid.nullable().optional(),
  recruiterId: uuid.nullable().optional(),
  justification: optText(5000),
});
export const requisitionPatchBody = requisitionBody.partial();
export const requisitionSubmitBody = z.object({ approverIds: z.array(uuid).max(10).optional() });
export const requisitionDecisionBody = z.object({ decision: z.enum(['approve', 'reject']), comment: optText(2000) });
export const requisitionStatusBody = z.object({ action: z.enum(['hold', 'resume', 'cancel']), reason: optText(1000) });
export const requisitionJobBody = z.object({ jobId: uuid, link: z.boolean().default(true) });
export const requisitionListQuery = z.object({
  status: z.enum(['draft', 'pending_approval', 'approved', 'rejected', 'on_hold', 'filled', 'cancelled']).optional(),
  department: text(120).optional(),
  q: text(200).optional(),
  awaitingMe: flag,
  ...page,
});

// --- Referrals --------------------------------------------------------------------------------------

export const referralBody = z.object({
  jobId: uuid,
  name: text(160).min(2),
  email: z.string().trim().email().max(200),
  phone: optText(40),
  linkedinUrl: z.string().trim().url().max(300).nullable().optional(),
  relationship: z.enum(['former_colleague', 'friend', 'classmate', 'professional_network', 'family', 'other']).nullable().optional(),
  note: optText(2000),
});
export const referralLinkBody = z.object({ jobId: uuid.nullable().optional() });
export const referralListQuery = z.object({
  status: z.enum(['active', 'rejected', 'withdrawn', 'hired', 'duplicate']).optional(),
  bonusStatus: z.enum(['none', 'pending', 'eligible', 'approved', 'paid', 'forfeited']).optional(),
  referrerId: uuid.optional(),
  jobId: uuid.optional(),
  q: text(200).optional(),
  ...page,
});
export const bonusBody = z.object({
  status: z.enum(['pending', 'eligible', 'approved', 'paid', 'forfeited']),
  amount: z.number().min(0).max(1_000_000).optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
});

// --- Talent pools & nurture -------------------------------------------------------------------------

export const smartCriteria = z.object({
  skills: z.array(text(60)).max(20).optional(),
  tags: z.array(text(60)).max(20).optional(),
  sources: z.array(text(40)).max(10).optional(),
  locations: z.array(text(120)).max(10).optional(),
  minYears: z.number().min(0).max(60).nullable().optional(),
  silverMedalists: z.boolean().optional(),
});
export const poolBody = z.object({ name: text(120).min(2), description: optText(1000), smartCriteria: smartCriteria.nullable().optional() });
export const poolMembersBody = z.object({ candidateIds: z.array(uuid).min(1).max(500), note: optText(500) });
export const poolMembersQuery = z.object({ q: text(200).optional(), ...page });
const nurtureStep = z.object({ delayDays: z.number().int().min(0).max(365), subject: text(200).min(1), body: text(20_000).min(1) });
export const sequenceBody = z.object({ name: text(120).min(2), poolId: uuid.nullable().optional(), steps: z.array(nurtureStep).max(12).default([]) });
export const sequencePatchBody = z.object({
  name: text(120).min(2).optional(),
  status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
  steps: z.array(nurtureStep).max(12).optional(),
});
export const enrollBody = z.object({ candidateIds: z.array(uuid).max(1000).optional() });

// --- SLAs ---------------------------------------------------------------------------------------------

export const slaPolicyBody = z.object({
  name: text(160).min(2),
  metric: z.enum(['new_application_review', 'stage_idle', 'feedback_overdue', 'offer_approval', 'requisition_approval']),
  stageCategory: z.enum(['applied', 'screening', 'review', 'shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer']).nullable().optional(),
  jobId: uuid.nullable().optional(),
  thresholdHours: z.number().int().min(1).max(8760),
  escalateAfterHours: z.number().int().min(1).max(8760).nullable().optional(),
  isActive: z.boolean().default(true),
});
export const slaBreachQuery = z.object({
  state: z.enum(['open', 'escalated', 'resolved', 'all']).default('open'),
  policyId: uuid.optional(),
  ownerId: uuid.optional(),
  mine: flag,
  ...page,
});

// --- Surveys ------------------------------------------------------------------------------------------

const surveyQuestion = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,40}$/),
  type: z.enum(['nps', 'rating', 'choice', 'text']),
  label: text(300).min(3),
  options: z.array(text(100)).max(10).optional(),
  required: z.boolean().optional(),
});
export const surveyBody = z.object({
  name: text(120).min(2),
  trigger: z.enum(['application_submitted', 'interview_completed', 'rejected', 'offer_decided', 'hired']),
  delayHours: z.number().int().min(0).max(720).default(24),
  intro: optText(2000),
  questions: z.array(surveyQuestion).min(1).max(12),
  isActive: z.boolean().default(true),
});
export const surveyAnswerBody = z.object({ answers: z.record(z.string().max(40), z.union([z.number(), z.string().max(2000)])) });

// --- Diversity ----------------------------------------------------------------------------------------

const option = (values: readonly string[]) => z.enum(values as [string, ...string[]]).nullable().optional();
export const selfIdBody = z.object({
  gender: option(SELF_ID_OPTIONS.gender),
  ethnicity: option(SELF_ID_OPTIONS.ethnicity),
  veteran: option(SELF_ID_OPTIONS.veteran),
  disability: option(SELF_ID_OPTIONS.disability),
  ageBand: option(SELF_ID_OPTIONS.ageBand),
});

// --- Background & reference checks ----------------------------------------------------------------------

const checkType = z.enum(CHECK_TYPES);
export const backgroundRequestBody = z.object({
  package: z.enum(['basic', 'standard', 'extended', 'custom']).default('standard'),
  checks: z.array(checkType).min(1).max(CHECK_TYPES.length),
  provider: z.string().max(40).optional(),
});
export const backgroundUpdateBody = z.object({
  status: z.enum(['in_progress', 'clear', 'consider', 'cancelled']).optional(),
  checks: z.array(z.object({ type: checkType, status: z.enum(['pending', 'clear', 'consider', 'unable']), note: optText(1000) })).max(CHECK_TYPES.length).optional(),
  resultSummary: optText(4000),
  externalRef: optText(200),
});
export const adjudicateBody = z.object({ action: z.enum(['proceed', 'pre_adverse', 'adverse']), note: optText(2000) });
export const consentBody = z.object({ agree: z.boolean(), fullName: text(160).min(2) });
export const referenceRequestBody = z.object({
  refereeName: text(160).min(2),
  refereeEmail: z.string().trim().email().max(200),
  relationship: z.enum(['manager', 'peer', 'direct_report', 'client', 'other']).nullable().optional(),
  company: optText(160),
});
export const referenceAnswerBody = z.object({
  decline: z.boolean().default(false),
  answers: z.record(z.string().max(40), z.string().max(4000)).optional(),
  rating: z.number().int().min(1).max(5).optional(),
  wouldRehire: z.enum(['yes', 'no', 'maybe']).optional(),
});

// --- Blind review ---------------------------------------------------------------------------------------

export const revealBody = z.object({ reason: text(500).min(5) });

// --- Tracking -------------------------------------------------------------------------------------------

export const careersTrackBody = z.object({
  kind: z.enum(['site_view', 'job_view', 'apply_start']),
  jobId: uuid.optional(),
  companySlug: z.string().trim().max(120).optional(),
  utmSource: z.string().trim().max(100).optional(),
  referrer: z.string().trim().max(300).optional(),
  ref: z.string().trim().regex(/^[A-Za-z0-9_-]{6,32}$/).optional(),
});
export const sourceCostBody = z.object({
  source: z.string().trim().min(2).max(40).regex(/^[a-z0-9_]+$/, 'Use lowercase letters, digits and underscores'),
  month: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/),
  amount: z.number().min(0).max(100_000_000),
  currency: z.string().trim().length(3).toUpperCase(),
  note: optText(500),
});
