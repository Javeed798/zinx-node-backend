import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import {
  LeaveBalanceRepository,
  type BalanceDelta,
  type BalanceRow,
  type LedgerEntryType,
} from '../../repositories/people/leave-balance.repository.js';
import {
  LeaveConfigRepository,
  type LeaveEmployee,
  type LeaveSettingsRow,
  type LeaveTypeRow,
} from '../../repositories/people/leave-config.repository.js';
import { openingAllocation, resolveRule, round2, type LeaveRule, type PolicyWithEntitlements } from './leave-common.js';

/** Everything the rules engine needs, loaded once per transaction. */
export type LeaveContext = {
  types: LeaveTypeRow[];
  policies: PolicyWithEntitlements[];
  settings: LeaveSettingsRow;
};

export type Movement = {
  workspaceId: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  entryType: LedgerEntryType;
  delta: BalanceDelta;
  referenceType?: string | null;
  referenceId?: string | null;
  note?: string | null;
  actorUserId?: string | null;
};

/**
 * The only place balances change. Every movement updates `peo_leave_balances`
 * and appends a `peo_leave_ledger` row inside the caller's transaction, so the
 * ledger always explains the balance.
 */
export class LeaveLedger {
  readonly balances = new LeaveBalanceRepository();
  readonly config = new LeaveConfigRepository();

  async context(tx: SqlExecutor, workspaceId: string): Promise<LeaveContext> {
    const [types, policyRows, settings] = await Promise.all([
      this.config.listTypes(tx, workspaceId, true),
      this.config.listPolicies(tx, workspaceId, { includeInactive: false }),
      this.config.settings(tx, workspaceId),
    ]);
    const entitlements = await this.config.entitlements(tx, policyRows.map((policy) => policy.id));
    const policies = policyRows.map((policy) => ({
      ...policy,
      entitlements: entitlements.filter((entry) => entry.policyId === policy.id),
    }));
    return { types, policies, settings };
  }

  rule(context: LeaveContext, type: LeaveTypeRow, employee: LeaveEmployee): LeaveRule {
    return resolveRule(type, employee, context.policies);
  }

  /** What a fresh balance row would start with (for previews that must not write). */
  initial(context: LeaveContext, type: LeaveTypeRow, employee: LeaveEmployee, year: number): number {
    return openingAllocation(this.rule(context, type, employee), type, employee, year);
  }

  /** Returns the balance row, creating it (with its opening allocation) on first use. */
  async ensure(
    tx: SqlExecutor,
    context: LeaveContext,
    employee: LeaveEmployee,
    type: LeaveTypeRow,
    year: number,
  ): Promise<BalanceRow> {
    const allocation = this.initial(context, type, employee, year);
    const created = await this.balances.ensure(tx, {
      workspaceId: employee.workspaceId,
      employeeId: employee.id,
      leaveTypeId: type.id,
      year,
      allocated: allocation,
    });
    const row = await this.balances.find(tx, employee.id, type.id, year, true);
    if (row === null) throw new Error('Balance row vanished after ensure');
    if (created && allocation !== 0) {
      await this.balances.appendLedger(tx, {
        workspaceId: employee.workspaceId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        year,
        entryType: 'allocation',
        delta: allocation,
        balanceAfter: row.available,
        note: `Opening ${year} entitlement`,
      });
    }
    return row;
  }

  /** Make sure every active paid type has a row for this employee and year. */
  async ensureAll(tx: SqlExecutor, context: LeaveContext, employee: LeaveEmployee, year: number): Promise<void> {
    for (const type of context.types) {
      if (type.isActive && type.isPaid) await this.ensure(tx, context, employee, type, year);
    }
  }

  /** Applies the movement and writes its ledger row; returns the new available balance. */
  async move(tx: SqlExecutor, movement: Movement): Promise<number> {
    const d = movement.delta;
    const effect =
      (d.allocated ?? 0) -
      (d.used ?? 0) -
      (d.pending ?? 0) -
      (d.encashed ?? 0) -
      (d.expired ?? 0) -
      (d.carriedOut ?? 0);
    const available = await this.balances.apply(tx, movement.employeeId, movement.leaveTypeId, movement.year, d);
    await this.balances.appendLedger(tx, {
      workspaceId: movement.workspaceId,
      employeeId: movement.employeeId,
      leaveTypeId: movement.leaveTypeId,
      year: movement.year,
      entryType: movement.entryType,
      delta: round2(effect),
      balanceAfter: round2(available),
      referenceType: movement.referenceType,
      referenceId: movement.referenceId,
      note: movement.note,
      actorUserId: movement.actorUserId,
    });
    return available;
  }

  /** Keeps the denormalised `peo_employees.leave_balance` in step (current year only). */
  async sync(tx: SqlExecutor, employeeId: string, year: number): Promise<void> {
    if (year !== new Date().getUTCFullYear()) return;
    await this.config.syncEmployeeBalance(tx, employeeId, year);
  }

  newId(): string {
    return randomUUID();
  }
}
