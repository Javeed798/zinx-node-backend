import { z } from 'zod';

import { ALL_TASK_TYPES, formFieldsSchema } from './workflow-task-data.js';

export const WORKFLOW_KINDS = ['onboarding', 'offboarding'] as const;
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number];

export const ASSIGNEE_ROLES = ['employee', 'manager', 'hr', 'it', 'finance'] as const;
export const DUE_ANCHORS = ['start', 'join_date', 'last_working_day'] as const;
export const SEPARATION_TYPES = [
  'voluntary',
  'involuntary',
  'retirement',
  'contract_end',
  'layoff',
  'termination',
] as const;
export const WORKFLOW_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled', 'overdue'] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

export const templateTaskSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: text(2000),
  taskType: z.enum(ALL_TASK_TYPES),
  isRequired: z.boolean().default(true),
  assigneeRole: z.enum(ASSIGNEE_ROLES).default('employee'),
  dueAnchor: z.enum(DUE_ANCHORS).default('start'),
  dueOffsetDays: z.number().int().min(-365).max(730).nullable().optional(),
  requiresReview: z.boolean().default(true),
  /** 1-based position of an earlier task that must be finished first. */
  dependsOnPosition: z.number().int().min(1).nullable().optional(),
  estimatedMinutes: z.number().int().min(1).max(100_000).nullable().optional(),
  instructions: text(4000),
  externalUrl: z
    .string()
    .trim()
    .max(500)
    .refine((value) => value === '' || /^https?:\/\//i.test(value), 'Must start with http:// or https://')
    .transform((value) => (value === '' ? null : value))
    .nullable()
    .optional(),
  formFields: formFieldsSchema.nullable().optional(),
});
export type TemplateTaskInput = z.infer<typeof templateTaskSchema>;

const templateFields = {
  name: z.string().trim().min(1).max(160),
  description: text(2000),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  autoAssign: z.boolean().optional(),
  dueDays: z.number().int().min(1).max(730).optional(),
  targetRole: text(40),
  separationType: z.enum(SEPARATION_TYPES).nullable().optional(),
  tasks: z.array(templateTaskSchema).min(1).max(80),
};

export const createTemplateBodySchema = z.object(templateFields);
export type CreateTemplateBody = z.infer<typeof createTemplateBodySchema>;

export const updateTemplateBodySchema = z
  .object({ ...templateFields, name: templateFields.name.optional(), tasks: templateFields.tasks.optional() })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type UpdateTemplateBody = z.infer<typeof updateTemplateBodySchema>;

export const startWorkflowBodySchema = z.object({
  employeeId: z.uuid(),
  templateId: z.uuid(),
  startDate: isoDate.optional(),
  dueDays: z.number().int().min(1).max(730).optional(),
  notes: text(2000),
  separationType: z.enum(SEPARATION_TYPES).optional(),
  separationReason: text(2000),
  lastWorkingDay: isoDate.nullable().optional(),
});
export type StartWorkflowBody = z.infer<typeof startWorkflowBodySchema>;

export const listWorkflowsQuerySchema = z.object({
  status: z.enum(WORKFLOW_STATUSES).optional(),
  search: z.string().trim().max(100).optional(),
  employeeId: z.uuid().optional(),
  templateId: z.uuid().optional(),
  overdue: z.enum(['true', 'false']).optional(),
});
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;

export const updateWorkflowBodySchema = z
  .object({
    notes: text(2000),
    dueDate: isoDate.optional(),
    separationType: z.enum(SEPARATION_TYPES).optional(),
    separationReason: text(2000),
    lastWorkingDay: isoDate.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type UpdateWorkflowBody = z.infer<typeof updateWorkflowBodySchema>;

export const completeWorkflowBodySchema = z.object({
  /** Offboarding: mark the employee as having left (status + leave_date). */
  applyToEmployee: z.boolean().optional(),
  leaveDate: isoDate.optional(),
  employeeStatus: z.enum(['terminated', 'inactive']).optional(),
});
export type CompleteWorkflowBody = z.infer<typeof completeWorkflowBodySchema>;

export const remindBodySchema = z.object({ message: text(500) });

export const submitTaskBodySchema = z.object({
  data: z.record(z.string(), z.unknown()).default({}),
  notes: text(2000),
});
export type SubmitTaskBody = z.infer<typeof submitTaskBodySchema>;

export const reviewTaskBodySchema = z.object({
  action: z.enum(['approve', 'reject', 'request_changes']),
  notes: text(2000),
});
export type ReviewTaskBody = z.infer<typeof reviewTaskBodySchema>;

export const skipTaskBodySchema = z.object({ notes: text(2000) });

export const reassignTaskBodySchema = z
  .object({
    assigneeEmployeeId: z.uuid().nullable().optional(),
    assigneeRole: z.enum(ASSIGNEE_ROLES).optional(),
    dueDate: isoDate.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change');
export type ReassignTaskBody = z.infer<typeof reassignTaskBodySchema>;

export const commentBodySchema = z.object({ body: z.string().trim().min(1).max(2000) });
