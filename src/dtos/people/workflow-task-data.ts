import { z } from 'zod';

import { ValidationError } from '../../errors/validation-error.js';
import { zodDetails } from '../../http/zod-details.js';

/**
 * Typed task submissions. One schema per task type (ported from `entire`'s
 * `schema/onboarding|offboarding/task-schemas.ts`, which mirrored its
 * per-type Prisma tables). The validated object is stored in
 * `peo_workflow_tasks.data`. Dates are ISO strings (YYYY-MM-DD or full ISO).
 */

export const ONBOARDING_TASK_TYPES = [
  'document_upload',
  'form_completion',
  'training',
  'meeting',
  'system_access',
  'policy_acknowledgment',
  'banking_information',
  'tax_forms',
  'other',
] as const;

export const OFFBOARDING_TASK_TYPES = [
  'equipment_return',
  'access_revocation',
  'knowledge_transfer',
  'exit_interview',
  'document_signing',
  'final_payment',
  'benefits_termination',
  'data_handover',
  'project_handover',
  'team_notification',
  'other',
] as const;

export const ALL_TASK_TYPES = [
  ...ONBOARDING_TASK_TYPES,
  ...OFFBOARDING_TASK_TYPES.filter((type) => type !== 'other'),
] as const;

export type TaskType = (typeof ALL_TASK_TYPES)[number];

/** Task types whose payload is personal financial data (hidden from managers). */
export const SENSITIVE_TASK_TYPES: readonly string[] = ['banking_information', 'tax_forms'];

const required = (label: string, max = 2000) =>
  z.string({ error: `${label} is required` }).trim().min(1, `${label} is required`).max(max);
const optional = (max = 4000) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? undefined : value))
    .nullish()
    .transform((value) => value ?? undefined);
const flag = z.boolean().optional();
const count = (min = 0, max = 100_000) =>
  z.preprocess(
    (value) => (value === '' || value === null ? undefined : typeof value === 'string' ? Number(value) : value),
    z.number().min(min).max(max).optional(),
  );
const money = z.preprocess(
  (value) => (value === '' || value === null ? undefined : typeof value === 'string' ? Number(value) : value),
  z.number().min(0).max(1_000_000_000).optional(),
);
const when = (label: string) => required(label, 40);
const whenOptional = optional(40);

const SCHEMAS: Record<TaskType, z.ZodType<Record<string, unknown>>> = {
  document_upload: z.object({
    documentType: required('Document type', 120),
    documentName: required('Document name', 200),
    notes: optional(),
  }),
  form_completion: z.object({
    formName: required('Form name', 200),
    submittedData: required('Submitted data', 8000),
    duration: count(1, 10_000),
    additionalNotes: optional(),
  }),
  training: z.object({
    trainingName: required('Training name', 200),
    trainingType: required('Training type', 120),
    completionDate: whenOptional,
    duration: count(1, 100_000),
    score: count(0, 100),
    passed: flag,
    certificateReceived: flag,
    instructorName: optional(200),
    trainingMaterials: optional(),
    feedback: optional(),
  }),
  meeting: z.object({
    meetingTitle: required('Meeting title', 200),
    meetingDate: when('Meeting date'),
    duration: count(1, 100_000),
    attendees: required('Attendees'),
    meetingType: required('Meeting type', 120),
    location: optional(300),
    agenda: optional(),
    outcomes: optional(),
    followUpRequired: flag,
    followUpDate: whenOptional,
    additionalNotes: optional(),
  }),
  system_access: z.object({
    systemName: required('System name', 200),
    accessType: required('Access type', 120),
    accessGrantedDate: whenOptional,
    username: optional(200),
    accessLevel: optional(120),
    permissions: optional(),
    trainingCompleted: flag,
    trainingDate: whenOptional,
    securityAcknowledgment: flag,
    additionalNotes: optional(),
  }),
  policy_acknowledgment: z.object({
    policyName: required('Policy name', 200),
    policyVersion: optional(60),
    acknowledgmentDate: when('Acknowledgment date'),
    acknowledgmentMethod: required('Acknowledgment method', 120),
    digitalSignature: optional(200),
    witnessName: optional(200),
    witnessSignature: optional(200),
    understandingConfirmed: z.literal(true, { error: 'You must confirm you have read and understood the policy' }),
    questionsRaised: optional(),
    additionalNotes: optional(),
  }),
  banking_information: z.object({
    bankName: required('Bank name', 200),
    accountType: required('Account type', 60),
    accountNumber: required('Account number', 60),
    routingNumber: required('Routing number', 60),
    accountHolderName: required('Account holder name', 200),
    ifscCode: optional(40),
    bankAddress: optional(400),
    swiftCode: optional(40),
    iban: optional(60),
    notes: optional(),
  }),
  tax_forms: z.object({
    taxId: required('Tax ID', 60),
    filingStatus: required('Filing status', 80),
    numberOfDependents: count(0, 50),
    additionalWithholding: money,
    hasMultipleJobs: flag,
    spouseWorks: flag,
    dependentsUnder17: count(0, 50),
    dependentsOver17: count(0, 50),
    otherIncome: money,
    deductions: money,
    stateOfResidence: optional(100),
    exemptFromWithholding: flag,
    notes: optional(),
  }),
  other: z.object({
    taskName: required('Task name', 200),
    completionSummary: required('Completion summary', 4000),
    completionDate: whenOptional,
    duration: count(1, 100_000),
    resourcesUsed: optional(),
    challengesFaced: optional(),
    lessonsLearned: optional(),
    additionalNotes: optional(),
  }),
  equipment_return: z.object({
    equipmentList: required('Equipment list', 4000),
    returnLocation: required('Return location', 300),
    returnDate: whenOptional,
    conditionNotes: optional(),
    witnessName: optional(200),
    witnessSignature: optional(200),
  }),
  exit_interview: z.object({
    interviewDate: when('Interview date'),
    interviewerName: required('Interviewer name', 200),
    interviewerRole: required('Interviewer role', 200),
    interviewDuration: count(1, 10_000),
    feedback: required('Feedback', 8000),
    recommendations: optional(),
    satisfactionRating: count(1, 5),
    additionalComments: optional(),
  }),
  knowledge_transfer: z.object({
    transferMethod: required('Transfer method', 120),
    recipientName: required('Recipient name', 200),
    recipientRole: required('Recipient role', 200),
    recipientEmail: optional(254),
    transferDate: whenOptional,
    transferDuration: count(1, 100_000),
    transferSummary: required('Transfer summary', 8000),
    documentsProvided: optional(),
    systemsAccessTransferred: optional(),
    contactsTransferred: optional(),
    followUpRequired: flag,
    followUpDate: whenOptional,
  }),
  document_signing: z.object({
    documentsSigned: required('Documents signed', 4000),
    signingDate: when('Signing date'),
    witnessName: optional(200),
    witnessSignature: optional(200),
    signingLocation: optional(300),
    digitalSignature: flag,
    physicalSignature: flag,
    notarized: flag,
    notaryName: optional(200),
    additionalNotes: optional(),
  }),
  project_handover: z.object({
    projectName: required('Project name', 200),
    projectManager: required('Project manager', 200),
    handoverDate: whenOptional,
    handoverDuration: count(1, 100_000),
    projectStatus: required('Project status', 200),
    deliverablesCompleted: optional(),
    pendingTasks: optional(),
    nextSteps: optional(),
    risksAndIssues: optional(),
    resourcesTransferred: optional(),
    documentationProvided: optional(),
    stakeholderNotificationSent: flag,
  }),
  data_handover: z.object({
    dataTypes: required('Data types', 4000),
    storageLocation: required('Storage location', 400),
    accessCredentials: optional(),
    backupLocation: optional(400),
    handoverDate: whenOptional,
    dataOwner: optional(200),
    retentionPolicy: optional(),
    securityLevel: optional(120),
    accessRevoked: flag,
    dataDeleted: flag,
    additionalNotes: optional(),
  }),
  team_notification: z.object({
    notificationMethod: required('Notification method', 120),
    recipients: required('Recipients', 4000),
    notificationDate: whenOptional,
    messageSent: required('Message sent', 8000),
    followUpRequired: flag,
    followUpDate: whenOptional,
    acknowledgmentReceived: flag,
    additionalNotes: optional(),
  }),
  access_revocation: z.object({
    completedOn: whenOptional,
    reference: optional(300),
    completionNotes: optional(),
  }),
  final_payment: z.object({
    completedOn: whenOptional,
    reference: optional(300),
    completionNotes: optional(),
  }),
  benefits_termination: z.object({
    completedOn: whenOptional,
    reference: optional(300),
    completionNotes: optional(),
  }),
};

