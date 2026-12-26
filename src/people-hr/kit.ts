import { randomUUID } from 'node:crypto';

import type { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { zodDetails } from '../http/zod-details.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { Actor } from '../types/actor.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';

/** Module slugs owned by the HR suite (nav entries + RBAC). */
export const HR_SLUGS = {
  customFields: 'people.custom-fields',
  bulk: 'people.bulk-updates',
  changeRequests: 'people.change-requests',
  celebrations: 'people.celebrations',
  search: 'people.search',
  audit: 'people.audit',
  preboarding: 'people.preboarding',
  buddies: 'people.buddies',
  exitInterviews: 'people.exit-interviews',
  settlements: 'people.settlements',
  oneOnOnes: 'people.one-on-ones',
  recognition: 'people.recognition',
  skills: 'people.skills',
  succession: 'people.succession',
  assignments: 'people.auto-assign',
  cases: 'people.cases',
  letters: 'people.letters',
  loans: 'people.loans',
  payGrades: 'people.pay-grades',
  travel: 'people.travel',
  payslips: 'people.payslips',
  workforce: 'people.workforce-analytics',
  budgets: 'people.headcount-budget',
} as const;

export type HrDeps = {
  readonly sql: UnitOfWork;
  readonly access: PeopleAccess;
  readonly notifier: PeopleNotifier;
};

/** Scope plus whether the caller manages anyone (managers see their direct reports). */
export type HrScope = PeopleScope & { readonly reportIds: readonly string[] };

export async function hrScope(deps: HrDeps, tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<HrScope> {
  const scope = await deps.access.scope(tx, actor, workspaceId, slug);
  const reportIds =
    scope.selfEmployeeId === null
      ? []
      : (
          await tx.query<{ id: string }>(
            `SELECT id FROM peo_employees WHERE workspace_id = $1 AND manager_id = $2 AND deleted_at IS NULL`,
            [workspaceId, scope.selfEmployeeId],
          )
        ).map((row) => row.id);
  return { ...scope, reportIds };
}

export function requireHr(scope: PeopleScope, message = 'This action is limited to HR'): void {
  if (!scope.isHr) throw new AuthorizationError('PEOPLE_HR_ONLY', message);
}

export function requireSelf(scope: PeopleScope): string {
  if (scope.selfEmployeeId === null) {
    throw new AuthorizationError('NO_EMPLOYEE_PROFILE', 'You do not have an employee profile in this workspace yet. Ask HR to add you.');
  }
  return scope.selfEmployeeId;
}

/** HR sees everyone; a manager sees themselves and direct reports; anyone else only themselves. */
export function canSee(scope: HrScope, employeeId: string): boolean {
  return scope.isHr || scope.selfEmployeeId === employeeId || scope.reportIds.includes(employeeId);
}

export function requireSee(scope: HrScope, employeeId: string): void {
  if (!canSee(scope, employeeId)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot view this employee');
}

/** Employee ids visible to the caller, or null for "everyone". */
export function visibleIds(scope: HrScope): string[] | null {
  if (scope.isHr) return null;
  return scope.selfEmployeeId === null ? [] : [scope.selfEmployeeId, ...scope.reportIds];
}

export function parse<S extends z.ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}

export type EmployeeRef = {
  id: string;
  name: string;
  userId: string | null;
  managerId: string | null;
  status: string;
  organizationId: string;
};

export async function employeeRef(tx: SqlExecutor, workspaceId: string, employeeId: string): Promise<EmployeeRef> {
  const rows = await tx.query<EmployeeRef>(
    `SELECT id, trim(first_name || ' ' || last_name) AS name, user_id AS "userId", manager_id AS "managerId",
            status, organization_id AS "organizationId"
       FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    [employeeId, workspaceId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError('Employee', employeeId);
  return row;
}

export async function one<T extends Record<string, unknown>>(tx: SqlExecutor, sql: string, params: unknown[], resource: string, id: string): Promise<T> {
  const rows = await tx.query<T>(sql, params);
  const row = rows[0];
  if (row === undefined) throw new NotFoundError(resource, id);
  return row;
}

export const pageUrl = (scope: PeopleScope, path: string) => `/org/${scope.organizationId}/w/${scope.workspaceId}/people/${path}`;

export const EMPLOYEE_NAME = (alias: string) => `trim(${alias}.first_name || ' ' || ${alias}.last_name)`;

export const money = (value: number) => Math.round(value * 100) / 100;

export const newId = () => randomUUID();

/** Appends one row to the per-employee audit trail, inside the caller's transaction. */
export async function recordAudit(
  tx: SqlExecutor,
  entry: {
    workspaceId: string;
    employeeId: string | null;
    actorUserId: string | null;
    action: string;
    entity: string;
    entityId?: string | null;
    summary?: string | null;
    changes?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO peo_audit_events (id, workspace_id, employee_id, actor_user_id, action, entity, entity_id, summary, changes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      randomUUID(),
      entry.workspaceId,
      entry.employeeId,
      entry.actorUserId,
      entry.action,
      entry.entity,
      entry.entityId ?? null,
      entry.summary ?? null,
      JSON.stringify(entry.changes ?? {}),
    ],
  );
}
