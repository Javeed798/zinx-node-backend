import { z } from 'zod';

import { recruitListQuerySchema } from './common.schema.js';

export const listInterviewsQuerySchema = recruitListQuerySchema;
export type ListInterviewsQuery = z.infer<typeof listInterviewsQuerySchema>;

export const createInterviewBodySchema = z.object({
  candidateId: z.string().uuid(),
  jobId: z.string().uuid().nullable().optional(),
  scheduledAt: z.string().datetime(),
  durationMinutes: z.number().int().min(15).max(480).default(60),
  mode: z.enum(['phone', 'video', 'in_person']).default('video'),
  locationOrLink: z.string().trim().max(500).nullable().optional(),
  interviewerIds: z.array(z.string().uuid()).default([]),
});

export const updateInterviewBodySchema = createInterviewBodySchema.partial().omit({ candidateId: true });

export const completeInterviewBodySchema = z.object({
  rating: z.number().int().min(1).max(5).optional(),
  feedback: z.string().trim().max(8000).optional(),
});

export type CreateInterviewBody = z.infer<typeof createInterviewBodySchema>;
export type UpdateInterviewBody = z.infer<typeof updateInterviewBodySchema>;
export type CompleteInterviewBody = z.infer<typeof completeInterviewBodySchema>;
