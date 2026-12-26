import { z } from 'zod';
import { optionalPageFields } from '../http/page.js';

const text = (max = 2000) => z.string().trim().min(1).max(max);
const optText = (max = 4000) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v.length === 0 ? null : v))
    .nullish();
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const amount = z.coerce.number().min(0).max(1_000_000_000);
const currency = z.string().trim().length(3).toUpperCase();

export const listQuery = z.object({
  status: z.string().trim().max(40).optional(),
  employeeId: uuid.optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  ...optionalPageFields,
});

// --- Core HR --------------------------------------------------------------------------------------
export const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'boolean', 'url'] as const;

export const customFieldBody = z.object({
  fieldKey: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_]{1,39}$/, 'Lowercase letters, digits and underscores; start with a letter'),
  label: text(80),
  fieldType: z.enum(FIELD_TYPES),
  options: z.array(text(80)).max(50).default([]),
  isRequired: z.boolean().default(false),
  helpText: optText(300),
  position: z.coerce.number().int().min(0).max(1000).default(0),
});
export const customFieldPatch = customFieldBody.omit({ fieldKey: true }).partial().extend({ isActive: z.boolean().optional() });
export const customValuesBody = z.object({ values: z.record(z.string(), z.unknown()) });

export const GENDERS = ['female', 'male', 'non_binary', 'other', 'prefer_not_to_say'] as const;
export const MARITAL = ['single', 'married', 'partnered', 'divorced', 'widowed', 'prefer_not_to_say'] as const;

/** Fields an employee may ask HR to change (protected from direct self-edit). */
export const changeFields = z
  .object({
    firstName: text(80),
    lastName: text(80),
    dateOfBirth: date,
    gender: z.enum(GENDERS),
    maritalStatus: z.enum(MARITAL),
    nationality: text(80),
    personalEmail: z.string().trim().email().max(200),
    jobTitle: text(120),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Propose at least one change');
export type ChangeFields = z.infer<typeof changeFields>;

export const changeRequestBody = z.object({ changes: changeFields, reason: optText(1000) });
export const reviewBody = z.object({ note: optText(1000) });
export const rejectBody = z.object({ reason: text(1000) });

export const personalBody = z
  .object({
    dateOfBirth: date.nullable(),
    gender: z.enum(GENDERS).nullable(),
    maritalStatus: z.enum(MARITAL).nullable(),
    nationality: optText(80),
    personalEmail: z.string().trim().email().max(200).nullable(),
  })
  .partial();

export const bulkBody = z.object({
  employeeIds: z.array(uuid).min(1).max(500),
  changes: z
    .object({
      managerId: uuid.nullable(),
      departmentId: uuid.nullable(),
      designationId: uuid.nullable(),
      employmentType: z.enum(['full_time', 'part_time', 'contract', 'intern']),
      shiftId: uuid.nullable(),
      jobTitle: text(120),
    })
    .partial()
    .refine((v) => Object.keys(v).length > 0, 'Choose at least one change'),
  dryRun: z.boolean().default(true),
  note: optText(500),
});

export const celebrationsQuery = z.object({ days: z.coerce.number().int().min(1).max(120).default(30) });
export const searchQuery = z.object({ q: z.string().trim().min(2).max(120), limit: z.coerce.number().int().min(1).max(50).default(20) });
export const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), entity: z.string().trim().max(60).optional() });

// --- Lifecycle ----------------------------------------------------------------------------------
export const welcomePackBody = z.object({
  firstDayAt: z.string().datetime({ offset: true }).nullish(),
  firstDayLocation: optText(200),
  message: optText(5000),
  contactEmployeeId: uuid.nullish(),
  checklist: z.array(z.object({ label: text(200), done: z.boolean().default(false) })).max(40).default([]),
  isPublished: z.boolean().default(false),
});
export const checklistToggle = z.object({ index: z.coerce.number().int().min(0).max(39), done: z.boolean() });

