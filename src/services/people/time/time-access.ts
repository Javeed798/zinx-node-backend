import { AuthorizationError } from '../../../errors/authorization-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import { TimeEmployeeRepository, type TimeEmployee } from '../../../repositories/people/time/time-employee.repository.js';
import type { PeopleAccess, PeopleScope } from '../people-access.js';
import type { PeopleNotifier } from '../people-notifier.js';

export const ATTENDANCE_SLUG = 'people.attendance';
export const SHIFTS_SLUG = 'people.shifts';
export const TIMESHEETS_SLUG = 'people.timesheets';
export const OVERTIME_SLUG = 'people.overtime';

/**
 * Shared authorization rules for the time modules:
 *  - HR sees and acts for everyone.
 *  - A manager sees themselves and their direct reports, and may review their requests.
 *  - Anyone else sees only themselves.
 */
export class TimeAccess {
  readonly employees = new TimeEmployeeRepository();

  constructor(readonly access: PeopleAccess) {}

  /** Employee ids whose time data the caller may see. `null` means everyone. */
  async visibleIds(tx: SqlExecutor, scope: PeopleScope): Promise<string[] | null> {
    if (scope.isHr) return null;
    const self = scope.selfEmployeeId;
    if (self === null) return [];
    const reports = await this.employees.reportIds(tx, scope.workspaceId, self);
    return [self, ...reports];
  }

  /** Only the caller's direct reports (not themselves, not everyone). */
  async reportIds(tx: SqlExecutor, scope: PeopleScope): Promise<string[]> {
    if (scope.selfEmployeeId === null) return [];
    return this.employees.reportIds(tx, scope.workspaceId, scope.selfEmployeeId);
  }

  /** Throws unless HR or someone who manages at least one person. */
  async requireManagerOrHr(tx: SqlExecutor, scope: PeopleScope): Promise<void> {
    if (scope.isHr) return;
    if ((await this.reportIds(tx, scope)).length > 0) return;
    throw new AuthorizationError('PEOPLE_MANAGER_ONLY', 'This view is limited to HR and managers');
  }

  assertVisible(ids: readonly string[] | null, employeeId: string): void {
    if (ids === null || ids.includes(employeeId)) return;
    throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot view this employee');
  }

  /** Restrict a requested employee filter to what the caller may see. */
  narrow(ids: readonly string[] | null, requested?: string): { ids: readonly string[] | null; employeeId?: string } {
    if (requested === undefined) return { ids };
    this.assertVisible(ids, requested);
    return { ids, employeeId: requested };
  }

  /** May the caller approve/reject something belonging to `employee`? */
  requireReviewer(scope: PeopleScope, employee: TimeEmployee): void {
    if (employee.id === scope.selfEmployeeId && !scope.privileged) {
      throw new AuthorizationError('PEOPLE_SELF_APPROVAL', 'You cannot approve your own request');
    }
    if (scope.isHr) return;
    if (scope.selfEmployeeId !== null && employee.managerId === scope.selfEmployeeId) return;
    throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR or the manager of this employee can review this');
  }

  canReview(scope: PeopleScope, employee: TimeEmployee): boolean {
    try {
      this.requireReviewer(scope, employee);
      return true;
    } catch {
      return false;
    }
  }

  /** The employee an action targets: the caller, or (HR only) someone else. */
  async actingFor(tx: SqlExecutor, scope: PeopleScope, employeeId?: string): Promise<TimeEmployee> {
    const targetId = employeeId ?? this.access.requireSelf(scope);
    if (targetId !== scope.selfEmployeeId) {
      this.access.requireHr(scope, 'Only HR can act on behalf of another employee');
    }
    const employee = await this.employees.find(tx, scope.workspaceId, targetId);
    if (employee === null) throw new NotFoundError('Employee', targetId);
    return employee;
  }

  async employeeOrThrow(tx: SqlExecutor, scope: PeopleScope, id: string): Promise<TimeEmployee> {
    const employee = await this.employees.find(tx, scope.workspaceId, id);
    if (employee === null) throw new NotFoundError('Employee', id);
    return employee;
  }

  url(scope: PeopleScope, page: 'attendance' | 'shifts' | 'timesheets' | 'overtime'): string {
    return `/org/${scope.organizationId}/w/${scope.workspaceId}/people/${page}`;
  }

  /** Manager's user (if any) plus every user who can administer `slug`, minus duplicates. */
  async reviewerUsers(
    tx: SqlExecutor,
    notifier: PeopleNotifier,
    workspaceId: string,
    employee: TimeEmployee,
    slug: string,
  ): Promise<string[]> {
    const hr = await notifier.hrRecipients(tx, workspaceId, slug);
    const users = new Set(hr);
    if (employee.managerUserId) users.add(employee.managerUserId);
    if (employee.userId) users.delete(employee.userId);
    return [...users];
  }
}
