import { z } from 'zod';

import { extendedListQuerySchema, rejectBodySchema, reviewNoteBodySchema } from './common.schema.js';

export const listPromotionsQuerySchema = extendedListQuerySchema;
export type ListPromotionsQuery = z.infer<typeof listPromotionsQuerySchema>;

export const createPromotionBodySchema = z.object({
  employeeId: z.string().uuid().optional(),
  fromDesignationId: z.string().uuid().nullable().optional(),
  toDesignationId: z.string().uuid(),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  payChangePct: z.number().min(-100).max(500).nullable().optional(),
  justification: z.string().trim().min(1).max(4000),
});

export const updatePromotionBodySchema = createPromotionBodySchema.partial();

export type CreatePromotionBody = z.infer<typeof createPromotionBodySchema>;
export type UpdatePromotionBody = z.infer<typeof updatePromotionBodySchema>;

export { rejectBodySchema, reviewNoteBodySchema };
