import { z } from 'zod';

const frequency = z.enum(['none', 'monthly', 'quarterly', 'yearly']);
const employmentType = z.enum(['full_time', 'part_time', 'contract', 'intern']);
const days = z.number().min(0).max(366);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

const typeFields = {
  code: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .regex(/^[A-Za-z0-9_-]+$/, 'Letters, digits, - and _ only')
    .transform((value) => value.toUpperCase()),
  name: z.string().trim().min(1).max(80),
  description: optionalText(500),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use #rrggbb'),
  isPaid: z.boolean(),
  isActive: z.boolean(),
  isCompOff: z.boolean(),
  annualQuota: days,
  accrualFrequency: frequency,
  accrualRate: days,
  maxBalance: days.nullable(),
  carryforwardAllowed: z.boolean(),
  carryforwardLimit: days.nullable(),
  encashmentAllowed: z.boolean(),
  lopOverflow: z.boolean(),
  allowHalfDay: z.boolean(),
  minNoticeDays: z.number().int().min(0).max(365),
  maxConsecutiveDays: z.number().int().min(1).max(366).nullable(),
  requiresReason: z.boolean(),
  requiresAttachment: z.boolean(),
  countWeekends: z.boolean(),
  countHolidays: z.boolean(),
  compOffExpiryDays: z.number().int().min(1).max(730),
  sortOrder: z.number().int().min(0).max(1000),
};

export const createLeaveTypeBodySchema = z
  .object({
    code: typeFields.code,
    name: typeFields.name,
    description: typeFields.description,
    color: typeFields.color.optional(),
    isPaid: typeFields.isPaid.optional(),
    isActive: typeFields.isActive.optional(),
    isCompOff: typeFields.isCompOff.optional(),
    annualQuota: typeFields.annualQuota.optional(),
    accrualFrequency: typeFields.accrualFrequency.optional(),
    accrualRate: typeFields.accrualRate.optional(),
    maxBalance: typeFields.maxBalance.optional(),
    carryforwardAllowed: typeFields.carryforwardAllowed.optional(),
    carryforwardLimit: typeFields.carryforwardLimit.optional(),
    encashmentAllowed: typeFields.encashmentAllowed.optional(),
    lopOverflow: typeFields.lopOverflow.optional(),
    allowHalfDay: typeFields.allowHalfDay.optional(),
    minNoticeDays: typeFields.minNoticeDays.optional(),
    maxConsecutiveDays: typeFields.maxConsecutiveDays.optional(),
    requiresReason: typeFields.requiresReason.optional(),
    requiresAttachment: typeFields.requiresAttachment.optional(),
    countWeekends: typeFields.countWeekends.optional(),
    countHolidays: typeFields.countHolidays.optional(),
    compOffExpiryDays: typeFields.compOffExpiryDays.optional(),
    sortOrder: typeFields.sortOrder.optional(),
  })
  .strict();

export const updateLeaveTypeBodySchema = createLeaveTypeBodySchema
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

const entitlementSchema = z.object({
  leaveTypeId: z.uuid(),
  annualQuota: days.nullable().optional(),
  accrualFrequency: frequency.nullable().optional(),
  accrualRate: days.nullable().optional(),
  maxBalance: days.nullable().optional(),
  carryforwardAllowed: z.boolean().nullable().optional(),
  carryforwardLimit: days.nullable().optional(),
  encashmentAllowed: z.boolean().nullable().optional(),
});

const policyFields = {
  name: z.string().trim().min(1).max(120),
  description: optionalText(500),
  departmentId: z.uuid().nullable().optional(),
  appliesToEmploymentType: employmentType.nullable().optional(),
  appliesToLocation: optionalText(120),
  accrualFrequency: frequency.nullable().optional(),
  accrualRate: days.nullable().optional(),
  maxBalance: days.nullable().optional(),
  carryforwardAllowed: z.boolean().nullable().optional(),
  carryforwardLimit: days.nullable().optional(),
  encashmentAllowed: z.boolean().nullable().optional(),
  isActive: z.boolean().optional(),
  entitlements: z.array(entitlementSchema).max(50).optional(),
};

export const createLeavePolicyBodySchema = z.object(policyFields);

export const updateLeavePolicyBodySchema = z
  .object({ ...policyFields, name: policyFields.name.optional() })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

export const listLeaveTypesQuerySchema = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export const listLeavePoliciesQuerySchema = z.object({
  departmentId: z.uuid().optional(),
  includeInactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export const updateLeaveSettingsBodySchema = z
  .object({
    weekendDays: z
      .array(z.number().int().min(0).max(6))
      .max(6)
      .transform((value) => [...new Set(value)].sort()),
    backdateLimitDays: z.number().int().min(0).max(3650),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');

export type CreateLeaveTypeBody = z.infer<typeof createLeaveTypeBodySchema>;
export type UpdateLeaveTypeBody = z.infer<typeof updateLeaveTypeBodySchema>;
export type CreateLeavePolicyBody = z.infer<typeof createLeavePolicyBodySchema>;
export type UpdateLeavePolicyBody = z.infer<typeof updateLeavePolicyBodySchema>;
export type ListLeaveTypesQuery = z.infer<typeof listLeaveTypesQuerySchema>;
export type ListLeavePoliciesQuery = z.infer<typeof listLeavePoliciesQuerySchema>;
export type UpdateLeaveSettingsBody = z.infer<typeof updateLeaveSettingsBodySchema>;
export type PolicyEntitlementInput = z.infer<typeof entitlementSchema>;
