import { randomUUID } from 'node:crypto';

import type {
  CreateLeavePolicyBody,
  CreateLeaveTypeBody,
  ListLeavePoliciesQuery,
  ListLeaveTypesQuery,
  UpdateLeavePolicyBody,
  UpdateLeaveSettingsBody,
  UpdateLeaveTypeBody,
} from '../../dtos/people/leave-config.schema.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { EmployeeRepository } from '../../repositories/people/employee.repository.js';
import {
  LeaveConfigRepository,
  type LeaveTypeWrite,
  type PolicyRow,
  type PolicyWrite,
} from '../../repositories/people/leave-config.repository.js';
import { LeaveRequestRepository } from '../../repositories/people/leave-request.repository.js';
import type { Actor } from '../../types/actor.js';
import { LeaveAccess, type LeaveScope } from './leave-common.js';

const DEFAULT_TYPES: (LeaveTypeWrite & { code: string; name: string })[] = [
  { code: 'AL', name: 'Annual Leave', color: '#3b82f6', annualQuota: 20, carryforwardAllowed: true, carryforwardLimit: 5, encashmentAllowed: true, minNoticeDays: 2, sortOrder: 10 },
  { code: 'SL', name: 'Sick Leave', color: '#ef4444', annualQuota: 10, requiresAttachment: false, sortOrder: 20 },
  { code: 'CL', name: 'Casual Leave', color: '#f59e0b', annualQuota: 6, maxConsecutiveDays: 3, sortOrder: 30 },
  { code: 'PL', name: 'Personal Leave', color: '#8b5cf6', annualQuota: 3, requiresReason: true, sortOrder: 40 },
  { code: 'CO', name: 'Compensatory Off', color: '#10b981', isCompOff: true, compOffExpiryDays: 90, sortOrder: 50 },
  { code: 'UL', name: 'Unpaid Leave', color: '#6b7280', isPaid: false, sortOrder: 60 },
];

