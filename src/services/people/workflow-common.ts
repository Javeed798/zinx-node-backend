import { ValidationError } from '../../errors/validation-error.js';
import type { TemplateTaskInput, WorkflowKind } from '../../dtos/people/workflow.schema.js';
import {
  OFFBOARDING_TASK_TYPES,
  ONBOARDING_TASK_TYPES,
  SENSITIVE_TASK_TYPES,
} from '../../dtos/people/workflow-task-data.js';
import type { PeopleScope } from './people-access.js';

export const slugFor = (kind: WorkflowKind) => `people.${kind}` as const;
export const DOCUMENTS_SLUG = 'people.documents';

export const mineUrl = (orgId: string, workspaceId: string, kind: WorkflowKind) =>
  `/org/${orgId}/w/${workspaceId}/people/${kind}/mine`;
export const detailUrl = (orgId: string, workspaceId: string, kind: WorkflowKind, workflowId: string) =>
  `/org/${orgId}/w/${workspaceId}/people/${kind}/${workflowId}`;

export const kindLabel = (kind: WorkflowKind | string) => (kind === 'offboarding' ? 'Offboarding' : 'Onboarding');

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` plus whole days, in UTC so there is no DST drift. */
export function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Template tasks must use types that make sense for the kind, and dependencies must point backwards. */
export function assertTemplateTasks(kind: WorkflowKind, tasks: readonly TemplateTaskInput[]): void {
  const allowed: readonly string[] = kind === 'onboarding' ? ONBOARDING_TASK_TYPES : OFFBOARDING_TASK_TYPES;
  const details: Record<string, string> = {};
  tasks.forEach((task, index) => {
    if (!allowed.includes(task.taskType)) {
      details[`tasks.${index}.taskType`] = `"${task.taskType}" is not an ${kind} task type`;
    }
    if (task.dependsOnPosition != null && task.dependsOnPosition >= index + 1) {
      details[`tasks.${index}.dependsOnPosition`] = 'A task can only depend on an earlier task';
    }
    if (task.dueAnchor === 'last_working_day' && kind === 'onboarding') {
      details[`tasks.${index}.dueAnchor`] = 'Last working day only applies to offboarding';
    }
    if (task.dueAnchor === 'join_date' && kind === 'offboarding') {
      details[`tasks.${index}.dueAnchor`] = 'Join date only applies to onboarding';
    }
  });
  if (Object.keys(details).length > 0) throw new ValidationError(details);
}

export type TaskActors = {
  assigneeRole: string;
  assigneeEmployeeId: string | null;
  employeeId: string;
  managerEmployeeId: string | null;
};

/**
 * Who may start/submit a task:
 *  - HR always;
 *  - an explicitly assigned person (after "reassign") and nobody else of that role;
 *  - otherwise the employee for `employee` tasks and their direct manager for `manager` tasks.
 * `it` / `finance` tasks need HR or an explicit assignee (Holqen has no IT/finance role).
 */
export function canActOnTask(scope: PeopleScope, task: TaskActors): boolean {
  if (scope.isHr) return true;
  const self = scope.selfEmployeeId;
  if (self === null) return false;
  if (task.assigneeEmployeeId !== null) return task.assigneeEmployeeId === self;
  if (task.assigneeRole === 'employee') return self === task.employeeId;
  if (task.assigneeRole === 'manager') return self !== null && self === task.managerEmployeeId;
  return false;
}

/** HR, the employee, their manager. */
export function canViewWorkflow(
  scope: PeopleScope,
  workflow: { employeeId: string; managerEmployeeId: string | null },
): boolean {
  if (scope.isHr) return true;
  const self = scope.selfEmployeeId;
  return self !== null && (self === workflow.employeeId || self === workflow.managerEmployeeId);
}

/** Banking / tax payloads are only visible to HR, the employee and an explicit assignee. */
export function redactTask<T extends { taskType: string; data: Record<string, unknown> | null; assigneeEmployeeId: string | null }>(
  scope: PeopleScope,
  workflowEmployeeId: string,
  task: T,
): T & { dataRedacted: boolean } {
  const sensitive = SENSITIVE_TASK_TYPES.includes(task.taskType);
  const allowed =
    scope.isHr ||
    scope.selfEmployeeId === workflowEmployeeId ||
    (scope.selfEmployeeId !== null && scope.selfEmployeeId === task.assigneeEmployeeId);
  if (sensitive && !allowed) return { ...task, data: null, dataRedacted: task.data !== null };
  return { ...task, dataRedacted: false };
}

const CSV_RISKY = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (CSV_RISKY.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
