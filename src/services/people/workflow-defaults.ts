import type { FormField } from '../../dtos/people/workflow-task-data.js';
import type { CreateTemplateBody, TemplateTaskInput, WorkflowKind } from '../../dtos/people/workflow.schema.js';

/**
 * Starter templates (ported from `entire`'s seed routes, which created these
 * per workspace on request). Seeded idempotently by name.
 */
type TaskSpec = Partial<Omit<TemplateTaskInput, 'name' | 'taskType'>> & Pick<TemplateTaskInput, 'name' | 'taskType'>;

const task = (spec: TaskSpec): TemplateTaskInput => ({
  isRequired: true,
  assigneeRole: 'employee',
  dueAnchor: 'start',
  requiresReview: true,
  ...spec,
});

const PERSONAL_FIELDS: FormField[] = [
  { name: 'firstName', label: 'First name', type: 'text', required: true },
  { name: 'lastName', label: 'Last name', type: 'text', required: true },
  { name: 'email', label: 'Personal email', type: 'email', required: true },
  { name: 'phone', label: 'Phone', type: 'phone', required: true },
  { name: 'address', label: 'Address', type: 'textarea', required: true },
  { name: 'city', label: 'City', type: 'text', required: false },
  { name: 'state', label: 'State / region', type: 'text', required: false },
  { name: 'country', label: 'Country', type: 'text', required: false },
  { name: 'dateOfBirth', label: 'Date of birth', type: 'date', required: false },
  { name: 'emergencyContactName', label: 'Emergency contact name', type: 'text', required: true },
  { name: 'emergencyContactPhone', label: 'Emergency contact phone', type: 'phone', required: true },
];

const personalInfo = (offset: number) =>
  task({
    name: 'Complete personal information',
    description: 'Fill out your personal details and contact information',
    taskType: 'form_completion',
    dueOffsetDays: offset,
    estimatedMinutes: 10,
    formFields: PERSONAL_FIELDS,
  });

const govId = (offset: number) =>
  task({
    name: 'Upload government ID',
    description: 'Upload a clear photo or scan of your government-issued ID',
    taskType: 'document_upload',
    dueOffsetDays: offset,
    estimatedMinutes: 5,
    instructions: 'Accepted: PDF, JPG or PNG up to 10 MB. Make sure all four corners are visible.',
  });

const contract = (name: string, offset: number) =>
  task({
    name,
    description: 'Review the agreement, sign it and upload the signed copy',
    taskType: 'document_upload',
    dueOffsetDays: offset,
    dependsOnPosition: 1,
    estimatedMinutes: 20,
  });

const taxForms = (offset: number) =>
  task({
    name: 'Complete tax forms',
    description: 'Fill out required tax documentation',
    taskType: 'tax_forms',
    dueOffsetDays: offset,
    estimatedMinutes: 15,
  });

const banking = (name: string, offset: number) =>
  task({
    name,
    description: 'Provide banking details for payments',
    taskType: 'banking_information',
    dueOffsetDays: offset,
    dependsOnPosition: 1,
    estimatedMinutes: 5,
  });

const policy = (name: string, offset: number) =>
  task({
    name,
    description: 'Review company policies and procedures and acknowledge them',
    taskType: 'policy_acknowledgment',
    dueOffsetDays: offset,
    estimatedMinutes: 30,
  });

const training = (name: string, description: string, offset: number) =>
  task({ name, description, taskType: 'training', dueOffsetDays: offset, estimatedMinutes: 60 });

const meeting = (name: string, description: string, offset: number, extra: Partial<TemplateTaskInput> = {}) =>
  task({ name, description, taskType: 'meeting', dueOffsetDays: offset, estimatedMinutes: 30, ...extra });

const itSetup = (name: string, offset: number) =>
  task({
    name,
    description: 'Accounts created, equipment handed over, access confirmed',
    taskType: 'system_access',
    assigneeRole: 'it',
    requiresReview: false,
    dueOffsetDays: offset,
    estimatedMinutes: 45,
  });

export type DefaultTemplate = CreateTemplateBody & { kind: WorkflowKind };