export const buddyBody = z.object({
  employeeId: uuid,
  buddyEmployeeId: uuid,
  startsOn: date,
  endsOn: date.nullish(),
  goals: optText(2000),
});
export const buddyPatch = z.object({ status: z.enum(['active', 'completed', 'cancelled']).optional(), endsOn: date.nullish(), goals: optText(2000) });
export const checkinBody = z.object({ mood: z.coerce.number().int().min(1).max(5).nullish(), notes: text(3000) });

export const EXIT_TYPES = ['voluntary', 'involuntary', 'retirement', 'contract_end', 'other'] as const;
export const EXIT_REASONS = [
  'compensation',
  'career_growth',
  'manager',
  'culture',
  'workload',
  'relocation',
  'personal',
  'better_offer',
  'role_fit',
  'performance',
  'restructuring',
  'retirement',
  'other',
] as const;
export const exitInterviewBody = z.object({
  employeeId: uuid,
  workflowId: uuid.nullish(),
  scheduledAt: z.string().datetime({ offset: true }).nullish(),
});
export const exitInterviewComplete = z.object({
  exitType: z.enum(EXIT_TYPES),
  primaryReason: z.enum(EXIT_REASONS),
  reasonDetail: optText(3000),
  wouldRehire: z.boolean().nullish(),
  wouldRecommend: z.coerce.number().int().min(0).max(10).nullish(),
  ratings: z
    .object({
      manager: z.number().int().min(1).max(5),
      culture: z.number().int().min(1).max(5),
      growth: z.number().int().min(1).max(5),
      pay: z.number().int().min(1).max(5),
      workload: z.number().int().min(1).max(5),
    })
    .partial()
    .default({}),
  feedback: optText(5000),
});

export const settlementLine = z.object({
  kind: z.enum(['earning', 'deduction']),
  category: text(40),
  label: text(200),
  amount,
});
export const settlementBody = z.object({ employeeId: uuid, workflowId: uuid.nullish(), notes: optText(2000) });
export const settlementPatch = z.object({ lines: z.array(settlementLine).max(60), notes: optText(2000) });

export const taskLinkBody = z.object({ linkKind: z.enum(['policy', 'course']).nullable(), linkId: uuid.nullable() });

// --- Growth ----------------------------------------------------------------------------------
const actionItem = z.object({ text: text(300), done: z.boolean().default(false), owner: z.enum(['manager', 'employee']).default('employee') });
export const oneOnOneBody = z.object({ employeeId: uuid, scheduledFor: z.string().datetime({ offset: true }), agenda: optText(4000) });
export const oneOnOnePatch = z.object({
  scheduledFor: z.string().datetime({ offset: true }).optional(),
  agenda: optText(4000),
  sharedNotes: optText(8000),
  managerNotes: optText(8000),
  actionItems: z.array(actionItem).max(40).optional(),
  mood: z.coerce.number().int().min(1).max(5).nullish(),
  status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
});

export const BADGES = ['teamwork', 'customer_focus', 'innovation', 'leadership', 'above_and_beyond', 'mentorship', 'quality', 'thank_you'] as const;
export const recognitionBody = z.object({ toEmployeeId: uuid, badge: z.enum(BADGES), message: text(1000) });

export const skillBody = z.object({ name: text(80), category: optText(60), description: optText(500) });
export const employeeSkillBody = z.object({ skillId: uuid, level: z.coerce.number().int().min(1).max(5) });
export const requirementBody = z.object({ designationId: uuid, skillId: uuid, requiredLevel: z.coerce.number().int().min(1).max(5) });
export const matrixQuery = z.object({ departmentId: uuid.optional(), designationId: uuid.optional() });

export const successionBody = z.object({
  title: text(160),
  designationId: uuid.nullish(),
  incumbentEmployeeId: uuid.nullish(),
  criticality: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  vacancyRisk: z.enum(['low', 'medium', 'high']).default('medium'),
  notes: optText(3000),
});
export const successionPatch = successionBody.partial().extend({ status: z.enum(['active', 'archived']).optional() });
export const candidateBody = z.object({
  employeeId: uuid,
  readiness: z.enum(['ready_now', 'one_to_two_years', 'three_plus_years']),
  notes: optText(2000),
});

