import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { addDaysIso, audit, money, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';
import type { SubledgerService } from './subledger.service.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const periodsQuery = z.object({ fiscalYear: z.coerce.number().int().min(1990).max(2200).optional() });
export const closeBody = z.object({
  notes: z.string().trim().max(2000).nullable().optional(),
  /** Warnings (unposted subledger documents, unreconciled banks, missed recurring runs) need an explicit acknowledgement. */
  acknowledgeWarnings: z.boolean().default(false),
});
export const reopenBody = z.object({ reason: z.string().trim().min(3).max(1000) });
export const taskBody = z.object({
  title: z.string().trim().min(2).max(200),
  ownerId: z.string().uuid().nullable().optional(),
  dueDay: z.number().int().min(1).max(31).nullable().optional(),
});
export const taskPatch = taskBody.partial().extend({ done: z.boolean().optional() });

type PeriodRow = {
  id: string;
  fiscalYear: number;
  periodNo: number;
  name: string;
  periodStart: string;
  periodEnd: string;
  status: 'open' | 'closed';
  closedAt: string | null;
  closedByName: string | null;
  reopenedAt: string | null;
  notes: string | null;
};

type CheckItem = { key: string; label: string; ok: boolean; blocking: boolean; count: number; detail: string };

function lastDayOfMonth(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0));
  return d.toISOString().slice(0, 10);
}

/** The fiscal year that contains `date`, labelled by the calendar year it starts in. */
export function fiscalYearOf(date: string, startMonth: number): number {
  const [y, m] = date.split('-').map(Number) as [number, number];
  return m >= startMonth ? y : y - 1;
}

export function fiscalPeriods(fiscalYear: number, startMonth: number) {
  return Array.from({ length: 12 }, (_, i) => {
    const month0 = startMonth - 1 + i;
    const year = fiscalYear + Math.floor(month0 / 12);
    const month = (month0 % 12) + 1;
    return {
      periodNo: i + 1,
      name: `${MONTHS[month - 1]} ${year}`,
      periodStart: `${year}-${String(month).padStart(2, '0')}-01`,
      periodEnd: lastDayOfMonth(year, month),
    };
  });
}

export function fiscalYearLabel(fiscalYear: number, startMonth: number): string {
  return startMonth === 1 ? `FY${fiscalYear}` : `FY${fiscalYear}-${String((fiscalYear + 1) % 100).padStart(2, '0')}`;
}

const PERIOD_COLUMNS = `p.id, p.fiscal_year AS "fiscalYear", p.period_no AS "periodNo", p.name,
  p.period_start::text AS "periodStart", p.period_end::text AS "periodEnd", p.status, p.closed_at AS "closedAt",
  trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "closedByName", p.reopened_at AS "reopenedAt", p.notes`;

/**
 * Accounting periods and the month-end close. Closing a period moves the workspace lock
 * date forward (so no posting can land in it) and only ever happens in order; reopening is
 * allowed for the most recent closed period alone, with a recorded reason.
 */
