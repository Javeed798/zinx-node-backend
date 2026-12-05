import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const sprintListQuerySchema = z.object({
  projectId: z.uuid().optional(),
  status: z.enum(['planned', 'active', 'completed']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export const createSprintBodySchema = z.object({
  projectId: z.uuid(),
  name: z.string().trim().min(1).max(120),
  goal: z.string().trim().max(2000).optional().nullable(),
  startOn: isoDate.optional().nullable(),
  endOn: isoDate.optional().nullable(),
});

export const updateSprintBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    goal: z.string().trim().max(2000).optional().nullable(),
    startOn: isoDate.optional().nullable(),
    endOn: isoDate.optional().nullable(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const sprintTasksBodySchema = z.object({
  taskIds: z.array(z.uuid()).min(1).max(200),
});

export const updateSprintTaskBodySchema = z.object({
  storyPoints: z.number().int().min(0).max(100).nullable().optional(),
});

export const backlogListQuerySchema = z.object({
  projectId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

export const reorderBacklogBodySchema = z.object({
  projectId: z.uuid(),
  taskIds: z.array(z.uuid()).min(1).max(500),
});

export type SprintListQuery = z.infer<typeof sprintListQuerySchema>;
export type CreateSprintBody = z.infer<typeof createSprintBodySchema>;
export type UpdateSprintBody = z.infer<typeof updateSprintBodySchema>;
export type BacklogListQuery = z.infer<typeof backlogListQuerySchema>;
export type ReorderBacklogBody = z.infer<typeof reorderBacklogBodySchema>;
