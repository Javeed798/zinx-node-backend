import { z } from 'zod';

const uuid = z.string().uuid();
const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const labelBodySchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});

export const idListSchema = z.object({
  userIds: z.array(uuid).max(40).optional(),
  labelIds: z.array(uuid).max(40).optional(),
});

export const linkBodySchema = z.object({
  toTaskId: uuid,
  kind: z.enum(['related', 'blocks', 'blocked_by', 'duplicates']),
});

export const mentionCommentSchema = z.object({
  mentionUserIds: z.array(uuid).max(20).optional(),
});

export const commentEditSchema = z.object({
  body: z.string().trim().min(1).max(8000),
});

export const templateBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  description: z.string().trim().max(8000).optional(),
  projectId: uuid.nullable().optional(),
  taskTypeId: uuid.nullable().optional(),
  priorityId: uuid.nullable().optional(),
  estimateMinutes: z.number().int().nonnegative().nullable().optional(),
  checklist: z.array(z.string().trim().min(1).max(200)).max(40).optional(),
});

export const applyTemplateSchema = z.object({
  projectId: uuid,
});

export const recurrenceBodySchema = z.object({
  projectId: uuid,
  sourceTaskId: uuid.nullable().optional(),
  name: z.string().trim().min(1).max(180),
  description: z.string().trim().max(8000).optional(),
  cadence: z.enum(['daily', 'weekly', 'monthly']),
  intervalN: z.number().int().min(1).max(30).optional(),
  nextOn: dateField,
  assigneeId: uuid.nullable().optional(),
  taskTypeId: uuid,
  priorityId: uuid,
  statusId: uuid,
});

export const releaseBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  projectId: uuid.nullable().optional(),
  version: z.string().trim().max(40).nullable().optional(),
  status: z.enum(['planned', 'in_progress', 'shipped', 'cancelled']).optional(),
  targetOn: dateField.nullable().optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
});

export const releaseTasksSchema = z.object({
  taskIds: z.array(uuid).max(200),
});

export const savedViewSchema = z.object({
  name: z.string().trim().min(1).max(80),
  surface: z.enum(['tasks', 'board', 'backlog']),
  filters: z.record(z.string(), z.unknown()).optional(),
});

export const intakeFormSchema = z.object({
  projectId: uuid,
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().max(2000).optional(),
  taskTypeId: uuid,
  priorityId: uuid,
  statusId: uuid,
});

export const intakeSubmitSchema = z.object({
  title: z.string().trim().min(1).max(180),
  body: z.string().trim().max(8000).optional(),
  submitterName: z.string().trim().max(120).optional(),
  submitterEmail: z.string().trim().email().max(180).optional(),
});

export const gitLinkSchema = z.object({
  provider: z.enum(['github', 'gitlab', 'bitbucket', 'other']),
  url: z.string().trim().url().max(500),
  title: z.string().trim().max(180).optional(),
  status: z.string().trim().max(40).optional(),
});

export const importTasksSchema = z.object({
  rows: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(180),
        description: z.string().trim().max(8000).optional(),
        dueOn: dateField.optional(),
        assigneeEmail: z.string().trim().email().optional(),
      }),
    )
    .min(1)
    .max(200),
});

export const scheduleBodySchema = z.object({
  startOn: dateField.nullable().optional(),
  dueOn: dateField.nullable().optional(),
});

export const intakeTriageSchema = z.object({
  status: z.enum(['accepted', 'declined']),
});

export const goalBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  description: z.string().trim().max(4000).nullable().optional(),
  status: z.enum(['planned', 'active', 'done', 'cancelled']).optional(),
  targetOn: dateField.nullable().optional(),
  ownerUserId: uuid.nullable().optional(),
  projectIds: z.array(uuid).max(80).optional(),
});

export const portfolioBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  description: z.string().trim().max(4000).nullable().optional(),
  projectIds: z.array(uuid).max(80).optional(),
});

export const dealOnboardingSchema = z.object({
  dealId: uuid,
});

