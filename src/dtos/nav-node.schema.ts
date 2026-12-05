import { z } from 'zod';

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/);

const hrefSchema = z.string().trim().min(1).max(240);
const iconSchema = z.string().trim().min(1).max(64);
const positionSchema = z.number().int().min(0).max(100_000);

export const createNavNodeBodySchema = z
  .object({
    type: z.enum(['sidebar', 'subsidebar', 'module']),
    parentId: z.string().uuid().nullable().optional(),
    slug: slugSchema,
    name: z.string().trim().min(1).max(80),
    icon: iconSchema.nullable().optional(),
    href: hrefSchema.nullable().optional(),
    position: positionSchema.optional(),
  })
  .strict();

export const updateNavNodeBodySchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    icon: iconSchema.nullable().optional(),
    href: hrefSchema.nullable().optional(),
    position: positionSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required',
  });

export const reorderNavNodesBodySchema = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            position: positionSchema,
          })
          .strict(),
      )
      .min(1)
      .max(500),
  })
  .strict();
