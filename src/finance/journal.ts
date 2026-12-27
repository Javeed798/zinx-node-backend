import { randomUUID } from 'node:crypto';

import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { addDaysIso, money, nextNumber } from '../supply/common.js';
import { DEFAULT_CHART, SOURCE_TYPES, type SystemKey } from './common.js';

export type LineSegments = {
  departmentId?: string | null;
  locationId?: string | null;
  projectId?: string | null;
  classId?: string | null;
};

export type JournalLineInput = LineSegments & {
  accountId: string;
  debit: number;
  credit: number;
  description?: string | null;
  /** Transaction-currency amounts when the entry is in a foreign currency. */
  txnDebit?: number | null;
  txnCredit?: number | null;
  /** The other entity of an intercompany posting; consolidation eliminates these lines. */
  counterpartyWorkspaceId?: string | null;
};

const SEGMENT_SQL: Record<keyof LineSegments, { label: string; sql: string }> = {
  departmentId: {
    label: 'department',
    sql: `SELECT o.id FROM cfg_options o JOIN core_workspaces w ON w.id = $1
           WHERE o.id = ANY($2::uuid[]) AND o.kind = 'department' AND o.deleted_at IS NULL
             AND (o.organization_id IS NULL OR o.organization_id = w.organization_id)`,
  },
  locationId: { label: 'location', sql: `SELECT id FROM peo_locations WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL` },
  projectId: { label: 'project', sql: `SELECT id FROM prj_projects WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL` },
  classId: { label: 'class', sql: `SELECT id FROM fin_classes WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND is_active` },
};

/** Every segment on a line must belong to this workspace (departments may be organization-wide). */
export async function assertSegments(tx: SqlExecutor, workspaceId: string, lines: readonly LineSegments[]): Promise<void> {
  for (const [key, def] of Object.entries(SEGMENT_SQL) as [keyof LineSegments, (typeof SEGMENT_SQL)[keyof LineSegments]][]) {
    const ids = [...new Set(lines.map((l) => l[key]).filter((v): v is string => !!v))];
    if (!ids.length) continue;
    const rows = await tx.query(def.sql, [workspaceId, ids]);
    if (rows.length !== ids.length) {
      throw new DomainError('FIN_UNKNOWN_SEGMENT', `One of the ${def.label} values does not exist in this workspace`, { segment: key });
    }
  }
}

export type JournalInput = {
  organizationId: string;
  workspaceId: string;
  entryDate: string;
  memo: string | null;
  currency: string;
  lines: readonly JournalLineInput[];
  status: 'draft' | 'posted';
  userId: string | null;
  sourceType?: string;
  sourceId?: string | null;
  sourceRef?: string | null;
  reversalOfId?: string | null;
  /** Foreign-currency entry: lines' debit/credit are already in base currency, txn amounts on each line. */
  txnCurrency?: string | null;
  exchangeRate?: number | null;
  /** Revaluation and reversals may adjust a foreign-currency account in base currency only. */
  baseOnlyAdjustment?: boolean;
};

const PREFIXES = { fin_journal: 'JE' };

/** Rounds, drops empty lines and checks the entry balances; returns the entry total. */
export function validateLines(lines: readonly JournalLineInput[]): { lines: JournalLineInput[]; total: number } {
  const clean = lines
    .map((l) => ({ ...l, debit: money(l.debit || 0), credit: money(l.credit || 0) }))
    .filter((l) => l.debit > 0 || l.credit > 0);
  for (const l of clean) {
    if (l.debit < 0 || l.credit < 0) throw new DomainError('FIN_NEGATIVE_AMOUNT', 'Amounts cannot be negative');
    if (l.debit > 0 && l.credit > 0) throw new DomainError('FIN_LINE_BOTH_SIDES', 'A line is either a debit or a credit, not both');
  }
  if (clean.length < 2) throw new DomainError('FIN_TOO_FEW_LINES', 'A journal entry needs at least two lines');
  const debit = money(clean.reduce((s, l) => s + l.debit, 0));
  const credit = money(clean.reduce((s, l) => s + l.credit, 0));
  if (debit !== credit) {
    throw new DomainError('FIN_UNBALANCED', `Debits (${debit}) and credits (${credit}) must be equal`, { debit, credit });
  }
  return { lines: clean, total: debit };
}

