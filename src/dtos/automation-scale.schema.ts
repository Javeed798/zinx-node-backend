import { z } from 'zod';

export const evalDatasetBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
});
export type EvalDatasetBody = z.output<typeof evalDatasetBodySchema>;

export const evalCaseBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  triggerData: z.record(z.string(), z.unknown()).optional(),
  expected: z.record(z.string(), z.unknown()).optional(),
});
export type EvalCaseBody = z.output<typeof evalCaseBodySchema>;

export const callbackBodySchema = z.record(z.string(), z.unknown());
