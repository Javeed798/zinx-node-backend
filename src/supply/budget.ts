import { randomUUID } from 'node:crypto';

import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { money } from './common.js';

export type BudgetBucket = 'allocated' | 'reserved' | 'committed' | 'spent';
export type BudgetKind =
  | 'allocation' | 'adjustment' | 'reserve' | 'release' | 'commit' | 'uncommit' | 'actual' | 'reverse' | 'transfer_in' | 'transfer_out';

type BudgetRow = {
  id: string;
  code: string;
  name: string;
  status: string;
  allocated: number;
  reserved: number;
  committed: number;
  spent: number;
  controlMode: 'none' | 'warn' | 'block' | null;
  tolerancePct: number;
  periodStart: string;
  periodEnd: string;
  currency: string | null;
};

export type BudgetCheck = {
  budgetId: string;
  code: string;
  available: number;
  requested: number;
  overBudget: boolean;
  mode: 'none' | 'warn' | 'block';
};

/**
 * Budget control. Money moves between buckets only through here and every
 * move is mirrored in the append-only `scm_budget_transactions` log:
 *   requisition submit → reserve, rejection/cancel → release,
 *   PO approval → release + commit, invoice approval → uncommit + actual.
 */
export class BudgetLedger {
  async lock(tx: SqlExecutor, workspaceId: string, budgetId: string): Promise<BudgetRow> {
    const rows = await tx.query<BudgetRow>(
      `SELECT id, code, name, status, allocated::float AS allocated, reserved::float AS reserved,
              committed::float AS committed, spent::float AS spent, control_mode AS "controlMode",
              coalesce(tolerance_pct, 0)::float AS "tolerancePct", period_start::text AS "periodStart",
              period_end::text AS "periodEnd", currency
         FROM scm_budgets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [budgetId, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new ValidationError({ budgetId: 'Unknown budget' });
    return row;
  }

  available(budget: Pick<BudgetRow, 'allocated' | 'reserved' | 'committed' | 'spent'>): number {
    return money(budget.allocated - budget.reserved - budget.committed - budget.spent);
  }

  /** Checks spend against the budget; `block` mode throws, `warn` returns `overBudget`. */
  async check(
    tx: SqlExecutor,
    workspaceId: string,
    budgetId: string,
    amount: number,
    defaultMode: 'none' | 'warn' | 'block',
    releasing = 0,
  ): Promise<BudgetCheck> {
    const budget = await this.lock(tx, workspaceId, budgetId);
    if (budget.status !== 'active') throw new ConflictError('BUDGET_NOT_ACTIVE', `Budget ${budget.code} is ${budget.status}`);
    const mode = budget.controlMode ?? defaultMode;
    const available = money(this.available(budget) + releasing);
    const limit = available + (budget.allocated * budget.tolerancePct) / 100;
    const overBudget = amount > limit + 0.005;
    if (overBudget && mode === 'block') {
      throw new ConflictError(
        'BUDGET_EXCEEDED',
        `This exceeds budget ${budget.code}: ${available.toFixed(2)} available, ${amount.toFixed(2)} requested.`,
        { budgetId, available, requested: amount },
      );
    }
    return { budgetId, code: budget.code, available, requested: amount, overBudget: overBudget && mode !== 'none', mode };
  }

  async move(
    tx: SqlExecutor,
    input: {
      workspaceId: string;
      budgetId: string;
      bucket: BudgetBucket;
      amount: number;
      kind: BudgetKind;
      sourceType: string;
      sourceId: string | null;
      sourceRef: string | null;
      note?: string | null;
      actorId: string | null;
    },
  ): Promise<void> {
    const amount = money(input.amount);
    if (amount === 0) return;
    const budget = await this.lock(tx, input.workspaceId, input.budgetId);
    const current = budget[input.bucket];
    // Releases never drive a bucket negative (e.g. a cancelled PO whose commit was partly consumed).
    const applied = amount < 0 ? -Math.min(-amount, current) : amount;
    if (applied === 0) return;
    await tx.query(`UPDATE scm_budgets SET ${input.bucket} = ${input.bucket} + $2, updated_at = now() WHERE id = $1`, [
      input.budgetId,
      applied,
    ]);
    await tx.query(
      `INSERT INTO scm_budget_transactions (id, workspace_id, budget_id, bucket, amount, kind, source_type, source_id, source_ref, note, actor_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        randomUUID(), input.workspaceId, input.budgetId, input.bucket, applied, input.kind, input.sourceType,
        input.sourceId, input.sourceRef, input.note ?? null, input.actorId,
      ],
    );
  }

  /** Net amount a source still holds in a bucket (sum of its transactions). */
  async heldBy(tx: SqlExecutor, budgetId: string, bucket: BudgetBucket, sourceType: string, sourceId: string): Promise<number> {
    const rows = await tx.query<{ total: number }>(
      `SELECT coalesce(sum(amount), 0)::float AS total FROM scm_budget_transactions
        WHERE budget_id = $1 AND bucket = $2 AND source_type = $3 AND source_id = $4`,
      [budgetId, bucket, sourceType, sourceId],
    );
    return money(rows[0]?.total ?? 0);
  }

  async releaseAll(
    tx: SqlExecutor,
    workspaceId: string,
    budgetId: string,
    bucket: BudgetBucket,
    sourceType: string,
    sourceId: string,
    sourceRef: string | null,
    actorId: string | null,
    kind: BudgetKind,
  ): Promise<number> {
    const held = await this.heldBy(tx, budgetId, bucket, sourceType, sourceId);
    if (held > 0) {
      await this.move(tx, { workspaceId, budgetId, bucket, amount: -held, kind, sourceType, sourceId, sourceRef, actorId });
    }
    return held;
  }

  /** Picks the active budget matching the department / location / category dimensions for a date. */
  async resolve(
    tx: SqlExecutor,
    workspaceId: string,
    dims: { departmentId?: string | null; workLocationId?: string | null; categoryId?: string | null; costCenter?: string | null; date: string },
  ): Promise<string | null> {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM scm_budgets
        WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active' AND $2::date BETWEEN period_start AND period_end
          AND (department_id IS NULL OR department_id = $3)
          AND (work_location_id IS NULL OR work_location_id = $4)
          AND (category_id IS NULL OR category_id = $5)
          AND (cost_center IS NULL OR cost_center = $6)
        ORDER BY (department_id IS NOT NULL)::int + (work_location_id IS NOT NULL)::int + (category_id IS NOT NULL)::int
                 + (cost_center IS NOT NULL)::int DESC, created_at
        LIMIT 1`,
      [workspaceId, dims.date, dims.departmentId ?? null, dims.workLocationId ?? null, dims.categoryId ?? null, dims.costCenter ?? null],
    );
    return rows[0]?.id ?? null;
  }
}
