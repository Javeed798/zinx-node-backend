import { z } from 'zod';

import { isoDate } from './attendance.schema.js';

const minutes = z.number().int().min(1).max(1440);
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable();

export const weekQuerySchema = z.object({
  /** Any date in the week; normalised to that week's Monday. */
  weekStart: isoDate.optional(),
  employeeId: z.uuid().optional(),
});
export type WeekQuery = z.infer<typeof weekQuerySchema>;

/** Hours can be sent for convenience; they are stored as whole minutes. */
const entryFields = {
  description: text(500).optional(),
  projectId: z.uuid().nullable().optional(),
  taskId: z.uuid().nullable().optional(),
  taskName: text(160).optional(),
  billable: z.boolean().optional(),
  hourlyRate: z.number().min(0).max(100_000).nullable().optional(),
};

export const createEntryBodySchema = z
  .object({
    employeeId: z.uuid().optional(),
    date: isoDate,
    minutes: minutes.optional(),
    hours: z.number().min(0).max(24).optional(),
    ...entryFields,
  })
  .refine((value) => value.minutes !== undefined || (value.hours ?? 0) > 0, {
    message: 'Enter the time spent',
    path: ['minutes'],
  });
export type CreateEntryBody = z.infer<typeof createEntryBodySchema>;

export const updateEntryBodySchema = z
  .object({
    date: isoDate.optional(),
    minutes: minutes.optional(),
    hours: z.number().min(0.01).max(24).optional(),
    ...entryFields,
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type UpdateEntryBody = z.infer<typeof updateEntryBodySchema>;

export const submitBodySchema = z.object({
  weekStart: isoDate,
  employeeId: z.uuid().optional(),
  notes: text(1000).optional(),
});
export type SubmitBody = z.infer<typeof submitBodySchema>;

export const reviewBodySchema = z
  .object({ note: text(500).optional() })
  .default({});
export type ReviewBody = z.infer<typeof reviewBodySchema>;

export const sheetListQuerySchema = z.object({
  view: z.enum(['mine', 'review']).optional(),
  status: z.enum(['draft', 'submitted', 'approved', 'rejected']).optional(),
  employeeId: z.uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type SheetListQuery = z.infer<typeof sheetListQuerySchema>;

export const taskOptionsQuerySchema = z.object({
  search: z.string().trim().max(80).optional(),
  all: z.enum(['true', 'false']).optional(),
});
export type TaskOptionsQuery = z.infer<typeof taskOptionsQuerySchema>;

export const timeReportQuerySchema = z.object({
  groupBy: z.enum(['employee', 'project', 'task']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  status: z.enum(['draft', 'submitted', 'approved', 'rejected']).optional(),
});
export type TimeReportQuery = z.infer<typeof timeReportQuerySchema>;