export const raidBodySchema = z.object({
  projectId: uuid,
  kind: z.enum(['risk', 'assumption', 'issue', 'dependency', 'decision']),
  title: z.string().trim().min(1).max(180),
  detail: z.string().trim().max(8000).nullable().optional(),
  status: z.enum(['open', 'watching', 'mitigating', 'closed']).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  probability: z.number().int().min(1).max(5).optional(),
  impact: z.number().int().min(1).max(5).optional(),
  responseStrategy: z.enum(['avoid', 'mitigate', 'transfer', 'accept']).nullable().optional(),
  residualProbability: z.number().int().min(1).max(5).nullable().optional(),
  residualImpact: z.number().int().min(1).max(5).nullable().optional(),
  responseNote: z.string().trim().max(4000).nullable().optional(),
  slaDueOn: dateField.nullable().optional(),
  ownerUserId: uuid.nullable().optional(),
  dueOn: dateField.nullable().optional(),
  linkedTaskId: uuid.nullable().optional(),
  linkedDealId: uuid.nullable().optional(),
});

export const statusUpdateSchema = z.object({
  health: z.enum(['on_track', 'at_risk', 'off_track']),
  summary: z.string().trim().min(1).max(4000),
  accomplishments: z.string().trim().max(4000).nullable().optional(),
  blockers: z.string().trim().max(4000).nullable().optional(),
  nextSteps: z.string().trim().max(4000).nullable().optional(),
});

export const workRulesSchema = z.object({
  overdueAlerts: z.boolean().optional(),
  sprintClose: z.boolean().optional(),
  invoiceReady: z.boolean().optional(),
  healthFromSlip: z.boolean().optional(),
  staleUpdates: z.boolean().optional(),
  escalateRaid: z.boolean().optional(),
  staleDays: z.number().int().min(1).max(60).optional(),
});

export const baselineBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
});

export const milestoneBodySchema = z.object({
  milestone: z.boolean(),
});

export const changeBodySchema = z.object({
  projectId: uuid,
  kind: z.enum(['schedule', 'scope', 'budget', 'resource']),
  title: z.string().trim().min(1).max(180),
  reason: z.string().trim().max(4000).nullable().optional(),
  proposedStartOn: dateField.nullable().optional(),
  proposedDueOn: dateField.nullable().optional(),
  proposedBudget: z.number().nonnegative().nullable().optional(),
});

export const changeDecideSchema = z.object({
  status: z.enum(['approved', 'rejected']),
  decisionNote: z.string().trim().max(4000).nullable().optional(),
});

export const charterBodySchema = z.object({
  purpose: z.string().trim().max(4000).nullable().optional(),
  inScope: z.string().trim().max(4000).nullable().optional(),
  outOfScope: z.string().trim().max(4000).nullable().optional(),
  success: z.string().trim().max(4000).nullable().optional(),
  sponsorUserId: uuid.nullable().optional(),
});

export const raciBodySchema = z.object({
  projectId: uuid,
  workstream: z.string().trim().min(1).max(80),
  userId: uuid,
  role: z.enum(['R', 'A', 'C', 'I']),
});

export const stakeholderBodySchema = z.object({
  projectId: uuid,
  name: z.string().trim().min(1).max(120),
  userId: uuid.nullable().optional(),
  influence: z.enum(['low', 'medium', 'high']).optional(),
  interest: z.enum(['low', 'medium', 'high']).optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
});

export const meetingBodySchema = z.object({
  projectId: uuid,
  title: z.string().trim().min(1).max(180),
  heldOn: dateField,
  notes: z.string().trim().max(8000).nullable().optional(),
});

export const meetingActionSchema = z.object({
  title: z.string().trim().min(1).max(180),
  ownerUserId: uuid.nullable().optional(),
  dueOn: dateField.nullable().optional(),
});

export const lessonBodySchema = z.object({
  projectId: uuid,
  kind: z.enum(['worked', 'improve', 'avoid']),
  title: z.string().trim().min(1).max(180),
  detail: z.string().trim().max(4000).nullable().optional(),
});

export const gateBodySchema = z.object({
  projectId: uuid,
  name: z.string().trim().min(1).max(180),
  dueOn: dateField.nullable().optional(),
  evidence: z.string().trim().max(4000).nullable().optional(),
});

export const gateDecideSchema = z.object({
  status: z.enum(['passed', 'failed']),
  evidence: z.string().trim().max(4000).nullable().optional(),
});

export const benefitBodySchema = z.object({
  projectId: uuid,
  name: z.string().trim().min(1).max(180),
  metric: z.string().trim().min(1).max(180),
  unit: z.string().trim().max(40).nullable().optional(),
  baseline: z.number().nullable().optional(),
  target: z.number().nullable().optional(),
  actual: z.number().nullable().optional(),
  status: z.enum(['planned', 'tracking', 'realized', 'missed']).optional(),
  dueOn: dateField.nullable().optional(),
  goalId: uuid.nullable().optional(),
});

