import { z } from 'zod';

import { extendedListQuerySchema } from './common.schema.js';

export const listProbationsQuerySchema = extendedListQuerySchema;
export type ListProbationsQuery = z.infer<typeof listProbationsQuerySchema>;

export const createProbationBodySchema = z.object({
  employeeId: z.string().uuid(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reviewDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  mentorId: z.string().uuid().nullable().optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
});

export const updateProbationBodySchema = createProbationBodySchema.partial().extend({
  outcome: z.string().trim().max(2000).nullable().optional(),
});

export const extendProbationBodySchema = z.object({
  days: z.number().int().min(1).max(365),
  note: z.string().trim().max(2000).optional(),
});

export type CreateProbationBody = z.infer<typeof createProbationBodySchema>;
export type UpdateProbationBody = z.infer<typeof updateProbationBodySchema>;
export type ExtendProbationBody = z.infer<typeof extendProbationBodySchema>;
