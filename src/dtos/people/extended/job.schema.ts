import { z } from 'zod';

import { recruitListQuerySchema } from './common.schema.js';

export const listJobsQuerySchema = recruitListQuerySchema.omit({ jobId: true, stage: true });
export type ListJobsQuery = z.infer<typeof listJobsQuerySchema>;

export const createJobBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  departmentId: z.string().uuid().nullable().optional(),
  locationText: z.string().trim().max(200).nullable().optional(),
  employmentType: z.enum(['full_time', 'part_time', 'contract', 'intern']).default('full_time'),
  description: z.string().trim().max(20000).default(''),
  requirements: z.string().trim().max(20000).nullable().optional(),
  salaryMin: z.number().min(0).nullable().optional(),
  salaryMax: z.number().min(0).nullable().optional(),
  currency: z.string().trim().length(3).default('USD'),
  openings: z.number().int().min(0).max(999).default(1),
});

export const updateJobBodySchema = createJobBodySchema.partial();

export type CreateJobBody = z.infer<typeof createJobBodySchema>;
export type UpdateJobBody = z.infer<typeof updateJobBodySchema>;