export function assertOpenPeriod(entryDate: string, lockDate: string | null): void {
  if (lockDate && entryDate <= lockDate) {
    throw new DomainError('FIN_PERIOD_LOCKED', `The books are locked through ${lockDate}; use a later date`, { lockDate });
  }
}

/** The first open date on or after `date` — automatic postings land here when their document date is locked. */
export function openDate(date: string, lockDate: string | null): string {
  return lockDate && date <= lockDate ? addDaysIso(lockDate, 1) : date;
}

/**
 * When budget control is set to block, an expense account with a primary budget
 * cannot be posted past that budget. Accounts with no budget are left alone.
 */
export async function assertBudgetControl(tx: SqlExecutor, workspaceId: string, lines: readonly { accountId: string; debit: number; credit: number }[]): Promise<void> {
  const [mode] = await tx.query<{ mode: string }>(
    `SELECT budget_control_mode AS mode FROM fin_control_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  if (mode?.mode !== 'block') return;
  const proposed = new Map<string, number>();
  for (const line of lines) proposed.set(line.accountId, money((proposed.get(line.accountId) ?? 0) + line.debit - line.credit));
  const rows = await tx.query<{ id: string; code: string; budget: number; actual: number }>(
    `SELECT a.id, a.code,
            coalesce((SELECT sum(c.amount) FROM fin_plan_lines c JOIN fin_plans p ON p.id = c.plan_id
                       WHERE p.workspace_id = $1 AND p.is_primary AND c.account_id = a.id), 0)::float AS budget,
            coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
                       JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
                      WHERE l.account_id = a.id), 0)::float AS actual
       FROM fin_accounts a
      WHERE a.workspace_id = $1 AND a.account_type = 'expense' AND a.id = ANY($2::uuid[])`,
    [workspaceId, [...proposed.keys()]],
  );
  for (const row of rows) {
    const next = money(row.actual + (proposed.get(row.id) ?? 0));
    if (row.budget > 0 && next > row.budget + 0.009) {
      throw new DomainError('FIN_BUDGET_BLOCK', `Account ${row.code} would exceed its budget of ${row.budget}`, { accountId: row.id, budget: row.budget, projected: next });
    }
  }
}

export async function assertAccounts(tx: SqlExecutor, workspaceId: string, lines: readonly JournalLineInput[]): Promise<void> {
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const rows = await tx.query<{ id: string; isActive: boolean }>(
    `SELECT id, is_active AS "isActive" FROM fin_accounts WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
    [workspaceId, ids],
  );
  if (rows.length !== ids.length) throw new DomainError('FIN_UNKNOWN_ACCOUNT', 'One of the accounts does not exist in this workspace');
  if (rows.some((r) => !r.isActive)) throw new DomainError('FIN_INACTIVE_ACCOUNT', 'One of the accounts is archived');
}

/**
 * Accounts kept in a foreign currency (e.g. a EUR bank account) only take entries in that currency,
 * so their transaction-currency balance stays exact and can be revalued.
 */
export async function assertAccountCurrencies(
  tx: SqlExecutor,
  workspaceId: string,
  lines: readonly JournalLineInput[],
  baseCurrency: string,
  txnCurrency: string | null,
): Promise<void> {
  const rows = await tx.query<{ id: string; code: string; currency: string }>(
    `SELECT id, code, upper(currency) AS currency FROM fin_accounts
      WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND currency IS NOT NULL AND upper(currency) <> upper($3)`,
    [workspaceId, [...new Set(lines.map((l) => l.accountId))], baseCurrency],
  );
  const wrong = rows.find((r) => r.currency !== (txnCurrency ?? baseCurrency).toUpperCase());
  if (wrong) {
    throw new DomainError('FIN_ACCOUNT_CURRENCY', `Account ${wrong.code} is kept in ${wrong.currency}; record this entry in ${wrong.currency}`, { accountId: wrong.id, currency: wrong.currency });
  }
}