export class CloseService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly subledgers: SubledgerService,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, entity: string, entityId: string | null, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity, entityId, entityRef: ref, action, data });
  }

  /** Creates the twelve periods of a fiscal year once, copying the standard checklist onto each. */
  private async ensureYear(tx: SqlExecutor, scope: FinanceScope, fiscalYear: number): Promise<void> {
    for (const p of fiscalPeriods(fiscalYear, scope.settings.fiscalYearStartMonth)) {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO fin_periods (id, organization_id, workspace_id, fiscal_year, period_no, name, period_start, period_end)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (workspace_id, period_start) DO NOTHING RETURNING id`,
        [randomUUID(), scope.organizationId, scope.workspaceId, fiscalYear, p.periodNo, p.name, p.periodStart, p.periodEnd],
      );
      const id = inserted[0]?.id;
      if (!id) continue;
      await tx.query(
        `INSERT INTO fin_close_tasks (id, workspace_id, period_id, title, owner_id, due_day, position, created_by)
         SELECT gen_random_uuid(), workspace_id, $2, title, owner_id, due_day, position, created_by
           FROM fin_close_tasks WHERE workspace_id = $1 AND period_id IS NULL`,
        [scope.workspaceId, id],
      );
    }
  }

  private effective<T extends { periodEnd: string; status: string }>(row: T, lockDate: string | null): T & { locked: boolean } {
    const locked = row.status === 'closed' || (!!lockDate && row.periodEnd <= lockDate);
    return { ...row, status: locked ? 'closed' : 'open', locked };
  }

  async periods(actor: Actor, workspaceId: string, query: z.infer<typeof periodsQuery>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      const startMonth = scope.settings.fiscalYearStartMonth;
      const today = todayIso();
      const current = fiscalYearOf(today, startMonth);
      const fiscalYear = query.fiscalYear ?? current;
      await this.ensureYear(tx, scope, fiscalYear);
      const rows = await tx.query<PeriodRow & { posted: number; drafts: number; revenue: number; expenses: number; tasksTotal: number; tasksDone: number }>(
        `SELECT ${PERIOD_COLUMNS},
                (SELECT count(*)::int FROM fin_journal_entries e WHERE e.workspace_id = p.workspace_id AND e.status <> 'draft'
                    AND e.entry_date BETWEEN p.period_start AND p.period_end) AS posted,
                (SELECT count(*)::int FROM fin_journal_entries e WHERE e.workspace_id = p.workspace_id AND e.status = 'draft'
                    AND e.entry_date BETWEEN p.period_start AND p.period_end) AS drafts,
                coalesce((SELECT sum(l.credit - l.debit) FROM fin_journal_lines l
                    JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN p.period_start AND p.period_end
                    JOIN fin_accounts a ON a.id = l.account_id AND a.account_type = 'revenue'
                   WHERE l.workspace_id = p.workspace_id), 0)::float AS revenue,
                coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
                    JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date BETWEEN p.period_start AND p.period_end
                    JOIN fin_accounts a ON a.id = l.account_id AND a.account_type = 'expense'
                   WHERE l.workspace_id = p.workspace_id), 0)::float AS expenses,
                (SELECT count(*)::int FROM fin_close_tasks t WHERE t.period_id = p.id) AS "tasksTotal",
                (SELECT count(*)::int FROM fin_close_tasks t WHERE t.period_id = p.id AND t.done_at IS NOT NULL) AS "tasksDone"
           FROM fin_periods p LEFT JOIN core_users cu ON cu.id = p.closed_by
          WHERE p.workspace_id = $1 AND p.fiscal_year = $2
          ORDER BY p.period_no`,
        [workspaceId, fiscalYear],
      );
      const years = await tx.query<{ fiscalYear: number }>(
        `SELECT DISTINCT fiscal_year AS "fiscalYear" FROM fin_periods WHERE workspace_id = $1 ORDER BY 1 DESC`,
        [workspaceId],
      );
      const yearSet = new Set([current - 1, current, current + 1, ...years.map((y) => y.fiscalYear)]);
      const periods = rows.map((r) => ({
        ...this.effective(r, scope.settings.lockDate),
        revenue: money(r.revenue), expenses: money(r.expenses), netIncome: money(r.revenue - r.expenses),
        isCurrent: r.periodStart <= today && today <= r.periodEnd,
      }));
      return {
        currency: scope.settings.baseCurrency,
        fiscalYear,
        label: fiscalYearLabel(fiscalYear, startMonth),
        lockDate: scope.settings.lockDate,
        fiscalYears: [...yearSet].sort((a, b) => b - a).map((y) => ({ value: y, label: fiscalYearLabel(y, startMonth) })),
        summary: {
          closed: periods.filter((p) => p.status === 'closed').length,
          open: periods.filter((p) => p.status === 'open').length,
          drafts: periods.reduce((s, p) => s + p.drafts, 0),
        },
        periods,
      };
    });
  }

  async period(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      const period = await this.load(tx, workspaceId, id);
      const checklist = await this.checklist(tx, scope, period);
      const tasks = await this.tasks(tx, workspaceId, id);
      const prev = await tx.query<{ id: string; name: string }>(
        `SELECT id, name FROM fin_periods WHERE workspace_id = $1 AND period_end < $2 ORDER BY period_end DESC LIMIT 1`,
        [workspaceId, period.periodStart],
      );
      const next = await tx.query<{ id: string; name: string }>(
        `SELECT id, name FROM fin_periods WHERE workspace_id = $1 AND period_start > $2 ORDER BY period_start LIMIT 1`,
        [workspaceId, period.periodEnd],
      );
      const eff = this.effective(period, scope.settings.lockDate);
      const later = await tx.query(
        `SELECT 1 FROM fin_periods WHERE workspace_id = $1 AND period_start > $2 AND status = 'closed' LIMIT 1`,
        [workspaceId, period.periodEnd],
      );
      const laterLocked = !!scope.settings.lockDate && scope.settings.lockDate > period.periodEnd;
      return {
        currency: scope.settings.baseCurrency,
        lockDate: scope.settings.lockDate,
        period: eff,
        checklist,
        tasks,
        canClose: eff.status === 'open' && checklist.every((c) => c.ok || !c.blocking),
        canReopen: eff.status === 'closed' && !later.length && !laterLocked,
        previous: prev[0] ?? null,
        next: next[0] ?? null,
      };
    });
  }

  private async load(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<PeriodRow> {
    const rows = await tx.query<PeriodRow>(
      `SELECT ${PERIOD_COLUMNS} FROM fin_periods p LEFT JOIN core_users cu ON cu.id = p.closed_by
        WHERE p.id = $1 AND p.workspace_id = $2 ${lock ? 'FOR UPDATE OF p' : ''}`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Accounting period', id);
    return row;
  }

  private tasks(tx: SqlExecutor, workspaceId: string, periodId: string | null) {
    return tx.query(
      `SELECT t.id, t.title, t.owner_id AS "ownerId", trim(concat_ws(' ', ou.first_name, ou.last_name)) AS "ownerName",
              t.due_day AS "dueDay", t.position, t.done_at AS "doneAt", trim(concat_ws(' ', du.first_name, du.last_name)) AS "doneByName"
         FROM fin_close_tasks t
         LEFT JOIN core_users ou ON ou.id = t.owner_id
         LEFT JOIN core_users du ON du.id = t.done_by
        WHERE t.workspace_id = $1 AND t.period_id IS NOT DISTINCT FROM $2::uuid
        ORDER BY t.position, t.created_at`,
      [workspaceId, periodId],
    );
  }

  private async checklist(tx: SqlExecutor, scope: FinanceScope, period: PeriodRow): Promise<CheckItem[]> {
    const ws = scope.workspaceId;
    const lock = scope.settings.lockDate;
    const [prior] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin_periods
        WHERE workspace_id = $1 AND period_end < $2 AND status = 'open' AND ($3::date IS NULL OR period_end > $3::date)`,
      [ws, period.periodStart, lock],
    );
    const [drafts] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin_journal_entries WHERE workspace_id = $1 AND status = 'draft' AND entry_date <= $2`,
      [ws, period.periodEnd],
    );
    const pending = await this.subledgers.pending(tx, ws, scope.settings.baseCurrency.toUpperCase());
    const pendingCount = pending.reduce((s, p) => s + p.toPost + p.toReverse, 0);
    const [banks] = await tx.query<{ n: number; lines: number }>(
      `SELECT count(*) FILTER (WHERE coalesce(r.last, '0001-01-01'::date) < $2)::int AS n,
              (SELECT count(*)::int FROM fin_bank_lines bl JOIN fin_bank_accounts ba ON ba.id = bl.bank_account_id AND ba.is_active
                WHERE bl.workspace_id = $1 AND bl.status = 'unmatched' AND bl.txn_date <= $2) AS lines
         FROM fin_bank_accounts b
         LEFT JOIN LATERAL (SELECT max(statement_date) AS last FROM fin_bank_statements s WHERE s.bank_account_id = b.id AND s.status = 'reconciled') r ON true
        WHERE b.workspace_id = $1 AND b.is_active`,
      [ws, period.periodEnd],
    );
    const [recurring] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin_recurring_journals WHERE workspace_id = $1 AND is_active AND next_run_date <= $2`,
      [ws, period.periodEnd],
    );
    const [tasks] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin_close_tasks WHERE period_id = $1 AND done_at IS NULL`,
      [period.id],
    );
    const [tb] = await tx.query<{ debit: number; credit: number }>(
      `SELECT coalesce(sum(l.debit), 0)::float AS debit, coalesce(sum(l.credit), 0)::float AS credit
         FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $2
        WHERE l.workspace_id = $1`,
      [ws, period.periodEnd],
    );
    const balanced = money(tb?.debit ?? 0) === money(tb?.credit ?? 0);
    const n = (v: number | undefined) => v ?? 0;
    return [
      {
        key: 'prior_periods', label: 'Earlier periods are closed', blocking: true, ok: n(prior?.n) === 0, count: n(prior?.n),
        detail: n(prior?.n) ? `${n(prior?.n)} earlier period(s) are still open — close them first` : 'Periods close in order',
      },
      {
        key: 'drafts', label: 'No draft journal entries', blocking: true, ok: n(drafts?.n) === 0, count: n(drafts?.n),
        detail: n(drafts?.n) ? `${n(drafts?.n)} draft entr${n(drafts?.n) === 1 ? 'y is' : 'ies are'} dated on or before ${period.periodEnd}; post or delete them` : 'Every entry in the period is posted',
      },
      {
        key: 'trial_balance', label: 'Trial balance is in balance', blocking: true, ok: balanced, count: 0,
        detail: balanced ? 'Debits equal credits' : `Debits ${money(tb?.debit ?? 0)} ≠ credits ${money(tb?.credit ?? 0)}`,
      },
      {
        key: 'tasks', label: 'Close checklist tasks are done', blocking: true, ok: n(tasks?.n) === 0, count: n(tasks?.n),
        detail: n(tasks?.n) ? `${n(tasks?.n)} task(s) still open` : 'All tasks are complete',
      },
      {
        key: 'subledgers', label: 'Subledgers are posted', blocking: false, ok: pendingCount === 0, count: pendingCount,
        detail: pendingCount ? `${pendingCount} invoice, payment or expense document(s) are waiting to post — sync before closing` : 'Invoices, payments and expenses are all in the ledger',
      },
      {
        key: 'bank', label: 'Bank accounts are reconciled', blocking: false, ok: n(banks?.n) === 0 && n(banks?.lines) === 0, count: n(banks?.n) + n(banks?.lines),
        detail: n(banks?.n) || n(banks?.lines)
          ? `${n(banks?.n)} bank account(s) not reconciled through ${period.periodEnd}; ${n(banks?.lines)} unmatched statement line(s)`
          : 'Bank accounts are reconciled through the period end',
      },
      {
        key: 'recurring', label: 'Recurring entries generated', blocking: false, ok: n(recurring?.n) === 0, count: n(recurring?.n),
        detail: n(recurring?.n) ? `${n(recurring?.n)} recurring template(s) have a run due on or before ${period.periodEnd}` : 'No recurring runs are outstanding',
      },
    ];
  }

  async close(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof closeBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-close:' || $1))`, [workspaceId]);
      const period = await this.load(tx, workspaceId, id, true);
      if (this.effective(period, scope.settings.lockDate).status === 'closed') {
        throw new DomainError('FIN_PERIOD_CLOSED', `${period.name} is already closed`);
      }
      const checklist = await this.checklist(tx, scope, period);
      const blockers = checklist.filter((c) => c.blocking && !c.ok);
      if (blockers.length) {
        throw new DomainError('FIN_CLOSE_BLOCKED', blockers.map((b) => b.detail).join('; '), { blockers: blockers.map((b) => b.key) });
      }
      const warnings = checklist.filter((c) => !c.blocking && !c.ok);
      if (warnings.length && !body.acknowledgeWarnings) {
        throw new DomainError('FIN_CLOSE_WARNINGS', `Review before closing: ${warnings.map((w) => w.detail).join('; ')}`, { warnings: warnings.map((w) => w.key) });
      }
      await tx.query(
        `UPDATE fin_periods SET status = 'closed', closed_by = $2, closed_at = now(), notes = coalesce($3, notes) WHERE id = $1`,
        [id, actor.userId, body.notes ?? null],
      );
      // Earlier periods covered only by a legacy lock date are marked closed too, so the record stays continuous.
      await tx.query(
        `UPDATE fin_periods SET status = 'closed', closed_by = coalesce(closed_by, $3), closed_at = coalesce(closed_at, now())
          WHERE workspace_id = $1 AND period_end < $2 AND status = 'open'`,
        [workspaceId, period.periodStart, actor.userId],
      );
      await tx.query(
        `UPDATE fin_settings SET lock_date = greatest(coalesce(lock_date, $2::date), $2::date), updated_by = $3, updated_at = now() WHERE workspace_id = $1`,
        [workspaceId, period.periodEnd, actor.userId],
      );
      await this.audit(tx, scope, 'fin_period', id, 'closed', { periodEnd: period.periodEnd, warnings: warnings.map((w) => w.key) }, period.name);
      return { id, status: 'closed', lockDate: period.periodEnd };
    });
  }

  async reopen(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof reopenBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-close:' || $1))`, [workspaceId]);
      const period = await this.load(tx, workspaceId, id, true);
      if (this.effective(period, scope.settings.lockDate).status !== 'closed') {
        throw new DomainError('FIN_PERIOD_OPEN', `${period.name} is not closed`);
      }
      const later = await tx.query<{ name: string }>(
        `SELECT name FROM fin_periods WHERE workspace_id = $1 AND period_start > $2 AND status = 'closed' ORDER BY period_start DESC LIMIT 1`,
        [workspaceId, period.periodEnd],
      );
      if (later.length || (scope.settings.lockDate && scope.settings.lockDate > period.periodEnd)) {
        throw new DomainError('FIN_REOPEN_ORDER', `Reopen ${later[0]?.name ?? 'the later locked periods'} first — only the most recent closed period can be reopened`);
      }
      await tx.query(`UPDATE fin_periods SET status = 'open', reopened_by = $2, reopened_at = now() WHERE id = $1`, [id, actor.userId]);
      const lockDate = addDaysIso(period.periodStart, -1);
      const earlier = await tx.query<{ end: string }>(
        `SELECT max(period_end)::text AS "end" FROM fin_periods WHERE workspace_id = $1 AND period_end <= $2 AND status = 'closed'`,
        [workspaceId, lockDate],
      );
      await tx.query(
        `UPDATE fin_settings SET lock_date = $2::date, updated_by = $3, updated_at = now() WHERE workspace_id = $1`,
        [workspaceId, earlier[0]?.end ?? (scope.settings.lockDate && scope.settings.lockDate < period.periodStart ? scope.settings.lockDate : null), actor.userId],
      );
      await this.audit(tx, scope, 'fin_period', id, 'reopened', { reason: body.reason }, period.name);
      return { id, status: 'open' };
    });
  }

  // ---- checklist tasks

  async template(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, F.periods);
      return { items: await this.tasks(tx, workspaceId, null) };
    });
  }

  /** `periodId` null adds to the standard checklist (and to every open period that does not have the task yet). */
  async addTask(actor: Actor, workspaceId: string, periodId: string | null, body: z.infer<typeof taskBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      if (periodId) {
        const period = await this.load(tx, workspaceId, periodId);
        if (this.effective(period, scope.settings.lockDate).status === 'closed') {
          throw new DomainError('FIN_PERIOD_CLOSED', 'Tasks cannot be added to a closed period');
        }
      }
      if (body.ownerId) await this.assertMember(tx, workspaceId, body.ownerId);
      const [pos] = await tx.query<{ n: number }>(
        `SELECT coalesce(max(position), 0)::int + 1 AS n FROM fin_close_tasks WHERE workspace_id = $1 AND period_id IS NOT DISTINCT FROM $2::uuid`,
        [workspaceId, periodId],
      );
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_close_tasks (id, workspace_id, period_id, title, owner_id, due_day, position, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, periodId, body.title, body.ownerId ?? null, body.dueDay ?? null, pos?.n ?? 1, actor.userId],
      );
      if (!periodId) {
        await tx.query(
          `INSERT INTO fin_close_tasks (id, workspace_id, period_id, title, owner_id, due_day, position, created_by)
           SELECT gen_random_uuid(), p.workspace_id, p.id, $2, $3, $4, $5, $6
             FROM fin_periods p
            WHERE p.workspace_id = $1 AND p.status = 'open' AND ($7::date IS NULL OR p.period_end > $7::date)
              AND NOT EXISTS (SELECT 1 FROM fin_close_tasks t WHERE t.period_id = p.id AND lower(t.title) = lower($2))`,
          [workspaceId, body.title, body.ownerId ?? null, body.dueDay ?? null, pos?.n ?? 1, actor.userId, scope.settings.lockDate],
        );
      }
      await this.audit(tx, scope, 'fin_close_task', id, 'created', { periodId, title: body.title });
      return { id };
    });
  }

  async updateTask(actor: Actor, workspaceId: string, taskId: string, body: z.infer<typeof taskPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      const task = await this.taskForChange(tx, scope, taskId);
      if (body.ownerId) await this.assertMember(tx, workspaceId, body.ownerId);
      await tx.query(
        `UPDATE fin_close_tasks SET title = coalesce($2, title),
                owner_id = CASE WHEN $3::boolean THEN $4::uuid ELSE owner_id END,
                due_day = CASE WHEN $5::boolean THEN $6::int ELSE due_day END,
                done_at = CASE WHEN $7::boolean IS NULL THEN done_at WHEN $7 THEN coalesce(done_at, now()) ELSE NULL END,
                done_by = CASE WHEN $7::boolean IS NULL THEN done_by WHEN $7 THEN coalesce(done_by, $8) ELSE NULL END
          WHERE id = $1`,
        [taskId, body.title ?? null, body.ownerId !== undefined, body.ownerId ?? null, body.dueDay !== undefined, body.dueDay ?? null, task.periodId ? (body.done ?? null) : null, actor.userId],
      );
      await this.audit(tx, scope, 'fin_close_task', taskId, body.done === true ? 'completed' : body.done === false ? 'reopened' : 'updated', body);
      return { id: taskId };
    });
  }

  async deleteTask(actor: Actor, workspaceId: string, taskId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.periods);
      await this.taskForChange(tx, scope, taskId);
      await tx.query(`DELETE FROM fin_close_tasks WHERE id = $1`, [taskId]);
      await this.audit(tx, scope, 'fin_close_task', taskId, 'deleted');
      return { id: taskId };
    });
  }

  private async taskForChange(tx: SqlExecutor, scope: FinanceScope, taskId: string) {
    const rows = await tx.query<{ periodId: string | null; periodEnd: string | null; status: string | null }>(
      `SELECT t.period_id AS "periodId", p.period_end::text AS "periodEnd", p.status
         FROM fin_close_tasks t LEFT JOIN fin_periods p ON p.id = t.period_id
        WHERE t.id = $1 AND t.workspace_id = $2 FOR UPDATE OF t`,
      [taskId, scope.workspaceId],
    );
    const task = rows[0];
    if (!task) throw new NotFoundError('Close task', taskId);
    if (task.periodId && task.periodEnd && this.effective({ periodEnd: task.periodEnd, status: task.status ?? 'open' }, scope.settings.lockDate).status === 'closed') {
      throw new DomainError('FIN_PERIOD_CLOSED', 'Tasks of a closed period cannot change; reopen the period first');
    }
    return task;
  }

  private async assertMember(tx: SqlExecutor, workspaceId: string, userId: string) {
    const rows = await tx.query(
      `SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workspaceId, userId],
    );
    if (!rows.length) throw new DomainError('FIN_OWNER_NOT_MEMBER', 'The task owner must be a member of this workspace');
  }
}