export const benefitPatchSchema = z.object({
  actual: z.number().nullable().optional(),
  target: z.number().nullable().optional(),
  status: z.enum(['planned', 'tracking', 'realized', 'missed']).optional(),
  dueOn: dateField.nullable().optional(),
  goalId: uuid.nullable().optional(),
});

export const closeoutBodySchema = z.object({
  handover: z.string().trim().max(8000).nullable().optional(),
  close: z.boolean().optional(),
});

export const watchlistBodySchema = z.object({
  kind: z.enum(['project', 'task']),
  targetId: uuid,
});

export const scoreBodySchema = z.object({
  projectId: uuid,
  taskId: uuid,
  businessValue: z.number().int().min(1).max(10),
  timeCriticality: z.number().int().min(1).max(10),
  riskReduction: z.number().int().min(1).max(10),
  jobSize: z.number().int().min(1).max(10),
});

export const crossDepBodySchema = z.object({
  fromProjectId: uuid,
  toProjectId: uuid,
  note: z.string().trim().max(4000).nullable().optional(),
});

export const holidayBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  holidayOn: dateField,
});

export const slaBodySchema = z.object({
  criticalDays: z.number().int().min(1).max(90).optional(),
  highDays: z.number().int().min(1).max(90).optional(),
  mediumDays: z.number().int().min(1).max(180).optional(),
  lowDays: z.number().int().min(1).max(180).optional(),
});

export const freezeBodySchema = z.object({
  projectId: uuid.nullable().optional(),
  name: z.string().trim().min(1).max(180),
  startsOn: dateField,
  endsOn: dateField,
  reason: z.string().trim().max(4000).nullable().optional(),
});

export const escalationBodySchema = z.object({
  projectId: uuid,
  raidId: uuid.nullable().optional(),
  title: z.string().trim().min(1).max(180),
  reason: z.string().trim().max(4000).nullable().optional(),
  ownerUserId: uuid.nullable().optional(),
  dueOn: dateField.nullable().optional(),
});

export const escalationPatchSchema = z.object({
  status: z.enum(['open', 'acked', 'resolved']).optional(),
  ownerUserId: uuid.nullable().optional(),
  dueOn: dateField.nullable().optional(),
});

export const cutoverBodySchema = z.object({
  goLiveOn: dateField.nullable().optional(),
  hypercareUntil: dateField.nullable().optional(),
  freezeStartsOn: dateField.nullable().optional(),
  status: z.enum(['planned', 'ready', 'live', 'hypercare', 'done']).optional(),
  rollbackPlan: z.string().trim().max(8000).nullable().optional(),
  notes: z.string().trim().max(8000).nullable().optional(),
});

export const cutoverStepBodySchema = z.object({
  title: z.string().trim().min(1).max(180),
  kind: z.enum(['prep', 'golive', 'rollback', 'hypercare']).optional(),
  ownerUserId: uuid.nullable().optional(),
  dueOn: dateField.nullable().optional(),
});

export const cutoverStepPatchSchema = z.object({
  status: z.enum(['open', 'done']).optional(),
});

export const companyLinkBodySchema = z.object({
  projectId: uuid,
  kind: z.enum(['deal', 'invoice', 'ticket', 'leave']),
  targetId: uuid,
  note: z.string().trim().max(4000).nullable().optional(),
});

export const resourceRequestBodySchema = z.object({
  projectId: uuid,
  userId: uuid,
  hours: z.number().positive().max(400),
  startOn: dateField.nullable().optional(),
  endOn: dateField.nullable().optional(),
  reason: z.string().trim().max(4000).nullable().optional(),
});

export const resourceDecideSchema = z.object({
  status: z.enum(['approved', 'rejected']),
});

export const qualityBodySchema = z.object({
  projectId: uuid,
  taskId: uuid.nullable().optional(),
  title: z.string().trim().min(1).max(180),
  kind: z.enum(['check', 'defect']).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
});

export const qualityPatchSchema = z.object({
  status: z.enum(['open', 'passed', 'failed']).optional(),
});

export const guestInviteSchema = z.object({
  email: z.string().trim().email().max(180),
  role: z.enum(['member', 'viewer']).optional(),
});

export const guestAcceptSchema = z.object({
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().min(1).max(80).optional(),
  password: z.string().min(10).max(128).optional(),
});

export const stickyTasksSchema = z.object({
  projectId: uuid.optional(),
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(180),
        description: z.string().trim().max(8000).optional(),
      }),
    )
    .min(1)
    .max(80),
});