export const DEFAULT_TEMPLATES: DefaultTemplate[] = [
  {
    kind: 'onboarding',
    name: 'New employee onboarding',
    description: 'Standard onboarding process for all new employees',
    isDefault: true,
    autoAssign: true,
    dueDays: 30,
    targetRole: 'employee',
    tasks: [
      personalInfo(3),
      govId(3),
      contract('Sign employment contract', 5),
      taxForms(7),
      banking('Set up banking information', 7),
      training('Complete safety training', 'Complete mandatory workplace safety training', 14),
      policy('Read employee handbook', 10),
      meeting('Meet with your direct manager', 'Schedule and attend a first meeting with your manager', 5),
      itSetup('IT account setup', 2),
      meeting('Team introduction', 'Meet your team members and colleagues', 10, { isRequired: false }),
      task({
        name: 'Welcome & goal setting',
        description: 'Manager walks the new joiner through role expectations and 30-60-90 day goals',
        taskType: 'other',
        assigneeRole: 'manager',
        requiresReview: false,
        dueOffsetDays: 14,
        estimatedMinutes: 45,
      }),
    ],
  },
  {
    kind: 'onboarding',
    name: 'Manager onboarding',
    description: 'Leadership onboarding for people managers',
    dueDays: 28,
    targetRole: 'manager',
    tasks: [
      personalInfo(3),
      govId(3),
      contract('Sign employment contract', 5),
      taxForms(7),
      training('Leadership training', 'Complete leadership and management training', 14),
      training('Performance management training', 'Learn the performance review process', 21),
      training('Company culture & values', 'Learn about company culture and values', 10),
      meeting('Meet with senior leadership', 'Meet with the senior leadership team', 10),
      meeting('Meet your direct reports', 'Meet your direct reports and team', 7),
      itSetup('IT account setup', 2),
    ],
  },
  {
    kind: 'onboarding',
    name: 'Contractor onboarding',
    description: 'Streamlined onboarding for contractors and freelancers',
    dueDays: 14,
    targetRole: 'contractor',
    tasks: [
      personalInfo(2),
      govId(2),
      contract('Sign contractor agreement', 3),
      banking('Set up payment information', 4),
      policy('Company policies review', 5),
      meeting('Project introduction', 'Meet with the project manager', 3),
      itSetup('IT access setup', 2),
    ],
  },
  {
    kind: 'onboarding',
    name: 'Intern onboarding',
    description: 'Onboarding for interns and temporary staff',
    dueDays: 7,
    targetRole: 'intern',
    tasks: [
      personalInfo(1),
      govId(1),
      policy('Read intern handbook', 2),
      meeting('Meet your mentor', 'Meet the mentor assigned to you', 2),
      itSetup('IT account setup', 1),
    ],
  },
  {
    kind: 'offboarding',
    name: 'Standard employee offboarding',
    description: 'Standard offboarding for a resigning employee',
    isDefault: true,
    dueDays: 14,
    separationType: 'voluntary',
    tasks: [
      offTask('Return company equipment', 'equipment_return', 'employee', -1),
      offTask('Complete exit interview', 'exit_interview', 'employee', -3),
      offTask('Knowledge transfer', 'knowledge_transfer', 'employee', -5),
      offTask('Sign final documents', 'document_signing', 'employee', -1),
      offTask('Revoke system access', 'access_revocation', 'it', 0, { requiresReview: false }),
      offTask('Process final payment', 'final_payment', 'hr', 3, { requiresReview: false }),
    ],
  },
  {
    kind: 'offboarding',
    name: 'Manager offboarding',
    description: 'Offboarding for people managers, including team transition',
    dueDays: 21,
    separationType: 'voluntary',
    tasks: [
      offTask('Return company equipment', 'equipment_return', 'employee', -1),
      offTask('Team transition planning', 'project_handover', 'manager', -7),
      offTask('Complete exit interview', 'exit_interview', 'employee', -3),
      offTask('Knowledge transfer', 'knowledge_transfer', 'employee', -5),
      offTask('Team notification', 'team_notification', 'manager', -5, { requiresReview: false }),
      offTask('Sign final documents', 'document_signing', 'employee', -1),
      offTask('Revoke system access', 'access_revocation', 'it', 0, { requiresReview: false }),
      offTask('Process final payment', 'final_payment', 'hr', 3, { requiresReview: false }),
    ],
  },
  {
    kind: 'offboarding',
    name: 'Contractor offboarding',
    description: 'Offboarding at the end of a contract',
    dueDays: 7,
    separationType: 'contract_end',
    tasks: [
      offTask('Return company equipment', 'equipment_return', 'employee', -1),
      offTask('Project handover', 'project_handover', 'employee', -3),
      offTask('Sign final documents', 'document_signing', 'employee', -1),
      offTask('Revoke system access', 'access_revocation', 'it', 0, { requiresReview: false }),
      offTask('Process final payment', 'final_payment', 'finance', 3, { requiresReview: false }),
    ],
  },
  {
    kind: 'offboarding',
    name: 'Retirement offboarding',
    description: 'Offboarding for retiring employees',
    dueDays: 30,
    separationType: 'retirement',
    tasks: [
      offTask('Return company equipment', 'equipment_return', 'employee', -1),
      offTask('Complete exit interview', 'exit_interview', 'employee', -7),
      offTask('Knowledge transfer', 'knowledge_transfer', 'employee', -14),
      offTask('Retirement celebration', 'other', 'hr', -2, { requiresReview: false, isRequired: false }),
      offTask('Sign final documents', 'document_signing', 'employee', -1),
      offTask('Benefits termination', 'benefits_termination', 'hr', 0, { requiresReview: false }),
      offTask('Revoke system access', 'access_revocation', 'it', 0, { requiresReview: false }),
      offTask('Process final payment', 'final_payment', 'hr', 3, { requiresReview: false }),
    ],
  },
  {
    kind: 'offboarding',
    name: 'Involuntary separation',
    description: 'Fast-track offboarding for involuntary separations',
    dueDays: 7,
    separationType: 'involuntary',
    tasks: [
      offTask('Return company equipment', 'equipment_return', 'employee', 0),
      offTask('Sign final documents', 'document_signing', 'employee', 0),
      offTask('Revoke system access', 'access_revocation', 'it', 0, { requiresReview: false }),
      offTask('Process final payment', 'final_payment', 'hr', 3, { requiresReview: false }),
    ],
  },
];

function offTask(
  name: string,
  taskType: TemplateTaskInput['taskType'],
  assigneeRole: TemplateTaskInput['assigneeRole'],
  offset: number,
  extra: Partial<TemplateTaskInput> = {},
): TemplateTaskInput {
  return task({
    name,
    taskType,
    assigneeRole,
    dueAnchor: 'last_working_day',
    dueOffsetDays: offset,
    ...extra,
  });
}
