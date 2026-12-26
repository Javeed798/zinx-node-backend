import { randomUUID } from 'node:crypto';

import { DEFAULT_EMPLOYEE_TEMP_PASSWORD } from '../../constants/employee-provisioning.js';
import type {
  CreateEmployeeBody,
  ImportMembersBody,
  ListEmployeesQuery,
  UpdateEmployeeBody,
  UpdateMyProfileBody,
} from '../../dtos/people/employee.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import {
  EmployeeRepository,
  type EmployeeRow,
  type EmployeeWrite,
} from '../../repositories/people/employee.repository.js';
import type { Actor } from '../../types/actor.js';
import type { InvitationService } from '../invitation.service.js';
import { toCsv } from './extended/extended-access.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';
import { peopleEvents } from './people-events.js';
import type { EmployeeExitService } from './employee-exit.js';
import type { OnboardingStart, WorkflowService } from './workflow.service.js';

export const EMPLOYEES_SLUG = 'people.employees';
export const MY_PROFILE_SLUG = 'people.my-profile';

export class EmployeeService {
  private readonly employees = new EmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
    private readonly invitations: InvitationService,
    private readonly workflows: WorkflowService,
    private readonly exit: EmployeeExitService | null = null,
  ) {}

  async list(actor: Actor, workspaceId: string, query: ListEmployeesQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      const found = await this.employees.list(tx, workspaceId, query, page, scope.isHr);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string): Promise<EmployeeRow> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      const row = await this.employees.find(tx, workspaceId, id, scope.isHr || scope.selfEmployeeId === id);
      if (row === null) throw new NotFoundError('Employee', id);
      return row;
    });
  }

  /** The caller's own profile, or null when HR has not added them yet. */
  async me(actor: Actor, workspaceId: string): Promise<EmployeeRow | null> {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, MY_PROFILE_SLUG);
      return this.employees.findByUser(tx, workspaceId, actor.userId, true);
    });
  }

  /**
   * Creates a linked employee row for the signed-in user when they are a workspace
   * member (or a privileged visitor) but HR has not imported them yet.
   */
  async ensureMe(actor: Actor, workspaceId: string): Promise<EmployeeRow> {
    const existing = await this.me(actor, workspaceId);
    if (existing !== null) return existing;

    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, MY_PROFILE_SLUG);
      if (scope.selfEmployeeId !== null) return;

      let source =
        (await this.employees.memberWithoutEmployeeProfile(tx, workspaceId, actor.userId)) ??
        (scope.privileged || actor.isSuper
          ? await this.employees.userWithoutEmployeeProfile(tx, workspaceId, actor.userId)
          : null);

      if (source === null) {
        throw new AuthorizationError(
          'NO_EMPLOYEE_PROFILE',
          'You do not have an employee profile in this workspace yet. Ask HR to add you.',
        );
      }

      const today = new Date().toISOString().slice(0, 10);
      await this.employees.insert(tx, {
        id,
        organizationId: scope.organizationId,
        workspaceId,
        createdBy: actor.userId,
        values: {
          userId: source.userId,
          firstName: source.firstName,
          lastName: source.lastName,
          email: source.email.toLowerCase(),
          jobTitle: 'Team member',
          joinDate: today,
        },
      });
    });

    const row = await this.me(actor, workspaceId);
    if (row === null) {
      throw new DomainError('EMPLOYEE_ENSURE_FAILED', 'Could not create your employee profile');
    }
    return row;
  }

  async create(actor: Actor, workspaceId: string, input: CreateEmployeeBody): Promise<EmployeeRow & { onboarding: OnboardingStart }> {
    const enableLogin = input.enableLogin !== false;
    const status = input.status ?? (enableLogin ? 'pending' : 'active');
    const tempPassword = input.password?.trim() || DEFAULT_EMPLOYEE_TEMP_PASSWORD;

    const { scope, roleId } = await this.sql.read(async (tx) => {
      const found = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      this.access.requireLevel(found, AccessLevel.WRITE, 'You cannot add employees');
      await this.assertRefs(tx, found, input);
      let resolvedRole: string | null = input.roleId ?? null;
      if (enableLogin) {
        if (resolvedRole === null) {
          resolvedRole = await this.employees.memberRoleId(tx);
          if (resolvedRole === null) {
            throw new DomainError('ROLE_MISSING', 'The default member role is not configured');
          }
        }
      }
      return { scope: found, roleId: resolvedRole };
    });

    let userId: string | null = null;
    if (enableLogin && roleId !== null) {
      const provisioned = await this.invitations.provisionEmployee(actor, {
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        roleId,
        workspaceIds: [workspaceId],
        password: tempPassword,
      });
      userId = provisioned.userId;
    }

    // Provisioning already linked a pending employee row; fill in the HR details on that row.
    const linked =
      userId === null
        ? null
        : await this.sql.read((tx) => this.employees.findByUser(tx, workspaceId, userId, false));
    const id = linked?.id ?? randomUUID();
    const values = {
      userId,
      employeeCode: input.employeeCode,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      phone: input.phone,
      jobTitle: input.jobTitle,
      departmentId: input.departmentId,
      designationId: input.designationId,
      managerId: input.managerId,
      employmentType: input.employmentType,
      status,
      joinDate: input.joinDate,
      leaveDate: input.leaveDate,
      salary: input.salary,
      currency: input.currency,
      address: input.address,
      city: input.city,
      state: input.state,
      country: input.country,
      avatarUrl: input.avatarUrl,
      bio: input.bio,
      skills: input.skills,
      emergencyContactName: input.emergencyContactName,
      emergencyContactPhone: input.emergencyContactPhone,
      leaveBalance: input.leaveBalance,
      overtimeThresholdMinutes: input.overtimeThresholdMinutes,
    };
    await this.sql.run(async (tx) => {
      if (linked !== null) {
        await this.employees.update(tx, workspaceId, id, values);
      } else {
        await this.employees.insert(tx, {
          id,
          organizationId: scope.organizationId,
          workspaceId,
          createdBy: actor.userId,
          values,
        });
      }
      await peopleEvents.emit(tx, { type: 'employee.created', workspaceId, employeeId: id, actorUserId: actor.userId });
    });

    // Every new joiner gets onboarding (paperwork applies with or without a login).
    const onboarding: OnboardingStart =
      status === 'terminated' || status === 'inactive'
        ? { workflowId: null, reason: `Not started: the employee was created as ${status}` }
        : await this.workflows.autoStartOnboarding(actor, workspaceId, id);

    return { ...(await this.get(actor, workspaceId, id)), onboarding };
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateEmployeeBody): Promise<EmployeeRow> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      this.access.requireLevel(scope, AccessLevel.UPDATE, 'You cannot edit employees');
      const current = await this.employees.find(tx, workspaceId, id, false);
      if (current === null) throw new NotFoundError('Employee', id);
      await this.assertRefs(tx, scope, input, id);
      const leaving = input.status === 'terminated' && current.status !== 'terminated';
      if (leaving && (await this.workflows.hasOpenProcess(tx, id, 'offboarding'))) {
        throw new ConflictError('OFFBOARDING_OPEN', 'This person has an offboarding in progress. Complete it to mark them as left.');
      }
      await this.employees.update(tx, workspaceId, id, input as EmployeeWrite);
      await this.emitUpdated(tx, workspaceId, id, actor.userId, current, input);
      if (leaving && this.exit) {
        await this.exit.apply(tx, {
          workspaceId,
          workflowId: null,
          employeeId: id,
          leaveDate: input.leaveDate ?? current.leaveDate ?? new Date().toISOString().slice(0, 10),
          status: 'terminated',
          actorUserId: actor.userId,
        });
      } else if (input.status === 'active' && current.status === 'pending' && current.userId) {
        // HR activating by hand stands in for finishing onboarding: the login opens too.
        await tx.query(
          `UPDATE core_users SET login_enabled = true, updated_at = now() WHERE id = $1 AND NOT login_enabled`,
          [current.userId],
        );
      }
    });
    return this.get(actor, workspaceId, id);
  }

  /** Self-service: only contact and about-me fields. */
  async updateMe(actor: Actor, workspaceId: string, input: UpdateMyProfileBody): Promise<EmployeeRow> {
    const employeeId = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, MY_PROFILE_SLUG);
      this.access.requireLevel(scope, AccessLevel.WRITE, 'You cannot update your profile');
      const own = this.access.requireSelf(scope);
      const current = await this.employees.find(tx, workspaceId, own, false);
      await this.employees.update(tx, workspaceId, own, input as EmployeeWrite);
      if (current !== null) await this.emitUpdated(tx, workspaceId, own, actor.userId, current, input);
      return own;
    });
    return this.get(actor, workspaceId, employeeId);
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      this.access.requireLevel(scope, AccessLevel.DELETE, 'You cannot remove employees');
      const current = await this.employees.find(tx, workspaceId, id, false);
      if (current === null) throw new NotFoundError('Employee', id);
      if (current.directReportCount > 0) {
        throw new ConflictError(
          'EMPLOYEE_HAS_REPORTS',
          'Reassign this person\'s direct reports before removing them',
        );
      }
      await this.employees.softDelete(tx, workspaceId, id);
    });
  }

  async options(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      return { items: await this.employees.options(tx, workspaceId) };
    });
  }

  async orgChart(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, 'people.org-chart');
      return { items: await this.employees.orgChart(tx, workspaceId) };
    });
  }

  async stats(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      return this.employees.stats(tx, workspaceId);
    });
  }

  async headcount(actor: Actor, workspaceId: string, kind: 'department' | 'designation') {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, kind === 'department' ? 'people.departments' : 'people.designations');
      return { items: await this.employees.headcount(tx, workspaceId, kind) };
    });
  }

  /** Workspace members that still lack an employee profile (HR can adopt them). */
  async importable(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      this.access.requireLevel(scope, AccessLevel.WRITE, 'You cannot add employees');
      return { items: await this.employees.importableMembers(tx, workspaceId) };
    });
  }

  async importMembers(actor: Actor, workspaceId: string, input: ImportMembersBody) {
    const result = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      this.access.requireLevel(scope, AccessLevel.WRITE, 'You cannot add employees');
      if (input.departmentId) {
        await this.assertOption(tx, scope, 'department', input.departmentId);
      }
      const candidates = await this.employees.importableMembers(tx, workspaceId);
      const wanted = new Set(input.userIds);
      const today = new Date().toISOString().slice(0, 10);
      let created = 0;
      const ids: string[] = [];
      for (const member of candidates) {
        if (!wanted.has(member.userId)) continue;
        const employeeId = randomUUID();
        ids.push(employeeId);
        await this.employees.insert(tx, {
          id: employeeId,
          organizationId: scope.organizationId,
          workspaceId,
          createdBy: actor.userId,
          values: {
            userId: member.userId,
            firstName: member.firstName,
            lastName: member.lastName,
            email: member.email.toLowerCase(),
            jobTitle: input.jobTitle,
            departmentId: input.departmentId ?? null,
            joinDate: input.joinDate ?? today,
          },
        });
        await peopleEvents.emit(tx, { type: 'employee.created', workspaceId, employeeId, actorUserId: actor.userId });
        created += 1;
      }
      return { created, skipped: input.userIds.length - created, ids };
    });
    let onboardingStarted = 0;
    for (const employeeId of result.ids) {
      if ((await this.workflows.autoStartOnboarding(actor, workspaceId, employeeId)).workflowId) onboardingStarted += 1;
    }
    return { created: result.created, skipped: result.skipped, onboardingStarted };
  }

  /** Publishes the fields that actually changed (audit trail and other listeners). */
  private async emitUpdated(
    tx: SqlExecutor,
    workspaceId: string,
    employeeId: string,
    actorUserId: string,
    before: EmployeeRow,
    input: object,
  ): Promise<void> {
    const previous = before as unknown as Record<string, unknown>;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [key, to] of Object.entries(input)) {
      if (to === undefined) continue;
      const from = previous[key] ?? null;
      if (JSON.stringify(from) !== JSON.stringify(to ?? null)) changes[key] = { from, to: to ?? null };
    }
    if (Object.keys(changes).length === 0) return;
    await peopleEvents.emit(tx, { type: 'employee.updated', workspaceId, employeeId, actorUserId, changes });
  }

  private async assertRefs(
    tx: SqlExecutor,
    scope: PeopleScope,
    input: Partial<Pick<CreateEmployeeBody, 'email' | 'employeeCode' | 'departmentId' | 'designationId' | 'managerId'>>,
    selfId?: string,
  ): Promise<void> {
    const workspaceId = scope.workspaceId;
    if (input.email !== undefined && (await this.employees.emailTaken(tx, workspaceId, input.email, selfId))) {
      throw new ConflictError('EMPLOYEE_EMAIL_TAKEN', 'An employee with that email already exists in this workspace');
    }
    if (
      typeof input.employeeCode === 'string' &&
      (await this.employees.codeTaken(tx, workspaceId, input.employeeCode, selfId))
    ) {
      throw new ConflictError('EMPLOYEE_CODE_TAKEN', 'That employee code is already used');
    }
    if (input.departmentId) await this.assertOption(tx, scope, 'department', input.departmentId);
    if (input.designationId) await this.assertOption(tx, scope, 'designation', input.designationId);
    if (input.managerId) {
      const manager = await this.employees.find(tx, workspaceId, input.managerId, false);
      if (manager === null) throw new ValidationError({ managerId: 'Manager not found in this workspace' });
      if (selfId !== undefined && (await this.employees.createsLoop(tx, workspaceId, selfId, input.managerId))) {
        throw new ConflictError('MANAGER_LOOP', 'That would make someone report to themselves');
      }
    }
  }

  async export(actor: Actor, workspaceId: string, query: ListEmployeesQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EMPLOYEES_SLUG);
      this.access.requireHr(scope);
      const rows: EmployeeRow[] = [];
      for (let pageNo = 1; pageNo <= 200; pageNo += 1) {
        const pageSize = 100 as const;
        const found = await this.employees.list(tx, workspaceId, query, { page: pageNo, pageSize, offset: (pageNo - 1) * pageSize }, true);
        rows.push(...found.items);
        if (found.items.length < pageSize || rows.length >= found.total) break;
      }
      const csv = toCsv(
        ['id', 'name', 'email', 'status', 'department', 'jobTitle', 'joinDate'],
        rows.map((r) => [
          r.id,
          `${r.firstName} ${r.lastName}`.trim(),
          r.email,
          r.status,
          r.departmentName ?? '',
          r.jobTitle ?? '',
          r.joinDate,
        ]),
      );
      return { url: null, rows, csv };
    });
  }

  private async assertOption(
    tx: SqlExecutor,
    scope: PeopleScope,
    kind: 'department' | 'designation',
    id: string,
  ): Promise<void> {
    if (!(await this.employees.optionValid(tx, scope.organizationId, kind, id))) {
      throw new ValidationError({ [`${kind}Id`]: `Unknown ${kind}` });
    }
  }
}
