import { z } from 'zod';

import { decisionBodySchema, extendedListQuerySchema } from './common.schema.js';

export const compensationListQuerySchema = extendedListQuerySchema;
export type CompensationListQuery = z.output<typeof compensationListQuerySchema>;

export const createCompensationBodySchema = z.object({
  employeeId: z.string().uuid(),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  basePay: z.number().positive(),
  currency: z.string().trim().length(3).optional(),
  payFrequency: z.enum(['weekly', 'biweekly', 'monthly', 'annual']).optional(),
  bonusTargetPct: z.number().min(0).max(100).optional().nullable(),
  equityNotes: z.string().trim().max(4000).optional().nullable(),
  changeReason: z.string().trim().min(1).max(500),
});
export type CreateCompensationBody = z.output<typeof createCompensationBodySchema>;

export const updateCompensationBodySchema = createCompensationBodySchema.partial().extend({
  status: z.enum(['draft', 'pending', 'approved', 'rejected', 'active', 'superseded']).optional(),
});
export type UpdateCompensationBody = z.output<typeof updateCompensationBodySchema>;

export const payrollRunListQuerySchema = extendedListQuerySchema.omit({ employeeId: true });
export type PayrollRunListQuery = z.output<typeof payrollRunListQuerySchema>;

export const createPayrollRunBodySchema = z.object({
  label: z.string().trim().min(1).max(120),
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type CreatePayrollRunBody = z.output<typeof createPayrollRunBodySchema>;

export const updatePayrollRunBodySchema = createPayrollRunBodySchema.partial().extend({
  status: z.enum(['draft', 'processing', 'posted', 'cancelled']).optional(),
});
export type UpdatePayrollRunBody = z.output<typeof updatePayrollRunBodySchema>;

export const createPayrollLineBodySchema = z.object({
  employeeId: z.string().uuid(),
  grossPay: z.number().min(0),
  deductions: z.number().min(0).optional(),
  netPay: z.number().min(0).optional(),
  components: z.record(z.string(), z.unknown()).optional(),
});
export type CreatePayrollLineBody = z.output<typeof createPayrollLineBodySchema>;

export const updatePayrollLineBodySchema = createPayrollLineBodySchema.partial();
export type UpdatePayrollLineBody = z.output<typeof updatePayrollLineBodySchema>;

export const benefitPlanListQuerySchema = extendedListQuerySchema.omit({ employeeId: true });
export type BenefitPlanListQuery = z.output<typeof benefitPlanListQuerySchema>;

export const createBenefitPlanBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['health', 'dental', 'vision', 'life', 'retirement', 'other']).optional(),
  provider: z.string().trim().max(200).optional().nullable(),
  description: z.string().trim().max(4000).optional().nullable(),
  isActive: z.boolean().optional(),
});
export type CreateBenefitPlanBody = z.output<typeof createBenefitPlanBodySchema>;

export const updateBenefitPlanBodySchema = createBenefitPlanBodySchema.partial();
export type UpdateBenefitPlanBody = z.output<typeof updateBenefitPlanBodySchema>;

export const enrollmentListQuerySchema = extendedListQuerySchema.extend({
  planId: z.string().uuid().optional(),
});
export type EnrollmentListQuery = z.output<typeof enrollmentListQuerySchema>;

export const createEnrollmentBodySchema = z.object({
  planId: z.string().uuid(),
  employeeId: z.string().uuid(),
  coverageLevel: z.enum(['employee', 'employee_spouse', 'family']).optional(),
});
export type CreateEnrollmentBody = z.output<typeof createEnrollmentBodySchema>;

export const updateEnrollmentBodySchema = z.object({
  coverageLevel: z.enum(['employee', 'employee_spouse', 'family']).optional(),
  status: z.enum(['pending', 'active', 'terminated', 'declined']).optional(),
});
export type UpdateEnrollmentBody = z.output<typeof updateEnrollmentBodySchema>;

export const expenseListQuerySchema = extendedListQuerySchema.extend({
  category: z.string().trim().optional(),
});
export type ExpenseListQuery = z.output<typeof expenseListQuerySchema>;

export const createExpenseBodySchema = z.object({
  employeeId: z.string().uuid().optional(),
  category: z.string().trim().min(1).max(80),
  amount: z.number().positive(),
  currency: z.string().trim().length(3).optional(),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().trim().min(1).max(2000),
  receiptRef: z.string().trim().max(200).optional().nullable(),
});
export type CreateExpenseBody = z.output<typeof createExpenseBodySchema>;

export const updateExpenseBodySchema = createExpenseBodySchema.partial().extend({
  status: z.enum(['draft', 'submitted', 'approved', 'rejected', 'reimbursed']).optional(),
});
export type UpdateExpenseBody = z.output<typeof updateExpenseBodySchema>;

export const financeDecisionSchema = decisionBodySchema;
