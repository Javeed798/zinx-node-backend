import { z } from 'zod';

import { PRODUCT_KEYS } from '../catalog/product-modules.js';

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(50)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const createWorkspaceBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    slug: slugSchema,
    timezone: z.string().trim().min(1).max(64).optional(),
    locale: z.string().trim().min(2).max(16).optional(),
    /** Licensed product modules; omit for full Studio bundle. Use `["aut"]` for Automations-only. */
    products: z.array(z.enum(PRODUCT_KEYS)).min(1).optional(),
  })
  .strict();

const preferencesSchema = z.object({
  inviteMembers: z.boolean(),
  guestAccess: z.boolean(),
  welcomeTips: z.boolean(),
  discoverable: z.boolean(),
  emailNotifications: z.boolean(),
  autosaveDocs: z.boolean(),
});

export const updateWorkspaceBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    slug: slugSchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    locale: z.string().trim().min(2).max(16).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    industry: z.string().trim().max(80).nullable().optional(),
    companySize: z.string().trim().max(40).nullable().optional(),
    preferences: preferencesSchema.partial().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required',
  });

export const replaceWorkspaceProductsBodySchema = z.object({
  products: z.array(z.enum(PRODUCT_KEYS)).min(1),
});
export type ReplaceWorkspaceProductsBody = z.output<typeof replaceWorkspaceProductsBodySchema>;
