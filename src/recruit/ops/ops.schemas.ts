import { z } from 'zod';

import { criterionSchema, jobBodySchema } from '../schemas.js';

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max);
const optText = (max: number) =>
  text(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();
const isoDateTime = z.string().datetime({ offset: true });
const page = { page: z.coerce.number().int().min(1).max(10_000).optional(), pageSize: z.coerce.number().int().min(1).max(200).optional() };

export const RECOMMENDATIONS = ['strong_hire', 'hire', 'hold', 'reject'] as const;

// --- Guest links ------------------------------------------------------------------------------------

export const guestLinkBody = z.object({
  name: text(120).min(1),
  email: z.string().trim().email().max(200).nullable().optional(),
  role: z.enum(['interviewer', 'observer']).default('interviewer'),
  /** Hours after the interview's end the link keeps working (or from now, when unscheduled). */
  validHours: z.number().int().min(1).max(24 * 30).default(48),
  notify: z.boolean().default(true),
});

export const guestFeedbackBody = z.object({
  ratings: z
    .array(z.object({ criterionId: z.string().max(40), label: text(120), score: z.number().int().min(1).max(5).nullable(), note: optText(2000) }))
    .max(40)
    .default([]),
  summary: optText(10_000),
  recommendation: z.enum(RECOMMENDATIONS),
});

// --- Kits ---------------------------------------------------------------------------------------------

export const kitQuestionSchema = z.object({
  id: z.string().min(1).max(40),
  text: text(2000).min(1),
  guidance: optText(4000),
  competency: optText(80),
  minutes: z.number().int().min(0).max(120).nullable().optional(),
});

export const kitBody = z.object({
  name: text(160).min(2),
  description: optText(2000),
  interviewType: text(40).default('technical'),
  durationMinutes: z.number().int().min(5).max(480).default(60),
  questions: z.array(kitQuestionSchema).max(60).default([]),
  criteria: z.array(criterionSchema).max(30).default([]),
  isActive: z.boolean().default(true),
});
export const kitPatchBody = kitBody.partial();

export const applyKitBody = z.object({ kitId: uuid.nullable(), replaceScorecard: z.boolean().default(true) });

export const kitProgressBody = z.object({
  questions: z.record(z.string().max(40), z.object({ asked: z.boolean(), note: optText(4000) })),
});

// --- Debriefs -----------------------------------------------------------------------------------------

export const debriefOpenBody = z.object({ scheduledAt: isoDateTime.nullable().optional(), agenda: optText(4000), notify: z.boolean().default(true) });
export const debriefVoteBody = z.object({ vote: z.enum(['strong_yes', 'yes', 'no', 'strong_no']), note: optText(4000) });
export const debriefDecisionBody = z.object({ decision: z.enum(['advance', 'hire', 'hold', 'reject']), note: optText(4000) });

// --- Automations --------------------------------------------------------------------------------------

export const AUTOMATION_ACTIONS = ['send_assessment', 'send_scheduling_link', 'add_to_pool', 'create_task', 'notify_team', 'tag_candidate'] as const;
export type AutomationAction = (typeof AUTOMATION_ACTIONS)[number];

const actionConfig = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send_assessment'), config: z.object({ assessmentId: uuid, expiresInDays: z.number().int().min(1).max(60).default(7) }) }),
  z.object({
    action: z.literal('send_scheduling_link'),
    config: z.object({
      title: text(200).min(1),
      interviewerIds: z.array(uuid).min(1).max(10),
      durationMinutes: z.number().int().min(10).max(480).default(45),
      windowDays: z.number().int().min(1).max(30).default(10),
      format: z.enum(['video', 'phone', 'onsite']).default('video'),
      timezone: z.string().max(64).default('UTC'),
    }),
  }),
  z.object({ action: z.literal('add_to_pool'), config: z.object({ poolId: uuid }) }),
  z.object({
    action: z.literal('create_task'),
    config: z.object({
      title: text(200).min(1),
      /** Null: the application's recruiter, else the rule's author. */
      assigneeId: uuid.nullable().optional(),
      dueInHours: z.number().int().min(0).max(24 * 60).default(24),
      priority: z.enum(['low', 'normal', 'high']).default('normal'),
    }),
  }),
  z.object({ action: z.literal('notify_team'), config: z.object({ message: text(500).min(1) }) }),
  z.object({ action: z.literal('tag_candidate'), config: z.object({ tag: text(40).min(1) }) }),
]);

