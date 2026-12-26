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