export const ruleBody = z.object({
  name: text(120),
  targetKind: z.enum(['policy', 'course']),
  targetId: uuid,
  audience: z.enum(['all', 'department', 'designation', 'employment_type']).default('all'),
  audienceValue: optText(80),
  dueDays: z.coerce.number().int().min(0).max(365).default(14),
  onHire: z.boolean().default(true),
});
export const rulePatch = ruleBody.partial().extend({ isActive: z.boolean().optional() });

// --- Relations ---------------------------------------------------------------------------------
export const CASE_KINDS = ['grievance', 'disciplinary', 'investigation', 'performance_improvement'] as const;
export const CASE_ACTIONS = ['no_action', 'counselling', 'verbal_warning', 'written_warning', 'final_warning', 'suspension', 'termination', 'other'] as const;
export const caseBody = z.object({
  kind: z.enum(CASE_KINDS),
  subjectEmployeeId: uuid.nullish(),
  title: text(200),
  description: text(8000),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  isAnonymous: z.boolean().default(false),
});
export const casePatch = z.object({
  status: z.enum(['open', 'investigating', 'action_pending', 'resolved', 'closed']).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  assignedTo: uuid.nullish(),
  outcome: optText(4000),
  actionTaken: z.enum(CASE_ACTIONS).nullish(),
});
export const caseNoteBody = z.object({ body: text(8000), isInternal: z.boolean().default(true) });

export const letterTemplateBody = z.object({
  name: text(120),
  kind: z.enum(['employment', 'salary', 'experience', 'relieving', 'warning', 'appreciation', 'address_proof', 'other']).default('other'),
  body: text(20000),
});
export const letterTemplatePatch = letterTemplateBody.partial().extend({ isActive: z.boolean().optional() });
export const issueLetterBody = z.object({ templateId: uuid, employeeId: uuid, title: optText(200), extra: z.record(z.string(), z.string().max(500)).default({}) });
export const expiryScanBody = z.object({ withinDays: z.coerce.number().int().min(1).max(365).default(30) });

// --- Pay -----------------------------------------------------------------------------------------
export const loanBody = z.object({
  kind: z.enum(['loan', 'advance']).default('loan'),
  principal: z.coerce.number().positive().max(100_000_000),
  currency: currency.default('USD'),
  installments: z.coerce.number().int().min(1).max(120),
  startMonth: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM'),
  purpose: text(500),
});
export const loanApproveBody = z.object({ note: optText(1000), interestRatePct: z.coerce.number().min(0).max(60).default(0) });
export const collectBody = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM'), payrollRunId: uuid.nullish() });

export const payGradeBody = z
  .object({ code: text(20), name: text(120), currency: currency.default('USD'), minPay: amount, midPay: amount, maxPay: amount, notes: optText(1000) })
  .refine((v) => v.minPay <= v.midPay && v.midPay <= v.maxPay, 'Minimum ≤ midpoint ≤ maximum');
export const gradeMapBody = z.object({ designationId: uuid, payGradeId: uuid.nullable() });

export const travelBody = z
  .object({
    purpose: text(500),
    origin: text(120),
    destination: text(120),
    departOn: date,
    returnOn: date,
    travelMode: z.enum(['flight', 'train', 'bus', 'car', 'other']).default('flight'),
    estimatedCost: amount.default(0),
    advanceRequested: amount.default(0),
    currency: currency.default('USD'),
  })
  .refine((v) => v.returnOn >= v.departOn, { message: 'Return date must be on or after departure', path: ['returnOn'] });
export const travelCompleteBody = z.object({ actualCost: amount, description: optText(500) });

// --- Planning ----------------------------------------------------------------------------------
export const budgetBody = z.object({
  departmentId: uuid.nullish(),
  fiscalYear: z.coerce.number().int().min(2000).max(2100),
  budgetHeadcount: z.coerce.number().int().min(0).max(1_000_000),
  budgetCost: amount.default(0),
  currency: currency.default('USD'),
  notes: optText(1000),
});
export const analyticsQuery = z.object({ months: z.coerce.number().int().min(3).max(36).default(12) });
export const budgetQuery = z.object({ fiscalYear: z.coerce.number().int().min(2000).max(2100).optional() });
