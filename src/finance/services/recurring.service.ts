import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { audit, json, pageFrom, paged, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type FinanceAccess, type FinanceScope, loadFinanceSettings } from '../access.js';
import { FINANCE_SLUGS as F, SOURCE_TYPES } from '../common.js';
import { assertAccounts, assertSegments, createJournal, type JournalLineInput, openDate, validateLines } from '../journal.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
type Frequency = (typeof FREQUENCIES)[number];
/** Catch-up cap per template per pass, so a long-dormant template cannot flood the ledger in one go. */
const MAX_CATCH_UP = 36;

const lineBody = z.object({
  accountId: z.string().uuid(),
  debit: z.coerce.number().min(0).max(1e13).default(0),
  credit: z.coerce.number().min(0).max(1e13).default(0),
  description: z.string().trim().max(300).nullable().optional(),
  departmentId: z.string().uuid().nullable().optional(),
  locationId: z.string().uuid().nullable().optional(),
  projectId: z.string().uuid().nullable().optional(),
  classId: z.string().uuid().nullable().optional(),
});
export const recurringBody = z
  .object({
    name: z.string().trim().min(2).max(120),
    memo: z.string().trim().max(1000).nullable().optional(),
    frequency: z.enum(FREQUENCIES),
    intervalCount: z.number().int().min(1).max(24).default(1),
    startDate: isoDate,
    endDate: isoDate.nullable().optional(),
    occurrences: z.number().int().min(1).max(600).nullable().optional(),
    autoPost: z.boolean().default(true),
    lines: z.array(lineBody).min(2).max(100),
  })
  .refine((v) => !v.endDate || v.endDate >= v.startDate, { message: 'The end date is before the start date', path: ['endDate'] });
export const recurringPatch = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  memo: z.string().trim().max(1000).nullable().optional(),
  endDate: isoDate.nullable().optional(),
  autoPost: z.boolean().optional(),
  isActive: z.boolean().optional(),
  lines: z.array(lineBody).min(2).max(100).optional(),
});

type Template = {
  id: string;
  organizationId: string;
  workspaceId: string;
  name: string;
  memo: string | null;
  frequency: Frequency;
  intervalCount: number;
  startDate: string;
  endDate: string | null;
  nextRunDate: string | null;
  remaining: number | null;
  autoPost: boolean;
  isActive: boolean;
  lines: JournalLineInput[];
  createdBy: string;
};

function monthsPer(f: Frequency): number {
  return f === 'monthly' ? 1 : f === 'quarterly' ? 3 : f === 'yearly' ? 12 : 0;
}

