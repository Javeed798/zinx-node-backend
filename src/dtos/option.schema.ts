import { z } from 'zod';

import { OPTION_KINDS } from '../catalog/option-catalog.js';
import { OPTION_LIFECYCLE_STATUSES } from '../catalog/option-lifecycle.js';

export const optionKindSchema = z.enum(OPTION_KINDS);

const colorField = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const lifecycleStatusSchema = z.enum(OPTION_LIFECYCLE_STATUSES);

export const createOptionBodySchema = z.object({
  kind: optionKindSchema,
  name: z.string().trim().min(1).max(80),
  symbol: z.string().trim().max(8).optional(),
  color: colorField.optional(),
  lifecycleStatus: lifecycleStatusSchema.optional(),
});

export const updateOptionBodySchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    color: colorField.nullable().optional(),
    lifecycleStatus: lifecycleStatusSchema.optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined || value.color !== undefined || value.lifecycleStatus !== undefined,
    { message: 'Nothing to update' },
  );

export type CreateOptionBody = z.infer<typeof createOptionBodySchema>;
export type UpdateOptionBody = z.infer<typeof updateOptionBodySchema>;
