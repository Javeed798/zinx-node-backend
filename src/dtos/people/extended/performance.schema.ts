import { z } from 'zod';

import { decisionBodySchema, extendedListQuerySchema } from './common.schema.js';

export const reviewListQuerySchema = extendedListQuerySchema;
export type ReviewListQuery = z.output<typeof reviewListQuerySchema>;

export const createReviewBodySchema = z.object({
  employeeId: z.string().uuid().optional(),
  cycleName: z.string().trim().min(1).max(120),
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reviewerId: z.string().uuid().optional().nullable(),
  summary: z.string().trim().max(8000).optional().nullable(),
  strengths: z.string().trim().max(8000).optional().nullable(),
  improvements: z.string().trim().max(8000).optional().nullable(),
});
export type CreateReviewBody = z.output<typeof createReviewBodySchema>;

export const updateReviewBodySchema = createReviewBodySchema
  .partial()
  .extend({
    selfRating: z.number().int().min(1).max(5).optional().nullable(),
    managerRating: z.number().int().min(1).max(5).optional().nullable(),
    status: z
      .enum(['draft', 'self_review', 'manager_review', 'calibration', 'finalized', 'cancelled'])
      .optional(),
  });
export type UpdateReviewBody = z.output<typeof updateReviewBodySchema>;

export const reviewDecisionSchema = decisionBodySchema;

export const goalListQuerySchema = extendedListQuerySchema;
export type GoalListQuery = z.output<typeof goalListQuerySchema>;

export const createGoalBodySchema = z.object({
  employeeId: z.string().uuid().optional(),
  parentId: z.string().uuid().optional().nullable(),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(8000).optional().nullable(),
  metric: z.string().trim().max(200).optional().nullable(),
  targetValue: z.number().optional().nullable(),
  currentValue: z.number().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  weightPct: z.number().int().min(1).max(100).optional(),
});
export type CreateGoalBody = z.output<typeof createGoalBodySchema>;

export const updateGoalBodySchema = createGoalBodySchema.partial().extend({
  status: z.enum(['active', 'at_risk', 'completed', 'cancelled']).optional(),
});
export type UpdateGoalBody = z.output<typeof updateGoalBodySchema>;

export const feedbackListQuerySchema = extendedListQuerySchema.extend({
  kind: z.enum(['praise', 'constructive', 'request']).optional(),
});
export type FeedbackListQuery = z.output<typeof feedbackListQuerySchema>;

export const createFeedbackBodySchema = z.object({
  toEmployeeId: z.string().uuid(),
  fromEmployeeId: z.string().uuid().optional().nullable(),
  isAnonymous: z.boolean().optional(),
  kind: z.enum(['praise', 'constructive', 'request']).optional(),
  body: z.string().trim().min(1).max(8000),
  visibility: z.enum(['private', 'manager', 'hr']).optional(),
});
export type CreateFeedbackBody = z.output<typeof createFeedbackBodySchema>;
