import { z } from 'zod';

import { isoDate } from './attendance.schema.js';

export const createOvertimeBodySchema = z.object({
  employeeId: z.uuid().optional(),
  date: isoDate,
  minutes: z.number().int().min(15).max(960),
  reason: z.string().trim().min(3).max(1000),
});
export type CreateOvertimeBody = z.infer<typeof createOvertimeBodySchema>;

export const overtimeListQuerySchema = z.object({
  view: z.enum(['mine', 'review']).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  employeeId: z.uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type OvertimeListQuery = z.infer<typeof overtimeListQuerySchema>;

export const overtimeDecisionBodySchema = z
  .object({
    approvedMinutes: z.number().int().min(0).max(960).optional(),
    note: z
      .string()
      .trim()
      .max(500)
      .transform((value) => (value.length === 0 ? null : value))
      .nullable()
      .optional(),
  })
  .default({});
export type OvertimeDecisionBody = z.infer<typeof overtimeDecisionBodySchema>;

export const overtimeSummaryQuerySchema = z.object({ from: isoDate.optional(), to: isoDate.optional() });
export type OvertimeSummaryQuery = z.infer<typeof overtimeSummaryQuerySchema>;

export const thresholdBodySchema = z.object({ minutes: z.number().int().min(60).max(1440) });
export type ThresholdBody = z.infer<typeof thresholdBodySchema>;
