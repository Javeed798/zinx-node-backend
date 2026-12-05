import { z } from 'zod';

import { recruitListQuerySchema } from './common.schema.js';

export const listCandidatesQuerySchema = recruitListQuerySchema;
export type ListCandidatesQuery = z.infer<typeof listCandidatesQuerySchema>;

export const createCandidateBodySchema = z.object({
  jobId: z.string().uuid().nullable().optional(),
  fullName: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().max(50).nullable().optional(),
  source: z.string().trim().max(100).default('direct'),
  stage: z.enum(['applied', 'screening', 'interview', 'offer', 'hired', 'rejected']).default('applied'),
  ownerId: z.string().uuid().nullable().optional(),
  resumeSummary: z.string().trim().max(8000).nullable().optional(),
});

export const updateCandidateBodySchema = createCandidateBodySchema.partial();

export type CreateCandidateBody = z.infer<typeof createCandidateBodySchema>;
export type UpdateCandidateBody = z.infer<typeof updateCandidateBodySchema>;