/** Adds whole months to the anchor date, clamping to the month end (Jan 31 → Feb 28 → Mar 31). */
function addMonthsAnchored(anchor: string, months: number): string {
  const [y, m, d] = anchor.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export function nextOccurrence(start: string, current: string, frequency: Frequency, interval: number): string {
  if (frequency === 'weekly') {
    const d = new Date(`${current}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 7 * interval);
    return d.toISOString().slice(0, 10);
  }
  const [sy, sm] = start.split('-').map(Number) as [number, number];
  const [cy, cm] = current.split('-').map(Number) as [number, number];
  const elapsed = (cy - sy) * 12 + (cm - sm);
  return addMonthsAnchored(start, elapsed + monthsPer(frequency) * interval);
}

function schedule(t: Pick<Template, 'startDate' | 'nextRunDate' | 'frequency' | 'intervalCount' | 'endDate' | 'remaining' | 'isActive'>, count: number): string[] {
  const out: string[] = [];
  if (!t.isActive || !t.nextRunDate) return out;
  let date = t.nextRunDate;
  let left = t.remaining;
  while (out.length < count && (left === null || left > 0) && (!t.endDate || date <= t.endDate)) {
    out.push(date);
    if (left !== null) left -= 1;
    date = nextOccurrence(t.startDate, date, t.frequency, t.intervalCount);
  }
  return out;
}

const TEMPLATE_COLUMNS = `t.id, t.organization_id AS "organizationId", t.workspace_id AS "workspaceId", t.name, t.memo, t.frequency,
  t.interval_count AS "intervalCount", t.start_date::text AS "startDate", t.end_date::text AS "endDate",
  t.next_run_date::text AS "nextRunDate", t.remaining, t.auto_post AS "autoPost", t.is_active AS "isActive", t.lines,
  t.created_by AS "createdBy"`;

/**
 * Recurring journal templates (rent, depreciation, accruals, amortisation). Each occurrence
 * is recorded in `fin_recurring_runs` under a unique (template, date) key and becomes the
 * journal's source id, so a run can never post twice even if the scheduler overlaps.
 */
export class RecurringService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly logger: Logger,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, entityId: string, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity: 'fin_recurring', entityId, entityRef: ref, action, data });
  }

  private async checkLines(tx: SqlExecutor, workspaceId: string, lines: readonly JournalLineInput[]) {
    const checked = validateLines(lines);
    await assertAccounts(tx, workspaceId, checked.lines);
    await assertSegments(tx, workspaceId, checked.lines);
    return checked;
  }

  async list(actor: Actor, workspaceId: string, query: { page?: number; pageSize?: number } = {}) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.recurring);
      const page = query.page === undefined ? null : pageFrom(query);
      const rows = await tx.query<Template & { total: number; lastRunAt: string | null; lastError: string | null; runs: number }>(
        `SELECT ${TEMPLATE_COLUMNS}, t.total::float AS total, t.last_run_at AS "lastRunAt", t.last_error AS "lastError",
                (SELECT count(*)::int FROM fin_recurring_runs r WHERE r.template_id = t.id) AS runs
           FROM fin_recurring_journals t WHERE t.workspace_id = $1
          ORDER BY t.is_active DESC, t.next_run_date NULLS LAST, t.name
          ${page ? `LIMIT ${page.pageSize} OFFSET ${page.offset}` : ''}`,
        [workspaceId],
      );
      const today = todayIso();
      const items = rows.map(({ lines, ...r }) => ({ ...r, lineCount: lines.length, upcoming: schedule(r, 3), due: r.isActive && !!r.nextRunDate && r.nextRunDate <= today }));
      if (!page) return { currency: scope.settings.baseCurrency, items };
      const [stats] = await tx.query<{ total: number; active: number; due: number; failing: number; monthly: number }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE is_active)::int AS active,
                count(*) FILTER (WHERE is_active AND next_run_date IS NOT NULL AND next_run_date <= CURRENT_DATE)::int AS due,
                count(*) FILTER (WHERE last_error IS NOT NULL)::int AS failing,
                coalesce(sum(total) FILTER (WHERE is_active AND frequency = 'monthly' AND interval_count = 1), 0)::float AS monthly
           FROM fin_recurring_journals WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, ...paged(items, stats?.total ?? 0, page), summary: stats ?? { total: 0, active: 0, due: 0, failing: 0, monthly: 0 } };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.recurring);
      const t = await this.load(tx, workspaceId, id);
      const accounts = await tx.query<{ id: string; code: string; name: string }>(
        `SELECT id, code, name FROM fin_accounts WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
        [workspaceId, t.lines.map((l) => l.accountId)],
      );
      const byId = new Map(accounts.map((a) => [a.id, a]));
      const runs = await tx.query(
        `SELECT r.id, r.run_date::text AS "runDate", r.created_at AS "createdAt", e.id AS "entryId", e.number, e.status, e.entry_date::text AS "entryDate", e.total::float AS total
           FROM fin_recurring_runs r LEFT JOIN fin_journal_entries e ON e.id = r.entry_id
          WHERE r.template_id = $1 ORDER BY r.run_date DESC LIMIT 60`,
        [id],
      );
      return {
        currency: scope.settings.baseCurrency,
        ...t,
        lines: t.lines.map((l) => ({ ...l, accountCode: byId.get(l.accountId)?.code ?? null, accountName: byId.get(l.accountId)?.name ?? null })),
        upcoming: schedule(t, 12),
        runs,
      };
    });
  }

  private async load(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<Template> {
    const rows = await tx.query<Template>(
      `SELECT ${TEMPLATE_COLUMNS} FROM fin_recurring_journals t WHERE t.id = $1 AND t.workspace_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Recurring entry', id);
    return row;
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof recurringBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.recurring);
      const { lines, total } = await this.checkLines(tx, workspaceId, body.lines);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_recurring_journals
           (id, organization_id, workspace_id, name, memo, frequency, interval_count, start_date, end_date, next_run_date, remaining, auto_post, lines, total, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$10,$11,$12::jsonb,$13,$14)`,
        [
          id, scope.organizationId, workspaceId, body.name, body.memo ?? null, body.frequency, body.intervalCount, body.startDate,
          body.endDate ?? null, body.occurrences ?? null, body.autoPost, json(lines), total, actor.userId,
        ],
      );
      await this.audit(tx, scope, id, 'created', { frequency: body.frequency, total }, body.name);
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof recurringPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.recurring);
      const t = await this.load(tx, workspaceId, id, true);
      if (body.endDate && body.endDate < t.startDate) throw new DomainError('FIN_RECURRING_END', 'The end date is before the start date');
      let checked: { lines: JournalLineInput[]; total: number } | null = null;
      if (body.lines) checked = await this.checkLines(tx, workspaceId, body.lines);
      await tx.query(
        `UPDATE fin_recurring_journals SET name = coalesce($2, name),
                memo = CASE WHEN $3::boolean THEN $4 ELSE memo END,
                end_date = CASE WHEN $5::boolean THEN $6::date ELSE end_date END,
                auto_post = coalesce($7, auto_post), is_active = coalesce($8, is_active),
                lines = coalesce($9::jsonb, lines), total = coalesce($10, total),
                last_error = CASE WHEN $9::jsonb IS NOT NULL OR $8 IS TRUE THEN NULL ELSE last_error END,
                updated_at = now()
          WHERE id = $1`,
        [
          id, body.name ?? null, body.memo !== undefined, body.memo ?? null, body.endDate !== undefined, body.endDate ?? null,
          body.autoPost ?? null, body.isActive ?? null, checked ? json(checked.lines) : null, checked?.total ?? null,
        ],
      );
      await this.audit(tx, scope, id, body.isActive === false ? 'paused' : body.isActive === true ? 'resumed' : 'updated', { ...body, lines: undefined }, t.name);
      return { id };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.recurring);
      const t = await this.load(tx, workspaceId, id, true);
      const [runs] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM fin_recurring_runs WHERE template_id = $1`, [id]);
      if (runs?.n) {
        // Generated entries keep their history; the template is ended instead of deleted.
        await tx.query(`UPDATE fin_recurring_journals SET is_active = false, next_run_date = NULL, updated_at = now() WHERE id = $1`, [id]);
        await this.audit(tx, scope, id, 'ended', {}, t.name);
        return { id, deleted: false };
      }
      await tx.query(`DELETE FROM fin_recurring_journals WHERE id = $1`, [id]);
      await this.audit(tx, scope, id, 'deleted', {}, t.name);
      return { id, deleted: true };
    });
  }

  /** Generates every occurrence due up to today; if none is due, generates the next one early. */
  async runNow(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.recurring);
      const t = await this.load(tx, workspaceId, id, true);
      if (!t.isActive || !t.nextRunDate) throw new DomainError('FIN_RECURRING_INACTIVE', 'This recurring entry is paused or has finished');
      const today = todayIso();
      const until = t.nextRunDate <= today ? today : t.nextRunDate;
      const created = await this.generate(tx, t, until, actor.userId);
      await this.audit(tx, scope, id, 'run', { created: created.map((c) => c.number) }, t.name);
      return { created };
    });
  }

  private async generate(tx: SqlExecutor, t: Template, until: string, userId: string | null) {
    const settings = await loadFinanceSettings(tx, t.workspaceId);
    const created: { id: string; number: string; runDate: string; status: string }[] = [];
    let next = t.nextRunDate;
    let remaining = t.remaining;
    let active = t.isActive;
    while (active && next && next <= until && created.length < MAX_CATCH_UP) {
      if ((remaining !== null && remaining <= 0) || (t.endDate && next > t.endDate)) {
        active = false;
        break;
      }
      const runId = randomUUID();
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO fin_recurring_runs (id, template_id, workspace_id, run_date) VALUES ($1,$2,$3,$4)
         ON CONFLICT (template_id, run_date) DO NOTHING RETURNING id`,
        [runId, t.id, t.workspaceId, next],
      );
      if (inserted.length) {
        const status = t.autoPost ? 'posted' : 'draft';
        const entry = await createJournal(tx, {
          organizationId: t.organizationId,
          workspaceId: t.workspaceId,
          entryDate: t.autoPost ? openDate(next, settings.lockDate) : next,
          memo: t.memo ? `${t.memo} (${next})` : `${t.name} — ${next}`,
          currency: settings.baseCurrency,
          lines: t.lines,
          status,
          userId: userId ?? t.createdBy,
          sourceType: SOURCE_TYPES.recurring,
          sourceId: runId,
          sourceRef: t.name,
        });
        await tx.query(`UPDATE fin_recurring_runs SET entry_id = $2 WHERE id = $1`, [runId, entry.id]);
        created.push({ ...entry, runDate: next, status });
        if (remaining !== null) remaining -= 1;
      }
      next = nextOccurrence(t.startDate, next, t.frequency, t.intervalCount);
    }
    if ((remaining !== null && remaining <= 0) || (t.endDate && next && next > t.endDate)) active = false;
    await tx.query(
      `UPDATE fin_recurring_journals SET next_run_date = $2, remaining = $3, is_active = $4, last_run_at = CASE WHEN $5 THEN now() ELSE last_run_at END,
              last_error = NULL, updated_at = now()
        WHERE id = $1`,
      [t.id, active ? next : null, remaining, active, created.length > 0],
    );
    return created;
  }

  /** Scheduler pass: each due template is generated in its own transaction so one bad template cannot block the rest. */
  async tick(): Promise<void> {
    const today = todayIso();
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string }>(
        `SELECT t.id, t.workspace_id AS "workspaceId" FROM fin_recurring_journals t
           JOIN core_workspaces w ON w.id = t.workspace_id AND w.deleted_at IS NULL
          WHERE t.is_active AND t.next_run_date <= $1 AND t.last_error IS NULL
          ORDER BY t.next_run_date LIMIT 500`,
        [today],
      ),
    );
    for (const d of due) {
      try {
        await this.sql.run(async (tx) => {
          const rows = await tx.query<Template>(
            `SELECT ${TEMPLATE_COLUMNS} FROM fin_recurring_journals t WHERE t.id = $1 AND t.is_active FOR UPDATE SKIP LOCKED`,
            [d.id],
          );
          if (rows[0]) await this.generate(tx, rows[0], today, null);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn({ templateId: d.id, workspaceId: d.workspaceId, error: message }, 'recurring journal generation failed');
        await this.sql.run((tx) => tx.query(`UPDATE fin_recurring_journals SET last_error = $2, updated_at = now() WHERE id = $1`, [d.id, message.slice(0, 500)]));
      }
    }
  }
}
