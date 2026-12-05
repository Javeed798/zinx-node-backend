import { z } from 'zod';

import { ORGANIZATION_TYPES } from '../types/organization.js';

const organizationTypeSchema = z.enum(ORGANIZATION_TYPES);

export const createOrganizationBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    type: organizationTypeSchema,
    memberCount: z.number().int().min(1).max(10000),
    timezone: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const updateOrganizationBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    type: organizationTypeSchema.optional(),
    memberCount: z.number().int().min(1).max(10000).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required',
  });