async function assertCounterparties(tx: SqlExecutor, workspaceId: string, lines: readonly JournalLineInput[]): Promise<void> {
  const ids = [...new Set(lines.map((l) => l.counterpartyWorkspaceId).filter((v): v is string => !!v))];
  if (!ids.length) return;
  if (ids.includes(workspaceId)) throw new DomainError('FIN_COUNTERPARTY_SELF', 'An entity cannot be its own intercompany counterparty');
  const rows = await tx.query(
    `SELECT w.id FROM core_workspaces w JOIN core_workspaces me ON me.id = $1
      WHERE w.id = ANY($2::uuid[]) AND w.organization_id = me.organization_id AND w.deleted_at IS NULL`,
    [workspaceId, ids],
  );
  if (rows.length !== ids.length) throw new DomainError('FIN_COUNTERPARTY_UNKNOWN', 'Intercompany counterparties must be entities of this organization');
}

export async function writeLines(tx: SqlExecutor, entryId: string, workspaceId: string, lines: readonly JournalLineInput[]): Promise<void> {
  await assertSegments(tx, workspaceId, lines);
  await assertCounterparties(tx, workspaceId, lines);
  await tx.query(`DELETE FROM fin_journal_lines WHERE entry_id = $1`, [entryId]);
  for (const [index, line] of lines.entries()) {
    await tx.query(
      `INSERT INTO fin_journal_lines
         (id, entry_id, workspace_id, account_id, line_no, description, debit, credit, department_id, location_id, project_id, class_id,
          txn_debit, txn_credit, counterparty_workspace_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        randomUUID(), entryId, workspaceId, line.accountId, index + 1, line.description?.trim() || null, line.debit, line.credit,
        line.departmentId ?? null, line.locationId ?? null, line.projectId ?? null, line.classId ?? null,
        line.txnDebit ?? null, line.txnCredit ?? null, line.counterpartyWorkspaceId ?? null,
      ],
    );
  }
}

export async function createJournal(tx: SqlExecutor, input: JournalInput): Promise<{ id: string; number: string }> {
  const { lines, total } = validateLines(input.lines);
  await assertAccounts(tx, input.workspaceId, lines);
  const txnCurrency = input.txnCurrency && input.txnCurrency.toUpperCase() !== input.currency.toUpperCase() ? input.txnCurrency.toUpperCase() : null;
  if (!input.baseOnlyAdjustment) await assertAccountCurrencies(tx, input.workspaceId, lines, input.currency, txnCurrency);
  const id = randomUUID();
  const number = await nextNumber(tx, input.organizationId, 'fin_journal', PREFIXES);
  const posted = input.status === 'posted';
  await tx.query(
    `INSERT INTO fin_journal_entries
       (id, organization_id, workspace_id, number, entry_date, memo, status, source_type, source_id, source_ref,
        reversal_of_id, total, currency, created_by, posted_by, posted_at, txn_currency, exchange_rate)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      id, input.organizationId, input.workspaceId, number, input.entryDate, input.memo?.trim() || null, input.status,
      input.sourceType ?? SOURCE_TYPES.manual, input.sourceId ?? null, input.sourceRef ?? null, input.reversalOfId ?? null,
      total, input.currency, input.userId, posted ? input.userId : null, posted ? new Date() : null,
      txnCurrency, txnCurrency ? (input.exchangeRate ?? null) : null,
    ],
  );
  await writeLines(tx, id, input.workspaceId, lines);
  return { id, number };
}

