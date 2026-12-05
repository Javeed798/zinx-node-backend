import { z } from 'zod';

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(50)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const createRoleBodySchema = z
  .object({
    slug: slugSchema,
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(240).nullable().optional(),
  })
  .strict();

export const updateRoleBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(240).nullable().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required',
  });
