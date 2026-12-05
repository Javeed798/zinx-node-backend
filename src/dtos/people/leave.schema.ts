import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const year = z.coerce.number().int().min(2000).max(2100);
const boolQuery = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => value === 'true');
const note = z
  .string()
  .trim()
  .max(1000)
  .transform((value) => (value.length === 0 ? null : value))
  .nullable()
  .optional();

const attachmentSchema = z.object({
  name: z.string().trim().min(1).max(200),
  url: z.string().trim().min(1).max(1000),
  size: z.number().int().nonnegative().max(100_000_000).optional(),
  mimeType: z.string().trim().max(120).optional(),
});

export const createLeaveRequestBodySchema = z
  .object({
    /** HR may file on behalf of someone; everyone else files for themselves. */
    employeeId: z.uuid().optional(),
    leaveTypeId: z.uuid(),
    startDate: isoDate,
    endDate: isoDate,
    dayPart: z.enum(['full', 'first_half', 'second_half']).default('full'),
    reason: note,
    attachments: z.array(attachmentSchema).max(10).default([]),
  })
  .refine((value) => value.endDate >= value.startDate, {
    message: 'End date must not be before the start date',
    path: ['endDate'],
  });

export const previewLeaveQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid(),
  startDate: isoDate,
  endDate: isoDate,
  dayPart: z.enum(['full', 'first_half', 'second_half']).default('full'),
});

export const listLeaveRequestsQuerySchema = z.object({
  scope: z.enum(['mine', 'team', 'all', 'approvals']).default('mine'),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  search: z.string().trim().max(100).optional(),
});

export const decisionBodySchema = z.object({
  comment: note,
});

export const rejectBodySchema = z.object({
  reason: z.string().trim().min(1, 'A reason is required').max(1000),
});

export const cancelBodySchema = z.object({
  reason: note,
});

export const balancesQuerySchema = z.object({
  year: year.optional(),
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
  search: z.string().trim().max(100).optional(),
});

export const ledgerQuerySchema = z.object({
  year: year.optional(),
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid().optional(),
});

export const adjustBalanceBodySchema = z.object({
  employeeId: z.uuid(),
  leaveTypeId: z.uuid(),
  year: year.optional(),
  days: z
    .number()
    .min(-366)
    .max(366)
    .refine((value) => value !== 0, 'Adjustment cannot be zero'),
  note: z.string().trim().min(1, 'A note is required').max(500),
});

export const listAccrualsQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid().optional(),
  year: year.optional(),
});

export const manualAccrualBodySchema = z.object({
  employeeId: z.uuid(),
  leaveTypeId: z.uuid(),
  days: z.number().positive().max(366),
  policyId: z.uuid().nullable().optional(),
  description: note,
});

export const runAccrualBodySchema = z.object({
  frequency: z.enum(['monthly', 'quarterly', 'yearly']).optional(),
  /** Any date inside the period to credit; defaults to today. */
  asOf: isoDate.optional(),
});

export const requestCarryforwardBodySchema = z.object({
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid(),
  fromYear: year,
  days: z.number().positive().max(366),
  note,
});

export const runCarryforwardBodySchema = z.object({
  fromYear: year,
});

export const listByStatusQuerySchema = z.object({
  scope: z.enum(['mine', 'all']).default('mine'),
  status: z.string().trim().max(20).optional(),
  employeeId: z.uuid().optional(),
  year: year.optional(),
});

export const requestEncashmentBodySchema = z.object({
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid(),
  days: z.number().positive().max(366),
  year: year.optional(),
  note,
});

export const payEncashmentBodySchema = z.object({
  paymentRef: z.string().trim().max(120).optional(),
});

export const requestCompOffBodySchema = z.object({
  employeeId: z.uuid().optional(),
  workedDate: isoDate,
  days: z.number().min(0.5).max(5).multipleOf(0.5).default(1),
  reason: note,
});

export const approveCompOffBodySchema = z.object({
  days: z.number().min(0.5).max(5).multipleOf(0.5).optional(),
  expiresOn: isoDate.optional(),
  comment: note,
});

export const createReminderBodySchema = z.object({
  employeeId: z.uuid(),
  leaveTypeId: z.uuid(),
  expiryDate: isoDate,
  daysAtRisk: z.number().positive().max(366),
});

export const runReminderBodySchema = z.object({
  withinDays: z.number().int().min(1).max(365).default(60),
});

export const listRemindersQuerySchema = z.object({
  employeeId: z.uuid().optional(),
  withinDays: z.coerce.number().int().min(1).max(3650).optional(),
});

export const analyticsQuerySchema = z.object({
  year: year.optional(),
});

export const exportQuerySchema = z.object({
  format: z.enum(['csv', 'json']).default('csv'),
  scope: z.enum(['team', 'all']).default('all'),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  employeeId: z.uuid().optional(),
  leaveTypeId: z.uuid().optional(),
});

export const calendarQuerySchema = z.object({
  from: isoDate,
  to: isoDate,
  departmentId: z.uuid().optional(),
  includePending: boolQuery,
});

export type CreateLeaveRequestBody = z.infer<typeof createLeaveRequestBodySchema>;
export type PreviewLeaveQuery = z.infer<typeof previewLeaveQuerySchema>;
export type ListLeaveRequestsQuery = z.infer<typeof listLeaveRequestsQuerySchema>;
export type DecisionBody = z.infer<typeof decisionBodySchema>;
export type BalancesQuery = z.infer<typeof balancesQuerySchema>;
export type LedgerQuery = z.infer<typeof ledgerQuerySchema>;
export type AdjustBalanceBody = z.infer<typeof adjustBalanceBodySchema>;
export type ListAccrualsQuery = z.infer<typeof listAccrualsQuerySchema>;
export type ManualAccrualBody = z.infer<typeof manualAccrualBodySchema>;
export type RunAccrualBody = z.infer<typeof runAccrualBodySchema>;
export type RequestCarryforwardBody = z.infer<typeof requestCarryforwardBodySchema>;
export type ListByStatusQuery = z.infer<typeof listByStatusQuerySchema>;
export type RequestEncashmentBody = z.infer<typeof requestEncashmentBodySchema>;
export type RequestCompOffBody = z.infer<typeof requestCompOffBodySchema>;
export type ApproveCompOffBody = z.infer<typeof approveCompOffBodySchema>;
export type CreateReminderBody = z.infer<typeof createReminderBodySchema>;
export type ListRemindersQuery = z.infer<typeof listRemindersQuerySchema>;
export type ExportQuery = z.infer<typeof exportQuerySchema>;
export type CalendarQuery = z.infer<typeof calendarQuerySchema>;
export type LeaveAttachment = z.infer<typeof attachmentSchema>;
