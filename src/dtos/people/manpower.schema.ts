import { z } from 'zod';

export const MANPOWER_STATUSES = ['draft', 'active', 'closed'] as const;

export const createManpowerPlanSchema = z.object({
  title: z.string().trim().min(2).max(120),
  departmentId: z.uuid().nullable().optional(),
  designationId: z.uuid().nullable().optional(),
  fiscalYear: z.coerce.number().int().min(2000).max(2100).nullable().optional(),
  periodLabel: z.string().trim().max(40).nullable().optional(),
  targetHeadcount: z.coerce.number().int().min(0),
  status: z.enum(MANPOWER_STATUSES).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});

export const updateManpowerPlanSchema = createManpowerPlanSchema.partial().refine((v) => Object.keys(v).length > 0, {
  message: 'Nothing to update',
});

export type CreateManpowerPlanBody = z.infer<typeof createManpowerPlanSchema>;
export type UpdateManpowerPlanBody = z.infer<typeof updateManpowerPlanSchema>;
