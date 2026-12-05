import { z } from 'zod';

import { recruitListQuerySchema } from './common.schema.js';

export const listOffersQuerySchema = recruitListQuerySchema;
export type ListOffersQuery = z.infer<typeof listOffersQuerySchema>;

export const createOfferBodySchema = z.object({
  candidateId: z.string().uuid(),
  jobId: z.string().uuid().nullable().optional(),
  salary: z.number().min(0),
  currency: z.string().trim().length(3).default('USD'),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  letterBody: z.string().trim().max(20000).nullable().optional(),
});

export const updateOfferBodySchema = createOfferBodySchema.partial().omit({ candidateId: true });

export type CreateOfferBody = z.infer<typeof createOfferBodySchema>;
export type UpdateOfferBody = z.infer<typeof updateOfferBodySchema>;