export class LeaveConfigService {
  private readonly config = new LeaveConfigRepository();
  private readonly requests = new LeaveRequestRepository();
  private readonly employees = new EmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
  ) {}

  /** What the UI needs to decide which tabs to show. */
  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const settings = await this.config.settings(tx, workspaceId);
      const pendingApprovals =
        scope.isHr || scope.isManager
          ? await this.requests.pendingCount(tx, workspaceId, this.access.teamFilter(scope))
          : 0;
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        employeeId: scope.selfEmployeeId,
        year: new Date().getUTCFullYear(),
        pendingApprovals,
        typeCount: await this.config.typeCount(tx, workspaceId),
        settings,
      };
    });
  }

  // -- settings ------------------------------------------------------------

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId);
      return this.config.settings(tx, workspaceId);
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, input: UpdateLeaveSettingsBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      await this.config.saveSettings(tx, workspaceId, actor.userId, input);
      return this.config.settings(tx, workspaceId);
    });
  }

  // -- types ---------------------------------------------------------------

  async listTypes(actor: Actor, workspaceId: string, query: ListLeaveTypesQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      return { items: await this.config.listTypes(tx, workspaceId, scope.isHr && query.includeInactive) };
    });
  }

  async getType(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId);
      const row = await this.config.findType(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Leave type', id);
      return row;
    });
  }

  async createType(actor: Actor, workspaceId: string, input: CreateLeaveTypeBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      await this.assertTypeUnique(tx, workspaceId, input);
      await this.config.insertType(tx, { id, workspaceId, createdBy: actor.userId, values: input });
    });
    return this.getType(actor, workspaceId, id);
  }

  async updateType(actor: Actor, workspaceId: string, id: string, input: UpdateLeaveTypeBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      if ((await this.config.findType(tx, workspaceId, id)) === null) throw new NotFoundError('Leave type', id);
      await this.assertTypeUnique(tx, workspaceId, input, id);
      if (input.isActive === false && (await this.config.typeHasPending(tx, id))) {
        throw new ConflictError('LEAVE_TYPE_HAS_PENDING', 'Resolve the pending requests for this type before deactivating it');
      }
      await this.config.updateType(tx, workspaceId, id, input);
    });
    return this.getType(actor, workspaceId, id);
  }

  async removeType(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      if ((await this.config.findType(tx, workspaceId, id)) === null) throw new NotFoundError('Leave type', id);
      if (await this.config.typeHasPending(tx, id)) {
        throw new ConflictError('LEAVE_TYPE_HAS_PENDING', 'Resolve the pending requests for this type before removing it');
      }
      await this.config.softDeleteType(tx, workspaceId, id);
    });
  }

  /** Adds the standard types that are missing; safe to call repeatedly. */
  async seedDefaultTypes(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      let created = 0;
      for (const preset of DEFAULT_TYPES) {
        if (await this.config.typeCodeTaken(tx, workspaceId, preset.code)) continue;
        if (await this.config.typeNameTaken(tx, workspaceId, preset.name)) continue;
        if (preset.isCompOff === true && (await this.config.compOffType(tx, workspaceId)) !== null) continue;
        await this.config.insertType(tx, { id: randomUUID(), workspaceId, createdBy: actor.userId, values: preset });
        created += 1;
      }
      return { created, items: await this.config.listTypes(tx, workspaceId, true) };
    });
  }

  private async assertTypeUnique(
    tx: SqlExecutor,
    workspaceId: string,
    input: { code?: string; name?: string; isCompOff?: boolean },
    selfId?: string,
  ): Promise<void> {
    if (input.code !== undefined && (await this.config.typeCodeTaken(tx, workspaceId, input.code, selfId))) {
      throw new ConflictError('LEAVE_TYPE_CODE_TAKEN', 'That leave type code is already used');
    }
    if (input.name !== undefined && (await this.config.typeNameTaken(tx, workspaceId, input.name, selfId))) {
      throw new ConflictError('LEAVE_TYPE_NAME_TAKEN', 'A leave type with that name already exists');
    }
    if (input.isCompOff === true) {
      const existing = await this.config.compOffType(tx, workspaceId);
      if (existing !== null && existing.id !== selfId) {
        throw new ConflictError('COMP_OFF_TYPE_EXISTS', `"${existing.name}" is already the compensatory-off type`);
      }
    }
  }

  // -- policies ------------------------------------------------------------

  async listPolicies(actor: Actor, workspaceId: string, query: ListLeavePoliciesQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const rows = await this.config.listPolicies(tx, workspaceId, {
        departmentId: query.departmentId,
        includeInactive: scope.isHr && query.includeInactive,
      });
      return { items: await this.withEntitlements(tx, rows) };
    });
  }

  async getPolicy(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId);
      return this.loadPolicy(tx, workspaceId, id);
    });
  }

  async createPolicy(actor: Actor, workspaceId: string, input: CreateLeavePolicyBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      await this.assertPolicyRefs(tx, scope, input);
      const { entitlements, ...values } = input;
      await this.config.insertPolicy(tx, {
        id,
        workspaceId,
        createdBy: actor.userId,
        values: values as PolicyWrite & { name: string },
      });
      await this.config.replaceEntitlements(tx, id, entitlements ?? []);
    });
    return this.getPolicy(actor, workspaceId, id);
  }

  async updatePolicy(actor: Actor, workspaceId: string, id: string, input: UpdateLeavePolicyBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      if ((await this.config.findPolicy(tx, workspaceId, id)) === null) throw new NotFoundError('Leave policy', id);
      await this.assertPolicyRefs(tx, scope, input);
      const { entitlements, ...values } = input;
      await this.config.updatePolicy(tx, workspaceId, id, values as PolicyWrite);
      if (entitlements !== undefined) await this.config.replaceEntitlements(tx, id, entitlements);
    });
    return this.getPolicy(actor, workspaceId, id);
  }

  async removePolicy(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      this.access.requireHr(scope);
      if ((await this.config.findPolicy(tx, workspaceId, id)) === null) throw new NotFoundError('Leave policy', id);
      await this.config.softDeletePolicy(tx, workspaceId, id);
    });
  }

  private async loadPolicy(tx: SqlExecutor, workspaceId: string, id: string) {
    const row = await this.config.findPolicy(tx, workspaceId, id);
    if (row === null) throw new NotFoundError('Leave policy', id);
    const [full] = await this.withEntitlements(tx, [row]);
    return full;
  }

  private async withEntitlements(tx: SqlExecutor, rows: PolicyRow[]) {
    const entitlements = await this.config.entitlements(tx, rows.map((row) => row.id));
    return rows.map((row) => ({ ...row, entitlements: entitlements.filter((e) => e.policyId === row.id) }));
  }

  private async assertPolicyRefs(
    tx: SqlExecutor,
    scope: LeaveScope,
    input: { departmentId?: string | null; entitlements?: { leaveTypeId: string }[] },
  ): Promise<void> {
    if (input.departmentId && !(await this.employees.optionValid(tx, scope.organizationId, 'department', input.departmentId))) {
      throw new ValidationError({ departmentId: 'Unknown department' });
    }
    const seen = new Set<string>();
    for (const entry of input.entitlements ?? []) {
      if (seen.has(entry.leaveTypeId)) throw new ValidationError({ entitlements: 'A leave type can only appear once' });
      seen.add(entry.leaveTypeId);
      if ((await this.config.findType(tx, scope.workspaceId, entry.leaveTypeId)) === null) {
        throw new ValidationError({ entitlements: 'Unknown leave type in entitlements' });
      }
    }
  }
}
