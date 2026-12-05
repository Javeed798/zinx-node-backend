import { AuthorizationError } from '../../../errors/authorization-error.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import { AccessLevel } from '../../../rbac/access-level.js';
import { LeaveConfigRepository } from '../../../repositories/people/leave-config.repository.js';
import { TimeEmployeeRepository } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleAccess, PeopleScope } from '../people-access.js';
import { TimeAccess } from '../time/time-access.js';

export type ListScopeMode = 'mine' | 'team' | 'all' | 'approvals';

export type EmployeeVisibility = {
  readonly employeeIds: readonly string[] | null;
};

/** Scope enriched with manager flag for lifecycle / recruitment tabs. */
export type ExtendedScope = PeopleScope & { readonly isManager: boolean };

export class ExtendedAccess {
  private readonly config = new LeaveConfigRepository();
  readonly employees = new TimeEmployeeRepository();
  readonly time: TimeAccess;

  constructor(private readonly access: PeopleAccess) {
    this.time = new TimeAccess(access);
  }

  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<ExtendedScope> {
    const base = await this.access.scope(tx, actor, workspaceId, slug);
    const isManager =
      base.selfEmployeeId !== null &&
      (await this.config.directReportCount(tx, workspaceId, base.selfEmployeeId)) > 0;
    return { ...base, isManager };
  }

  requireHr(scope: PeopleScope, message?: string): void {
    this.access.requireHr(scope, message);
  }

  requireSelf(scope: PeopleScope): string {
    return this.access.requireSelf(scope);
  }

  requireHrOrSelf(scope: PeopleScope, employeeId: string): void {
    this.access.requireHrOrSelf(scope, employeeId);
  }

  requireUpdate(scope: ExtendedScope): void {
    this.access.requireLevel(scope, AccessLevel.UPDATE, 'HR access required');
  }

  requireManagerOrHr(scope: ExtendedScope, message = 'Limited to HR and managers'): void {
    if (!scope.isHr && !scope.isManager) {
      throw new AuthorizationError('PEOPLE_FORBIDDEN', message);
    }
  }

  canViewEmployee(scope: ExtendedScope, employee: { id: string; managerId: string | null }): boolean {
    return (
      scope.isHr ||
      scope.selfEmployeeId === employee.id ||
      (scope.selfEmployeeId !== null && employee.managerId === scope.selfEmployeeId)
    );
  }

  requireView(scope: ExtendedScope, employee: { id: string; managerId: string | null }): void {
    if (!this.canViewEmployee(scope, employee)) {
      throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only view your own or your team\'s records');
    }
  }

  /** HR / manager list scopes including approval queues. */
  async visibility(tx: SqlExecutor, scope: ExtendedScope, mode: ListScopeMode): Promise<EmployeeVisibility> {
    if (mode === 'all') {
      this.requireHr(scope);
      return { employeeIds: null };
    }
    if (mode === 'mine') {
      if (scope.selfEmployeeId === null) return { employeeIds: [] };
      return { employeeIds: [scope.selfEmployeeId] };
    }
    if (mode === 'team' || mode === 'approvals') {
      this.requireManagerOrHr(scope);
      if (scope.isHr) return { employeeIds: null };
      if (scope.selfEmployeeId === null) return { employeeIds: [] };
      const reports = await this.employees.reportIds(tx, scope.workspaceId, scope.selfEmployeeId);
      return { employeeIds: [scope.selfEmployeeId, ...reports] };
    }
    if (scope.selfEmployeeId === null) return { employeeIds: [] };
    return { employeeIds: [scope.selfEmployeeId] };
  }

  /** Employee list filter for mine / team / all tabs on lifecycle records. */
  async employeeListFilter(
    tx: SqlExecutor,
    scope: ExtendedScope,
    listScope: ListScopeMode,
  ): Promise<{ employeeIds: readonly string[] | null; empty: boolean }> {
    if (listScope === 'all') {
      this.requireHr(scope);
      return { employeeIds: null, empty: false };
    }
    if (listScope === 'approvals') {
      if (!scope.isHr && !scope.isManager) return { employeeIds: [], empty: true };
      if (scope.isHr) return { employeeIds: null, empty: false };
      const self = scope.selfEmployeeId;
      if (self === null) return { employeeIds: [], empty: true };
      const reports = await this.employees.reportIds(tx, scope.workspaceId, self);
      return { employeeIds: [self, ...reports], empty: false };
    }
    if (listScope === 'mine') {
      if (scope.selfEmployeeId === null) return { employeeIds: [], empty: true };
      return { employeeIds: [scope.selfEmployeeId], empty: false };
    }
    if (!scope.isHr && !scope.isManager) return { employeeIds: [], empty: true };
    if (scope.isHr && scope.selfEmployeeId === null) return { employeeIds: null, empty: false };
    const self = scope.selfEmployeeId;
    if (self === null) return { employeeIds: [], empty: true };
    const reports = await this.employees.reportIds(tx, scope.workspaceId, self);
    return { employeeIds: [self, ...reports], empty: false };
  }

  /** Owner user ids for recruitment mine / team / all. */
  async ownerUserFilter(
    tx: SqlExecutor,
    scope: ExtendedScope,
    listScope: ListScopeMode,
  ): Promise<{ ownerIds: readonly string[] | null; empty: boolean }> {
    if (listScope === 'approvals') {
      listScope = 'team';
    }
    if (listScope === 'all') {
      this.requireHr(scope);
      return { ownerIds: null, empty: false };
    }
    if (listScope === 'mine') {
      return { ownerIds: [scope.userId], empty: false };
    }
    if (!scope.isHr && !scope.isManager) return { ownerIds: [scope.userId], empty: false };
    const self = scope.selfEmployeeId;
    if (self === null) return scope.isHr ? { ownerIds: null, empty: false } : { ownerIds: [scope.userId], empty: false };
    const reports = await this.employees.reportIds(tx, scope.workspaceId, self);
    if (reports.length === 0) return { ownerIds: [scope.userId], empty: false };
    const rows = await tx.query<{ userId: string | null }>(
      `SELECT user_id AS "userId" FROM peo_employees WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [scope.workspaceId, reports],
    );
    const ids = new Set<string>([scope.userId]);
    for (const row of rows) if (row.userId) ids.add(row.userId);
    return { ownerIds: [...ids], empty: false };
  }

  pageUrl(scope: Pick<PeopleScope, 'organizationId' | 'workspaceId'>, segment: string): string {
    return `/org/${scope.organizationId}/w/${scope.workspaceId}/people/${segment}`;
  }

  url(scope: Pick<PeopleScope, 'organizationId' | 'workspaceId'>, segment: string): string {
    return this.pageUrl(scope, segment);
  }

  assertCanReview(scope: ExtendedScope, employee: { id: string; managerId: string | null }): void {
    try {
      this.time.requireReviewer(scope, {
        id: employee.id,
        managerId: employee.managerId,
        userId: null,
        firstName: '',
        lastName: '',
        name: '',
        email: '',
        status: '',
        joinDate: '',
        departmentId: null,
        departmentName: null,
        managerUserId: null,
        shiftId: null,
        overtimeThresholdMinutes: 0,
      });
    } catch {
      throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR or the manager can review this');
    }
  }
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(text) && Number.isNaN(Number(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return [headers.map(csvCell).join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\r\n');
}
