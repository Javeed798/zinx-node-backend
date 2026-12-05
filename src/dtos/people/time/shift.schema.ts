import { z } from 'zod';

import { hhmm, isoDate } from './attendance.schema.js';

const days = z
  .array(z.number().int().min(0).max(6))
  .max(7)
  .transform((value) => [...new Set(value)].sort());

const shiftFields = {
  name: z.string().trim().min(1).max(80),
  startTime: hhmm,
  endTime: hhmm,
  breakMinutes: z.number().int().min(0).max(600),
  daysOfWeek: days,
  isNightShift: z.boolean(),
  isRotating: z.boolean(),
  rotationDays: z.number().int().min(1).max(90).nullable(),
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Use a #rrggbb colour')
    .nullable(),
};

export const createShiftBodySchema = z.object({
  name: shiftFields.name,
  startTime: shiftFields.startTime,
  endTime: shiftFields.endTime,
  breakMinutes: shiftFields.breakMinutes.optional(),
  daysOfWeek: shiftFields.daysOfWeek.optional(),
  isNightShift: shiftFields.isNightShift.optional(),
  isRotating: shiftFields.isRotating.optional(),
  rotationDays: shiftFields.rotationDays.optional(),
  color: shiftFields.color.optional(),
});
export type CreateShiftBody = z.infer<typeof createShiftBodySchema>;

export const updateShiftBodySchema = z
  .object({
    name: shiftFields.name.optional(),
    startTime: shiftFields.startTime.optional(),
    endTime: shiftFields.endTime.optional(),
    breakMinutes: shiftFields.breakMinutes.optional(),
    daysOfWeek: shiftFields.daysOfWeek.optional(),
    isNightShift: shiftFields.isNightShift.optional(),
    isRotating: shiftFields.isRotating.optional(),
    rotationDays: shiftFields.rotationDays.optional(),
    color: shiftFields.color.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type UpdateShiftBody = z.infer<typeof updateShiftBodySchema>;

export const assignShiftBodySchema = z
  .object({
    employeeIds: z.array(z.uuid()).min(1).max(500),
    /** Without dates the shift becomes the person's default; with dates it is a one-off block. */
    startDate: isoDate.optional(),
    endDate: isoDate.optional(),
  })
  .refine((value) => value.endDate === undefined || value.startDate !== undefined, {
    message: 'endDate needs a startDate',
    path: ['startDate'],
  })
  .refine((value) => !value.startDate || !value.endDate || value.endDate >= value.startDate, {
    message: 'endDate must not be before startDate',
    path: ['endDate'],
  });
export type AssignShiftBody = z.infer<typeof assignShiftBodySchema>;

export const unassignShiftBodySchema = z.object({ employeeIds: z.array(z.uuid()).min(1).max(500) });
export type UnassignShiftBody = z.infer<typeof unassignShiftBodySchema>;

export const rotateBodySchema = z.object({
  /** Ordered list of shifts to cycle through. */
  shiftIds: z.array(z.uuid()).min(2).max(6),
  employeeIds: z.array(z.uuid()).min(1).max(200),
  startDate: isoDate,
  rotationDays: z.number().int().min(1).max(90).default(7),
  cycles: z.number().int().min(1).max(26).default(4),
});
export type RotateBody = z.infer<typeof rotateBodySchema>;

export const rosterQuerySchema = z.object({
  from: isoDate,
  to: isoDate,
  departmentId: z.uuid().optional(),
});
export type RosterQuery = z.infer<typeof rosterQuerySchema>;

export const swapBodySchema = z.object({
  shiftId: z.uuid(),
  swapDate: isoDate,
  reason: z.string().trim().max(500).optional(),
  approverId: z.uuid().nullable().optional(),
  employeeId: z.uuid().optional(),
});
export type SwapBody = z.infer<typeof swapBodySchema>;

export const swapListQuerySchema = z.object({
  view: z.enum(['mine', 'review']).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  employeeId: z.uuid().optional(),
});
export type SwapListQuery = z.infer<typeof swapListQuerySchema>;