const ruleBase = z.object({
  name: text(160).min(2),
  isActive: z.boolean().default(true),
  jobId: uuid.nullable().optional(),
  stageCategory: z
    .enum(['applied', 'screening', 'review', 'shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer', 'hired', 'rejected', 'withdrawn'])
    .nullable()
    .optional(),
  stageKey: text(60).nullable().optional(),
  delayMinutes: z.number().int().min(0).max(43_200).default(0),
  onlyIfInStage: z.boolean().default(true),
});

export const ruleBody = ruleBase.and(actionConfig).refine((v) => Boolean(v.stageCategory || v.stageKey), {
  message: 'Choose the stage that triggers the rule',
  path: ['stageCategory'],
});
export const rulePatchBody = z.object({ name: text(160).min(2).optional(), isActive: z.boolean().optional(), delayMinutes: z.number().int().min(0).max(43_200).optional() });
export const runsQuery = z.object({ ruleId: uuid.optional(), status: z.enum(['pending', 'running', 'done', 'skipped', 'failed']).optional(), ...page });

// --- Tasks --------------------------------------------------------------------------------------------

export const taskBody = z.object({
  title: text(200).min(1),
  notes: optText(4000),
  applicationId: uuid.nullable().optional(),
  candidateId: uuid.nullable().optional(),
  dueAt: isoDateTime.nullable().optional(),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  assigneeId: uuid.nullable().optional(),
});
export const taskPatchBody = z.object({
  title: text(200).min(1).optional(),
  notes: optText(4000),
  dueAt: isoDateTime.nullable().optional(),
  priority: z.enum(['low', 'normal', 'high']).optional(),
  assigneeId: uuid.optional(),
  status: z.enum(['open', 'done', 'cancelled']).optional(),
});
export const taskListQuery = z.object({
  scope: z.enum(['mine', 'team']).default('mine'),
  status: z.enum(['open', 'done', 'cancelled', 'overdue']).optional(),
  applicationId: uuid.optional(),
  ...page,
});

// --- Job templates --------------------------------------------------------------------------------

/** What a template carries: everything about the role, nothing about this particular opening. */
export const TEMPLATE_FIELDS = [
  'summary',
  'description',
  'responsibilities',
  'requiredQualifications',
  'preferredQualifications',
  'requiredSkills',
  'preferredSkills',
  'experienceMin',
  'experienceMax',
  'experienceLevel',
  'educationLevel',
  'employmentType',
  'workArrangement',
  'category',
  'industry',
  'tags',
  'questions',
  'interviewPlan',
  'scorecard',
  'departmentId',
  'designationId',
  'salaryMin',
  'salaryMax',
  'currency',
  'salaryPeriod',
  'salaryVisible',
] as const;

export const templatePayloadSchema = jobBodySchema.pick(Object.fromEntries(TEMPLATE_FIELDS.map((f) => [f, true])) as { [K in (typeof TEMPLATE_FIELDS)[number]]: true }).partial();

export const templateBody = z.object({
  name: text(160).min(2),
  description: optText(2000),
  payload: templatePayloadSchema.default({}),
});
export const templatePatchBody = z.object({ name: text(160).min(2).optional(), description: optText(2000), payload: templatePayloadSchema.optional() });
export const saveAsTemplateBody = z.object({ name: text(160).min(2), description: optText(2000) });
export const jobFromTemplateBody = z.object({
  title: text(200).min(2),
  locations: z.array(text(120).min(1)).max(20).optional(),
  vacancies: z.number().int().min(0).max(9999).optional(),
  hiringManagerId: uuid.nullable().optional(),
  requisitionId: uuid.nullable().optional(),
});