/** Posts the mirror image of a posted entry and marks the original reversed. */
export async function reverseJournal(
  tx: SqlExecutor,
  workspaceId: string,
  entryId: string,
  entryDate: string,
  userId: string | null,
  memo: string | null,
): Promise<{ id: string; number: string }> {
  const rows = await tx.query<{ organizationId: string; number: string; status: string; currency: string; txnCurrency: string | null; exchangeRate: number | null }>(
    `SELECT organization_id AS "organizationId", number, status, currency, txn_currency AS "txnCurrency", exchange_rate::float AS "exchangeRate"
       FROM fin_journal_entries WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
    [entryId, workspaceId],
  );
  const entry = rows[0];
  if (!entry) throw new NotFoundError('Journal entry', entryId);
  if (entry.status !== 'posted') throw new DomainError('FIN_NOT_POSTED', 'Only posted entries can be reversed');
  const lines = await tx.query<JournalLineInput & { debit: number; credit: number }>(
    `SELECT account_id AS "accountId", debit::float AS debit, credit::float AS credit, description,
            department_id AS "departmentId", location_id AS "locationId", project_id AS "projectId", class_id AS "classId",
            txn_debit::float AS "txnDebit", txn_credit::float AS "txnCredit", counterparty_workspace_id AS "counterpartyWorkspaceId"
       FROM fin_journal_lines WHERE entry_id = $1 ORDER BY line_no`,
    [entryId],
  );
  const reversal = await createJournal(tx, {
    organizationId: entry.organizationId,
    workspaceId,
    entryDate,
    memo: memo ?? `Reversal of ${entry.number}`,
    currency: entry.currency,
    lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit, txnDebit: l.txnCredit, txnCredit: l.txnDebit })),
    status: 'posted',
    txnCurrency: entry.txnCurrency,
    exchangeRate: entry.exchangeRate,
    baseOnlyAdjustment: true,
    userId,
    sourceType: SOURCE_TYPES.reversal,
    sourceId: entryId,
    sourceRef: entry.number,
    reversalOfId: entryId,
  });
  await tx.query(`UPDATE fin_journal_entries SET status = 'reversed', updated_at = now() WHERE id = $1`, [entryId]);
  return reversal;
}

export async function systemAccounts(tx: SqlExecutor, workspaceId: string): Promise<Record<SystemKey, string>> {
  const rows = await tx.query<{ key: SystemKey; id: string }>(
    `SELECT system_key AS key, id FROM fin_accounts WHERE workspace_id = $1 AND system_key IS NOT NULL`,
    [workspaceId],
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.id])) as Record<SystemKey, string>;
}

/** Looks up a system account, recreating it if the chart predates it (custom charts may have reused the default code). */
export async function ensureSystemAccount(tx: SqlExecutor, workspaceId: string, key: SystemKey): Promise<string> {
  const found = await tx.query<{ id: string }>(`SELECT id FROM fin_accounts WHERE workspace_id = $1 AND system_key = $2`, [workspaceId, key]);
  if (found[0]) return found[0].id;
  const template = DEFAULT_CHART.find((a) => a.systemKey === key);
  if (!template) throw new DomainError('FIN_SYSTEM_ACCOUNT_MISSING', `System account ${key} is not configured`);
  const taken = await tx.query(`SELECT 1 FROM fin_accounts WHERE workspace_id = $1 AND lower(code) = lower($2)`, [workspaceId, template.code]);
  const code = taken.length ? `${template.code}-SYS` : template.code;
  await tx.query(
    `INSERT INTO fin_accounts (id, workspace_id, code, name, account_type, subtype, system_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT DO NOTHING`,
    [randomUUID(), workspaceId, code, template.name, template.type, template.subtype ?? null, key],
  );
  const again = await tx.query<{ id: string }>(`SELECT id FROM fin_accounts WHERE workspace_id = $1 AND system_key = $2`, [workspaceId, key]);
  if (!again[0]) throw new DomainError('FIN_SYSTEM_ACCOUNT_MISSING', `System account ${key} could not be created`);
  return again[0].id;
}
