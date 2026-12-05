import { z } from 'zod';

export const listScopeSchema = z.enum(['mine', 'team', 'all', 'approvals']).default('mine');

export const extendedListQuerySchema = z.object({
  scope: listScopeSchema,
  status: z.string().trim().optional(),
  q: z.string().trim().max(200).optional(),
  employeeId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export type ExtendedListQuery = z.infer<typeof extendedListQuerySchema>;

export const reviewNoteBodySchema = z.object({
  note: z.string().trim().max(2000).optional(),
});

export const rejectBodySchema = z.object({
  reason: z.string().trim().min(1).max(2000),
});

export const recruitListQuerySchema = extendedListQuerySchema.extend({
  jobId: z.string().uuid().optional(),
  stage: z.string().trim().optional(),
});

export type RecruitListQuery = z.infer<typeof recruitListQuerySchema>;

export const exportQuerySchema = extendedListQuerySchema.extend({
  scope: listScopeSchema.default('all'),
});

export type ExportQuery = z.infer<typeof exportQuerySchema>;

export const decisionBodySchema = z.object({
  note: z.string().trim().max(2000).optional().nullable(),
});

export const financeDecisionSchema = decisionBodySchema;
