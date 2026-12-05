import { z } from 'zod';

import { extendedListQuerySchema, rejectBodySchema, reviewNoteBodySchema } from './common.schema.js';

export const listTransfersQuerySchema = extendedListQuerySchema;
export type ListTransfersQuery = z.infer<typeof listTransfersQuerySchema>;

export const createTransferBodySchema = z.object({
  employeeId: z.string().uuid().optional(),
  fromDepartmentId: z.string().uuid().nullable().optional(),
  toDepartmentId: z.string().uuid(),
  fromLocationId: z.string().uuid().nullable().optional(),
  toLocationId: z.string().uuid().nullable().optional(),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(1).max(4000),
});

export const updateTransferBodySchema = createTransferBodySchema.partial();

export type CreateTransferBody = z.infer<typeof createTransferBodySchema>;
export type UpdateTransferBody = z.infer<typeof updateTransferBodySchema>;

export { rejectBodySchema, reviewNoteBodySchema };
