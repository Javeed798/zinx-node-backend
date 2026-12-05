import { z } from 'zod';

const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();

export const createTaskBodySchema = z.object({
  name: z.string().trim().min(1).max(180),
  description: z.string().trim().max(8000).optional(),
  parentId: z.uuid().nullable().optional(),
  taskTypeId: z.uuid(),
  statusId: z.uuid(),
  priorityId: z.uuid(),
  assigneeId: z.uuid().nullable().optional(),
  startOn: dateField,
  dueOn: dateField,
  estimateMinutes: z.number().int().nonnegative().nullable().optional(),
  blockedReason: z.string().trim().max(400).nullable().optional(),
  transitionNote: z.string().trim().max(2000).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

export const updateTaskBodySchema = createTaskBodySchema.partial();

export const createCheckBodySchema = z.object({
  label: z.string().trim().min(1).max(200),
});

export const updateCheckBodySchema = z.object({
  label: z.string().trim().min(1).max(200).optional(),
  done: z.boolean().optional(),
});

export const createTaskCommentBodySchema = z.object({
  body: z.string().trim().min(1).max(8000),
});

export const attachTaskFileBodySchema = z.object({
  fileId: z.uuid(),
});

export type CreateTaskBody = z.infer<typeof createTaskBodySchema>;
export type UpdateTaskBody = z.infer<typeof updateTaskBodySchema>;