/** Custom form definition authored in a template (`form_fields`). */
export const formFieldSchema = z.object({
  name: z.string().trim().min(1).max(60).regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'Use letters, numbers and underscores'),
  label: z.string().trim().min(1).max(120),
  type: z.enum(['text', 'email', 'phone', 'date', 'textarea', 'select', 'checkbox', 'number']).default('text'),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
});
export const formFieldsSchema = z.array(formFieldSchema).max(40);
export type FormField = z.infer<typeof formFieldSchema>;

/** Validates a dynamic form against the fields a template declared. */
function validateDynamicForm(fields: readonly FormField[], raw: unknown): Record<string, unknown> {
  const source = typeof raw === 'object' && raw !== null ? ((raw as { values?: unknown }).values ?? raw) : {};
  const values = typeof source === 'object' && source !== null ? (source as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  const details: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.name];
    const empty = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    if (empty) {
      if (field.required && field.type !== 'checkbox') details[field.name] = `${field.label} is required`;
      else if (field.type === 'checkbox') out[field.name] = false;
      continue;
    }
    if (field.type === 'checkbox') {
      out[field.name] = value === true || value === 'true';
      if (field.required && out[field.name] !== true) details[field.name] = `${field.label} must be ticked`;
    } else if (field.type === 'number') {
      const parsed = Number(value);
      if (Number.isNaN(parsed)) details[field.name] = `${field.label} must be a number`;
      else out[field.name] = parsed;
    } else {
      const text = String(value).trim().slice(0, 4000);
      if (field.type === 'email' && !z.string().email().safeParse(text).success) {
        details[field.name] = `${field.label} must be a valid email`;
      } else if (field.type === 'select' && field.options && !field.options.includes(text)) {
        details[field.name] = `${field.label} must be one of the listed options`;
      } else {
        out[field.name] = text;
      }
    }
  }
  if (Object.keys(details).length > 0) throw new ValidationError(details);
  return { values: out };
}

export function isTaskType(value: string): value is TaskType {
  return (ALL_TASK_TYPES as readonly string[]).includes(value);
}

/** Validates and normalises a submission for a task. Throws `ValidationError`. */
export function validateTaskData(
  taskType: string,
  data: unknown,
  formFields: readonly FormField[] | null,
): Record<string, unknown> {
  if (!isTaskType(taskType)) throw new ValidationError({ taskType: 'Unknown task type' });
  if (taskType === 'form_completion' && formFields !== null && formFields.length > 0) {
    return validateDynamicForm(formFields, data);
  }
  const parsed = SCHEMAS[taskType].safeParse(data ?? {});
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}
