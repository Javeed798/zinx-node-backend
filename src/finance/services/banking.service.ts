import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { addDaysIso, audit, contains, money, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F, SOURCE_TYPES } from '../common.js';
import { createJournal, openDate } from '../journal.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const segments = {
  departmentId: z.string().uuid().nullable().optional(),
  locationId: z.string().uuid().nullable().optional(),
  projectId: z.string().uuid().nullable().optional(),
  classId: z.string().uuid().nullable().optional(),
};

export const bankAccountBody = z
  .object({
    accountId: z.string().uuid().optional(),
    newAccount: z.object({ code: z.string().trim().min(1).max(20), name: z.string().trim().min(2).max(120) }).optional(),
    name: z.string().trim().min(2).max(120),
    bankName: z.string().trim().max(120).nullable().optional(),
    accountMask: z.string().trim().max(8).nullable().optional(),
    currency: z.string().trim().length(3).transform((v) => v.toUpperCase()).optional(),
  })
  .refine((v) => !!v.accountId !== !!v.newAccount, { message: 'Pick an existing ledger account or create a new one', path: ['accountId'] });
export const bankAccountPatch = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  bankName: z.string().trim().max(120).nullable().optional(),
  accountMask: z.string().trim().max(8).nullable().optional(),
  isActive: z.boolean().optional(),
});
export const statementBody = z.object({
  statementDate: isoDate,
  openingBalance: z.coerce.number().min(-1e13).max(1e13),
  closingBalance: z.coerce.number().min(-1e13).max(1e13),
  fileName: z.string().trim().max(200).nullable().optional(),
  /** Set when the previous statement's closing balance intentionally differs (e.g. a missing statement). */
  allowGap: z.boolean().default(false),
  lines: z
    .array(
      z.object({
        txnDate: isoDate,
        description: z.string().trim().min(1).max(500),
        reference: z.string().trim().max(120).nullable().optional(),
        amount: z.coerce.number().min(-1e13).max(1e13).refine((v) => v !== 0, 'Amount cannot be zero'),
      }),
    )
    .min(1)
    .max(5000),
});
export const matchBody = z.object({ journalLineIds: z.array(z.string().uuid()).min(1).max(100) });
export const excludeBody = z.object({ excluded: z.boolean() });
export const entryBody = z.object({ accountId: z.string().uuid(), memo: z.string().trim().max(500).nullable().optional(), ...segments });
export const candidatesQuery = z.object({ lineId: z.string().uuid().optional(), q: z.string().trim().max(120).optional() });
export const ruleBody = z.object({
  name: z.string().trim().min(2).max(120),
  matchText: z.string().trim().min(2).max(200),
  direction: z.enum(['any', 'in', 'out']).default('any'),
  accountId: z.string().uuid(),
  bankAccountId: z.string().uuid().nullable().optional(),
  memo: z.string().trim().max(300).nullable().optional(),
  priority: z.number().int().min(1).max(1000).default(100),
});

type BankAccount = { id: string; accountId: string; name: string; currency: string; isActive: boolean };
type Statement = { id: string; bankAccountId: string; accountId: string; statementDate: string; openingBalance: number; closingBalance: number; status: string };
type BankLine = { id: string; statementId: string; bankAccountId: string; accountId: string; txnDate: string; description: string; reference: string | null; amount: number; status: string; statementStatus: string };
type Rule = { id: string; name: string; matchText: string; direction: string; accountId: string; bankAccountId: string | null; memo: string | null };

/** GL movement on the bank account: debits raise the balance, credits lower it. */
const GL_AMOUNT = `(l.debit - l.credit)`;
const MATCH_WINDOW_DAYS = 7;

function fingerprint(line: { txnDate: string; amount: number; reference?: string | null | undefined; description: string }): string {
  const norm = `${line.txnDate}|${money(line.amount).toFixed(2)}|${(line.reference ?? '').trim().toLowerCase()}|${line.description.trim().toLowerCase().replace(/\s+/g, ' ')}`;
  return createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

function ruleFor(rules: readonly Rule[], line: { description: string; reference: string | null; amount: number; bankAccountId: string }): Rule | null {
  const text = `${line.description} ${line.reference ?? ''}`.toLowerCase();
  return (
    rules.find(
      (r) =>
        (!r.bankAccountId || r.bankAccountId === line.bankAccountId) &&
        (r.direction === 'any' || (r.direction === 'in' ? line.amount > 0 : line.amount < 0)) &&
        text.includes(r.matchText.toLowerCase()),
    ) ?? null
  );
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/**
 * Bank reconciliation. Statements are imported against a bank account that is tied to one
 * ledger account; every statement line is matched to posted journal lines on that account
 * (or booked as a new entry, or excluded as a duplicate). A statement reconciles only when
 * every line is resolved and the cleared balance equals the bank's closing balance.
 */
export class BankingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, entity: string, entityId: string | null, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, entity, entityId, entityRef: ref, action, data });
  }

  // ---- bank accounts

  async accounts(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const items = await tx.query(
        `SELECT b.id, b.name, b.bank_name AS "bankName", b.account_mask AS "accountMask", b.currency, b.is_active AS "isActive",
                b.account_id AS "accountId", a.code AS "accountCode", a.name AS "accountName",
                coalesce((SELECT sum(l.debit - l.credit) FROM fin_journal_lines l
                           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
                          WHERE l.account_id = b.account_id), 0)::float AS "bookBalance",
                r.statement_date::text AS "reconciledThrough", r.closing_balance::float AS "reconciledBalance",
                s.statement_date::text AS "lastStatementDate", s.closing_balance::float AS "lastStatementBalance",
                (SELECT count(*)::int FROM fin_bank_lines bl WHERE bl.bank_account_id = b.id AND bl.status = 'unmatched') AS "unmatchedLines",
                (SELECT count(*)::int FROM fin_journal_lines l
                   JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.reversal_of_id IS NULL
                  WHERE l.account_id = b.account_id AND NOT EXISTS (SELECT 1 FROM fin_bank_matches m WHERE m.journal_line_id = l.id)) AS "uncleared"
           FROM fin_bank_accounts b
           JOIN fin_accounts a ON a.id = b.account_id
           LEFT JOIN LATERAL (SELECT statement_date, closing_balance FROM fin_bank_statements x
                               WHERE x.bank_account_id = b.id AND x.status = 'reconciled' ORDER BY statement_date DESC LIMIT 1) r ON true
           LEFT JOIN LATERAL (SELECT statement_date, closing_balance FROM fin_bank_statements x
                               WHERE x.bank_account_id = b.id ORDER BY statement_date DESC LIMIT 1) s ON true
          WHERE b.workspace_id = $1
          ORDER BY b.is_active DESC, b.name`,
        [workspaceId],
      );
      const linkable = await tx.query(
        `SELECT a.id, a.code, a.name FROM fin_accounts a
          WHERE a.workspace_id = $1 AND a.is_active AND a.account_type = 'asset' AND a.subtype IN ('bank','cash')
            AND NOT EXISTS (SELECT 1 FROM fin_bank_accounts b WHERE b.account_id = a.id)
          ORDER BY a.code`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, items, linkable };
    });
  }

  async createAccount(actor: Actor, workspaceId: string, body: z.infer<typeof bankAccountBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      let accountId = body.accountId ?? null;
      if (body.newAccount) {
        const taken = await tx.query(`SELECT 1 FROM fin_accounts WHERE workspace_id = $1 AND lower(code) = lower($2)`, [workspaceId, body.newAccount.code]);
        if (taken.length) throw new ConflictError('FIN_ACCOUNT_CODE_TAKEN', `Account code ${body.newAccount.code} is already used`);
        accountId = randomUUID();
        await tx.query(
          `INSERT INTO fin_accounts (id, workspace_id, code, name, account_type, subtype, created_by) VALUES ($1,$2,$3,$4,'asset','bank',$5)`,
          [accountId, workspaceId, body.newAccount.code, body.newAccount.name, actor.userId],
        );
      }
      const [gl] = await tx.query<{ accountType: string; subtype: string | null; isActive: boolean }>(
        `SELECT account_type AS "accountType", subtype, is_active AS "isActive" FROM fin_accounts WHERE id = $1 AND workspace_id = $2`,
        [accountId, workspaceId],
      );
      if (!gl) throw new NotFoundError('Account', accountId ?? '');
      if (gl.accountType !== 'asset' || !['bank', 'cash'].includes(gl.subtype ?? '')) {
        throw new DomainError('FIN_NOT_BANK_ACCOUNT', 'Only asset accounts of subtype bank or cash can be reconciled');
      }
      if (!gl.isActive) throw new DomainError('FIN_INACTIVE_ACCOUNT', 'The ledger account is archived');
      const linked = await tx.query(`SELECT 1 FROM fin_bank_accounts WHERE account_id = $1`, [accountId]);
      if (linked.length) throw new ConflictError('FIN_BANK_ACCOUNT_LINKED', 'That ledger account is already linked to a bank account');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_bank_accounts (id, workspace_id, account_id, name, bank_name, account_mask, currency, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, accountId, body.name, body.bankName ?? null, body.accountMask ?? null, body.currency ?? scope.settings.baseCurrency, actor.userId],
      );
      await this.audit(tx, scope, 'fin_bank_account', id, 'created', { name: body.name, accountId }, body.name);
      return { id, accountId };
    });
  }

  async updateAccount(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof bankAccountPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const account = await this.bankAccount(tx, workspaceId, id);
      await tx.query(
        `UPDATE fin_bank_accounts SET name = coalesce($2, name),
                bank_name = CASE WHEN $3::boolean THEN $4 ELSE bank_name END,
                account_mask = CASE WHEN $5::boolean THEN $6 ELSE account_mask END,
                is_active = coalesce($7, is_active), updated_at = now()
          WHERE id = $1`,
        [id, body.name ?? null, body.bankName !== undefined, body.bankName ?? null, body.accountMask !== undefined, body.accountMask ?? null, body.isActive ?? null],
      );
      await this.audit(tx, scope, 'fin_bank_account', id, 'updated', body, account.name);
      return { id };
    });
  }

  private async bankAccount(tx: SqlExecutor, workspaceId: string, id: string): Promise<BankAccount> {
    const rows = await tx.query<BankAccount>(
      `SELECT id, account_id AS "accountId", name, currency, is_active AS "isActive" FROM fin_bank_accounts WHERE id = $1 AND workspace_id = $2`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Bank account', id);
    return row;
  }

  // ---- statements

  async statements(actor: Actor, workspaceId: string, bankAccountId: string, query: { page?: number; pageSize?: number } = {}) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const account = await this.bankAccount(tx, workspaceId, bankAccountId);
      const select = `SELECT s.id, s.statement_date::text AS "statementDate", s.opening_balance::float AS "openingBalance",
                s.closing_balance::float AS "closingBalance", s.status, s.source, s.file_name AS "fileName", s.created_at AS "createdAt",
                s.reconciled_at AS "reconciledAt", trim(concat_ws(' ', ru.first_name, ru.last_name)) AS "reconciledByName",
                count(l.id)::int AS lines,
                count(l.id) FILTER (WHERE l.status = 'unmatched')::int AS unmatched,
                count(l.id) FILTER (WHERE l.status = 'matched')::int AS matched,
                count(l.id) FILTER (WHERE l.status = 'excluded')::int AS excluded
           FROM fin_bank_statements s
           LEFT JOIN fin_bank_lines l ON l.statement_id = s.id
           LEFT JOIN core_users ru ON ru.id = s.reconciled_by
          WHERE s.bank_account_id = $1
          GROUP BY s.id, ru.first_name, ru.last_name
          ORDER BY s.statement_date DESC, s.created_at DESC`;
      if (query.page === undefined) {
        const items = await tx.query(select, [bankAccountId]);
        return { currency: account.currency || scope.settings.baseCurrency, account, items };
      }
      const page = pageFrom(query);
      const items = await tx.query(`${select} LIMIT ${page.pageSize} OFFSET ${page.offset}`, [bankAccountId]);
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM fin_bank_statements WHERE bank_account_id = $1`, [bankAccountId]);
      return { currency: account.currency || scope.settings.baseCurrency, account, ...paged(items, count?.n ?? 0, page) };
    });
  }

  async importStatement(actor: Actor, workspaceId: string, bankAccountId: string, body: z.infer<typeof statementBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const account = await this.bankAccount(tx, workspaceId, bankAccountId);
      if (!account.isActive) throw new DomainError('FIN_BANK_INACTIVE', 'This bank account is archived');
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-bank:' || $1))`, [bankAccountId]);
      const sum = money(body.lines.reduce((s, l) => s + l.amount, 0));
      const expected = money(body.closingBalance - body.openingBalance);
      if (sum !== expected) {
        throw new DomainError('FIN_STATEMENT_UNBALANCED', `Statement lines total ${sum}, but closing minus opening is ${expected}`, { sum, expected });
      }
      const outOfRange = body.lines.find((l) => l.txnDate > body.statementDate);
      if (outOfRange) throw new DomainError('FIN_STATEMENT_LINE_DATE', `A line is dated ${outOfRange.txnDate}, after the statement date ${body.statementDate}`);
      const [prev] = await tx.query<{ statementDate: string; closingBalance: number }>(
        `SELECT statement_date::text AS "statementDate", closing_balance::float AS "closingBalance"
           FROM fin_bank_statements WHERE bank_account_id = $1 ORDER BY statement_date DESC, created_at DESC LIMIT 1`,
        [bankAccountId],
      );
      if (prev && body.statementDate < prev.statementDate) {
        throw new DomainError('FIN_STATEMENT_ORDER', `A statement dated ${prev.statementDate} already exists; import statements in date order`);
      }
      if (prev && money(prev.closingBalance) !== money(body.openingBalance) && !body.allowGap) {
        throw new DomainError(
          'FIN_STATEMENT_GAP',
          `The opening balance ${money(body.openingBalance)} does not continue from the previous closing balance ${money(prev.closingBalance)}`,
          { previousClosing: money(prev.closingBalance) },
        );
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_bank_statements (id, workspace_id, bank_account_id, statement_date, opening_balance, closing_balance, file_name, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, bankAccountId, body.statementDate, money(body.openingBalance), money(body.closingBalance), body.fileName ?? null, actor.userId],
      );
      const existing = new Set(
        (await tx.query<{ fingerprint: string }>(`SELECT fingerprint FROM fin_bank_lines WHERE bank_account_id = $1`, [bankAccountId])).map((r) => r.fingerprint),
      );
      let imported = 0;
      let duplicates = 0;
      for (const [index, line] of body.lines.entries()) {
        const fp = fingerprint(line);
        const duplicate = existing.has(fp);
        existing.add(fp);
        if (duplicate) duplicates += 1;
        else imported += 1;
        await tx.query(
          `INSERT INTO fin_bank_lines (id, workspace_id, statement_id, bank_account_id, line_no, txn_date, description, reference, amount, fingerprint, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [randomUUID(), workspaceId, id, bankAccountId, index + 1, line.txnDate, line.description, line.reference ?? null, money(line.amount), fp, duplicate ? 'excluded' : 'unmatched'],
        );
      }
      await this.audit(tx, scope, 'fin_bank_statement', id, 'imported', { lines: body.lines.length, duplicates, fileName: body.fileName ?? null }, account.name);
      const matched = await this.autoMatchIn(tx, workspaceId, id, actor.userId);
      return { id, imported, duplicates, autoMatched: matched };
    });
  }

  private async statementRow(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<Statement> {
    const rows = await tx.query<Statement>(
      `SELECT s.id, s.bank_account_id AS "bankAccountId", b.account_id AS "accountId", s.statement_date::text AS "statementDate",
              s.opening_balance::float AS "openingBalance", s.closing_balance::float AS "closingBalance", s.status
         FROM fin_bank_statements s JOIN fin_bank_accounts b ON b.id = s.bank_account_id
        WHERE s.id = $1 AND s.workspace_id = $2 ${lock ? 'FOR UPDATE OF s' : ''}`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Bank statement', id);
    return row;
  }

  private async summary(tx: SqlExecutor, statement: Statement) {
    const [cleared] = await tx.query<{ amount: number }>(
      `SELECT coalesce(sum(${GL_AMOUNT}), 0)::float AS amount
         FROM fin_bank_matches m JOIN fin_bank_lines bl ON bl.id = m.bank_line_id AND bl.statement_id = $1
         JOIN fin_journal_lines l ON l.id = m.journal_line_id`,
      [statement.id],
    );
    const [book] = await tx.query<{ balance: number }>(
      `SELECT coalesce(sum(${GL_AMOUNT}), 0)::float AS balance
         FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $2
        WHERE l.account_id = $1`,
      [statement.accountId, statement.statementDate],
    );
    const outstanding = await tx.query<{ amount: number } & Record<string, unknown>>(
      `SELECT l.id, e.id AS "entryId", e.number, e.entry_date::text AS "entryDate", coalesce(l.description, e.memo) AS description,
              ${GL_AMOUNT}::float AS amount
         FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $2
        WHERE l.account_id = $1
          AND NOT EXISTS (SELECT 1 FROM fin_bank_matches m JOIN fin_bank_lines bl ON bl.id = m.bank_line_id
                           JOIN fin_bank_statements s ON s.id = bl.statement_id
                          WHERE m.journal_line_id = l.id AND s.statement_date <= $2)
        ORDER BY e.entry_date, e.number
        LIMIT 500`,
      [statement.accountId, statement.statementDate],
    );
    const counts = await tx.query<{ status: string; n: number; amount: number }>(
      `SELECT status, count(*)::int AS n, coalesce(sum(amount), 0)::float AS amount FROM fin_bank_lines WHERE statement_id = $1 GROUP BY status`,
      [statement.id],
    );
    const by = (s: string) => counts.find((c) => c.status === s) ?? { n: 0, amount: 0 };
    const clearedBalance = money(statement.openingBalance + (cleared?.amount ?? 0));
    const outstandingTotal = money(outstanding.reduce((s, o) => s + o.amount, 0));
    return {
      openingBalance: money(statement.openingBalance),
      closingBalance: money(statement.closingBalance),
      clearedAmount: money(cleared?.amount ?? 0),
      clearedBalance,
      difference: money(statement.closingBalance - clearedBalance),
      bookBalance: money(book?.balance ?? 0),
      outstandingTotal,
      adjustedBookBalance: money((book?.balance ?? 0) - outstandingTotal),
      unmatched: by('unmatched').n,
      matched: by('matched').n,
      excluded: by('excluded').n,
      excludedAmount: money(by('excluded').amount),
      outstanding,
    };
  }

  async statement(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const statement = await this.statementRow(tx, workspaceId, id);
      const account = await this.bankAccount(tx, workspaceId, statement.bankAccountId);
      const lines = await tx.query<{ id: string; status: string; amount: number; description: string; reference: string | null } & Record<string, unknown>>(
        `SELECT bl.id, bl.line_no AS "lineNo", bl.txn_date::text AS "txnDate", bl.description, bl.reference, bl.amount::float AS amount,
                bl.status, bl.matched_at AS "matchedAt",
                coalesce((SELECT json_agg(json_build_object('journalLineId', l.id, 'entryId', e.id, 'number', e.number,
                                   'entryDate', e.entry_date::text, 'amount', ${GL_AMOUNT}::float, 'sourceType', e.source_type,
                                   'description', coalesce(l.description, e.memo)) ORDER BY e.entry_date)
                            FROM fin_bank_matches m JOIN fin_journal_lines l ON l.id = m.journal_line_id
                            JOIN fin_journal_entries e ON e.id = l.entry_id
                           WHERE m.bank_line_id = bl.id), '[]'::json) AS matches
           FROM fin_bank_lines bl WHERE bl.statement_id = $1 ORDER BY bl.line_no`,
        [id],
      );
      const rules = await this.rules(tx, workspaceId);
      const items = lines.map((l) => {
        const rule = l.status === 'unmatched' ? ruleFor(rules, { ...l, bankAccountId: statement.bankAccountId }) : null;
        return { ...l, suggestedRule: rule ? { id: rule.id, name: rule.name, accountId: rule.accountId } : null };
      });
      const summary = await this.summary(tx, statement);
      const [prior] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM fin_bank_statements WHERE bank_account_id = $1 AND status = 'open' AND statement_date < $2`,
        [statement.bankAccountId, statement.statementDate],
      );
      const [later] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM fin_bank_statements WHERE bank_account_id = $1 AND status = 'reconciled' AND statement_date > $2`,
        [statement.bankAccountId, statement.statementDate],
      );
      return {
        currency: account.currency || scope.settings.baseCurrency,
        account,
        statement,
        summary,
        lines: items,
        canReconcile: statement.status === 'open' && summary.unmatched === 0 && summary.difference === 0 && (prior?.n ?? 0) === 0,
        canUnreconcile: statement.status === 'reconciled' && (later?.n ?? 0) === 0,
        openEarlierStatements: prior?.n ?? 0,
      };
    });
  }

  async deleteStatement(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const statement = await this.statementRow(tx, workspaceId, id, true);
      if (statement.status === 'reconciled') throw new DomainError('FIN_STATEMENT_RECONCILED', 'Unreconcile the statement before deleting it');
      await tx.query(`DELETE FROM fin_bank_statements WHERE id = $1`, [id]);
      await this.audit(tx, scope, 'fin_bank_statement', id, 'deleted', { statementDate: statement.statementDate });
      return { id };
    });
  }

  /** Unmatched, uncleared posted lines on the bank's ledger account, closest to the bank line first. */
  async candidates(actor: Actor, workspaceId: string, statementId: string, query: z.infer<typeof candidatesQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, F.banking);
      const statement = await this.statementRow(tx, workspaceId, statementId);
      const line = query.lineId ? await this.lineRow(tx, workspaceId, query.lineId) : null;
      if (line && line.statementId !== statementId) throw new NotFoundError('Bank line', query.lineId ?? '');
      const p = new Params([statement.accountId]);
      const where: string[] = [];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(e.number ILIKE ${t} OR e.memo ILIKE ${t} OR e.source_ref ILIKE ${t} OR l.description ILIKE ${t})`);
      }
      const anchorAmount = p.add(line?.amount ?? 0);
      const anchorDate = p.add(line?.txnDate ?? statement.statementDate);
      const rows = await tx.query(
        `SELECT l.id, e.id AS "entryId", e.number, e.entry_date::text AS "entryDate", e.source_type AS "sourceType", e.source_ref AS "sourceRef",
                coalesce(l.description, e.memo) AS description, ${GL_AMOUNT}::float AS amount
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.reversal_of_id IS NULL
          WHERE l.account_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_bank_matches m WHERE m.journal_line_id = l.id)
            ${where.length ? `AND ${where.join(' AND ')}` : ''}
          ORDER BY (${GL_AMOUNT} = ${anchorAmount}::numeric) DESC, abs(e.entry_date - ${anchorDate}::date), e.entry_date DESC
          LIMIT 100`,
        p.values,
      );
      return { items: rows };
    });
  }

  private async lineRow(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<BankLine> {
    const rows = await tx.query<BankLine>(
      `SELECT bl.id, bl.statement_id AS "statementId", bl.bank_account_id AS "bankAccountId", b.account_id AS "accountId",
              bl.txn_date::text AS "txnDate", bl.description, bl.reference, bl.amount::float AS amount, bl.status, s.status AS "statementStatus"
         FROM fin_bank_lines bl
         JOIN fin_bank_statements s ON s.id = bl.statement_id
         JOIN fin_bank_accounts b ON b.id = bl.bank_account_id
        WHERE bl.id = $1 AND bl.workspace_id = $2 ${lock ? 'FOR UPDATE OF bl' : ''}`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Bank line', id);
    return row;
  }

  private assertEditable(line: BankLine) {
    if (line.statementStatus === 'reconciled') throw new DomainError('FIN_STATEMENT_RECONCILED', 'This statement is reconciled; unreconcile it to change matches');
  }

  private async attach(tx: SqlExecutor, workspaceId: string, line: BankLine, journalLineIds: readonly string[], userId: string) {
    const ids = [...new Set(journalLineIds)];
    const rows = await tx.query<{ id: string; amount: number; matched: boolean }>(
      `SELECT l.id, ${GL_AMOUNT}::float AS amount,
              EXISTS (SELECT 1 FROM fin_bank_matches m WHERE m.journal_line_id = l.id) AS matched
         FROM fin_journal_lines l JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
        WHERE l.id = ANY($1::uuid[]) AND l.account_id = $2 AND l.workspace_id = $3
        FOR UPDATE OF l`,
      [ids, line.accountId, workspaceId],
    );
    if (rows.length !== ids.length) {
      throw new DomainError('FIN_MATCH_WRONG_ACCOUNT', 'Every journal line must be a posted line on this bank account’s ledger account');
    }
    if (rows.some((r) => r.matched)) throw new ConflictError('FIN_ALREADY_CLEARED', 'One of the journal lines is already matched to a bank transaction');
    const total = money(rows.reduce((s, r) => s + r.amount, 0));
    if (total !== money(line.amount)) {
      throw new DomainError('FIN_MATCH_AMOUNT', `Selected journal lines total ${total}; the bank line is ${money(line.amount)}`, { total, amount: money(line.amount) });
    }
    for (const r of rows) {
      await tx.query(`INSERT INTO fin_bank_matches (id, workspace_id, bank_line_id, journal_line_id) VALUES ($1,$2,$3,$4)`, [randomUUID(), workspaceId, line.id, r.id]);
    }
    await tx.query(`UPDATE fin_bank_lines SET status = 'matched', matched_by = $2, matched_at = now() WHERE id = $1`, [line.id, userId]);
  }

  async match(actor: Actor, workspaceId: string, lineId: string, body: z.infer<typeof matchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const line = await this.lineRow(tx, workspaceId, lineId, true);
      this.assertEditable(line);
      if (line.status !== 'unmatched') throw new DomainError('FIN_LINE_RESOLVED', 'This bank line is already matched or excluded');
      await this.attach(tx, workspaceId, line, body.journalLineIds, actor.userId);
      await this.audit(tx, scope, 'fin_bank_line', lineId, 'matched', { journalLineIds: body.journalLineIds });
      return { id: lineId, status: 'matched' };
    });
  }

  async unmatch(actor: Actor, workspaceId: string, lineId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const line = await this.lineRow(tx, workspaceId, lineId, true);
      this.assertEditable(line);
      if (line.status !== 'matched') throw new DomainError('FIN_LINE_NOT_MATCHED', 'This bank line is not matched');
      await tx.query(`DELETE FROM fin_bank_matches WHERE bank_line_id = $1`, [lineId]);
      await tx.query(`UPDATE fin_bank_lines SET status = 'unmatched', matched_by = NULL, matched_at = NULL WHERE id = $1`, [lineId]);
      await this.audit(tx, scope, 'fin_bank_line', lineId, 'unmatched');
      return { id: lineId, status: 'unmatched' };
    });
  }

  async exclude(actor: Actor, workspaceId: string, lineId: string, body: z.infer<typeof excludeBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const line = await this.lineRow(tx, workspaceId, lineId, true);
      this.assertEditable(line);
      if (line.status === 'matched') throw new DomainError('FIN_LINE_RESOLVED', 'Unmatch the line before excluding it');
      const status = body.excluded ? 'excluded' : 'unmatched';
      await tx.query(`UPDATE fin_bank_lines SET status = $2, matched_by = $3, matched_at = CASE WHEN $2 = 'excluded' THEN now() END WHERE id = $1`, [lineId, status, body.excluded ? actor.userId : null]);
      await this.audit(tx, scope, 'fin_bank_line', lineId, body.excluded ? 'excluded' : 'included');
      return { id: lineId, status };
    });
  }

  /** Books a bank-only transaction (fee, interest, transfer) as a posted entry and clears the line against it. */
  async createEntry(actor: Actor, workspaceId: string, lineId: string, body: z.infer<typeof entryBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const line = await this.lineRow(tx, workspaceId, lineId, true);
      this.assertEditable(line);
      if (line.status !== 'unmatched') throw new DomainError('FIN_LINE_RESOLVED', 'This bank line is already matched or excluded');
      const created = await this.bookLine(tx, scope, line, body.accountId, body.memo ?? null, body, actor.userId);
      await this.audit(tx, scope, 'fin_bank_line', lineId, 'booked', { entryId: created.id, accountId: body.accountId }, created.number);
      return created;
    });
  }

  private async bookLine(
    tx: SqlExecutor,
    scope: FinanceScope,
    line: BankLine,
    accountId: string,
    memo: string | null,
    seg: { departmentId?: string | null | undefined; locationId?: string | null | undefined; projectId?: string | null | undefined; classId?: string | null | undefined },
    userId: string,
  ) {
    if (accountId === line.accountId) throw new DomainError('FIN_SAME_ACCOUNT', 'Choose the offsetting account, not the bank account itself');
    const [booked] = await tx.query<{ number: string }>(
      `SELECT number FROM fin_journal_entries WHERE workspace_id = $1 AND source_type = $2 AND source_id = $3`,
      [scope.workspaceId, SOURCE_TYPES.bankLine, line.id],
    );
    if (booked) throw new ConflictError('FIN_LINE_BOOKED', `This bank line was already booked as ${booked.number}; match it to that entry instead`);
    const amount = Math.abs(money(line.amount));
    const inflow = line.amount > 0;
    const segs = { departmentId: seg.departmentId ?? null, locationId: seg.locationId ?? null, projectId: seg.projectId ?? null, classId: seg.classId ?? null };
    const created = await createJournal(tx, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      entryDate: openDate(line.txnDate, scope.settings.lockDate),
      memo: memo?.trim() || line.description,
      currency: scope.settings.baseCurrency,
      lines: [
        { accountId: line.accountId, debit: inflow ? amount : 0, credit: inflow ? 0 : amount, description: line.description },
        { accountId, debit: inflow ? 0 : amount, credit: inflow ? amount : 0, description: line.description, ...segs },
      ],
      status: 'posted',
      userId,
      sourceType: SOURCE_TYPES.bankLine,
      sourceId: line.id,
      sourceRef: line.reference ?? null,
    });
    const [gl] = await tx.query<{ id: string }>(`SELECT id FROM fin_journal_lines WHERE entry_id = $1 AND line_no = 1`, [created.id]);
    if (!gl) throw new DomainError('FIN_ENTRY_MISSING', 'The bank entry could not be created');
    await this.attach(tx, scope.workspaceId, line, [gl.id], userId);
    return created;
  }

  async autoMatch(actor: Actor, workspaceId: string, statementId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const statement = await this.statementRow(tx, workspaceId, statementId, true);
      if (statement.status === 'reconciled') throw new DomainError('FIN_STATEMENT_RECONCILED', 'This statement is already reconciled');
      const matched = await this.autoMatchIn(tx, workspaceId, statementId, actor.userId);
      await this.audit(tx, scope, 'fin_bank_statement', statementId, 'auto_matched', { matched });
      return { matched };
    });
  }

  /**
   * One-to-one matching on exact amount within a week of the bank date. A journal number or
   * reference that appears in the bank description wins ties; each journal line is used once.
   */
  private async autoMatchIn(tx: SqlExecutor, workspaceId: string, statementId: string, userId: string): Promise<number> {
    const statement = await this.statementRow(tx, workspaceId, statementId);
    const lines = await tx.query<{ id: string; txnDate: string; description: string; reference: string | null; amount: number }>(
      `SELECT id, txn_date::text AS "txnDate", description, reference, amount::float AS amount
         FROM fin_bank_lines WHERE statement_id = $1 AND status = 'unmatched' ORDER BY txn_date, line_no`,
      [statementId],
    );
    if (!lines.length) return 0;
    const from = addDaysIso(lines[0]!.txnDate, -MATCH_WINDOW_DAYS);
    const to = addDaysIso(lines[lines.length - 1]!.txnDate, MATCH_WINDOW_DAYS);
    const pool = await tx.query<{ id: string; entryDate: string; amount: number; number: string; sourceRef: string | null; memo: string | null }>(
      `SELECT l.id, e.entry_date::text AS "entryDate", ${GL_AMOUNT}::float AS amount, e.number, e.source_ref AS "sourceRef", coalesce(l.description, e.memo) AS memo
         FROM fin_journal_lines l
         JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.reversal_of_id IS NULL
        WHERE l.account_id = $1 AND e.entry_date BETWEEN $2 AND $3
          AND NOT EXISTS (SELECT 1 FROM fin_bank_matches m WHERE m.journal_line_id = l.id)`,
      [statement.accountId, from, to],
    );
    const used = new Set<string>();
    let matched = 0;
    for (const line of lines) {
      const text = `${line.description} ${line.reference ?? ''}`.toLowerCase();
      let best: { id: string; score: number } | null = null;
      for (const c of pool) {
        if (used.has(c.id) || money(c.amount) !== money(line.amount)) continue;
        const days = daysBetween(c.entryDate, line.txnDate);
        if (days > MATCH_WINDOW_DAYS) continue;
        const refHit = [c.number, c.sourceRef].some((r) => r && r.length >= 3 && text.includes(r.toLowerCase()))
          || (!!line.reference && line.reference.length >= 3 && (c.memo ?? '').toLowerCase().includes(line.reference.toLowerCase()));
        const score = days - (refHit ? 100 : 0);
        if (!best || score < best.score) best = { id: c.id, score };
      }
      if (!best) continue;
      used.add(best.id);
      await tx.query(`INSERT INTO fin_bank_matches (id, workspace_id, bank_line_id, journal_line_id) VALUES ($1,$2,$3,$4)`, [randomUUID(), workspaceId, line.id, best.id]);
      await tx.query(`UPDATE fin_bank_lines SET status = 'matched', matched_by = $2, matched_at = now() WHERE id = $1`, [line.id, userId]);
      matched += 1;
    }
    return matched;
  }

  /** Books every unmatched line that a bank rule recognises. */
  async applyRules(actor: Actor, workspaceId: string, statementId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const statement = await this.statementRow(tx, workspaceId, statementId, true);
      if (statement.status === 'reconciled') throw new DomainError('FIN_STATEMENT_RECONCILED', 'This statement is already reconciled');
      const rules = await this.rules(tx, workspaceId);
      const ids = await tx.query<{ id: string }>(`SELECT id FROM fin_bank_lines WHERE statement_id = $1 AND status = 'unmatched' ORDER BY line_no`, [statementId]);
      let booked = 0;
      for (const { id } of ids) {
        const line = await this.lineRow(tx, workspaceId, id, true);
        const rule = ruleFor(rules, line);
        if (!rule) continue;
        await this.bookLine(tx, scope, line, rule.accountId, rule.memo, {}, actor.userId);
        booked += 1;
      }
      await this.audit(tx, scope, 'fin_bank_statement', statementId, 'rules_applied', { booked });
      return { booked };
    });
  }

  async reconcile(actor: Actor, workspaceId: string, statementId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-bank:' || $1))`, [statementId]);
      const statement = await this.statementRow(tx, workspaceId, statementId, true);
      if (statement.status === 'reconciled') throw new DomainError('FIN_STATEMENT_RECONCILED', 'This statement is already reconciled');
      const [prior] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM fin_bank_statements WHERE bank_account_id = $1 AND status = 'open' AND statement_date < $2`,
        [statement.bankAccountId, statement.statementDate],
      );
      if (prior?.n) throw new DomainError('FIN_RECONCILE_ORDER', 'Reconcile the earlier statements of this account first');
      const summary = await this.summary(tx, statement);
      if (summary.unmatched) throw new DomainError('FIN_RECONCILE_UNMATCHED', `${summary.unmatched} statement line(s) are not matched, booked or excluded`);
      if (summary.difference !== 0) {
        throw new DomainError('FIN_RECONCILE_DIFFERENCE', `The cleared balance ${summary.clearedBalance} is ${summary.difference} away from the statement closing balance`, { difference: summary.difference });
      }
      await tx.query(`UPDATE fin_bank_statements SET status = 'reconciled', reconciled_by = $2, reconciled_at = now() WHERE id = $1`, [statementId, actor.userId]);
      await this.audit(tx, scope, 'fin_bank_statement', statementId, 'reconciled', { closingBalance: summary.closingBalance, outstanding: summary.outstandingTotal });
      return { id: statementId, status: 'reconciled' };
    });
  }

  async unreconcile(actor: Actor, workspaceId: string, statementId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const statement = await this.statementRow(tx, workspaceId, statementId, true);
      if (statement.status !== 'reconciled') throw new DomainError('FIN_STATEMENT_OPEN', 'This statement is not reconciled');
      const later = await tx.query(
        `SELECT 1 FROM fin_bank_statements WHERE bank_account_id = $1 AND status = 'reconciled' AND statement_date > $2 LIMIT 1`,
        [statement.bankAccountId, statement.statementDate],
      );
      if (later.length) throw new DomainError('FIN_UNRECONCILE_ORDER', 'Unreconcile the later statements first');
      await tx.query(`UPDATE fin_bank_statements SET status = 'open', reconciled_by = NULL, reconciled_at = NULL WHERE id = $1`, [statementId]);
      await this.audit(tx, scope, 'fin_bank_statement', statementId, 'unreconciled');
      return { id: statementId, status: 'open' };
    });
  }

  // ---- rules

  private rules(tx: SqlExecutor, workspaceId: string) {
    return tx.query<Rule>(
      `SELECT id, name, match_text AS "matchText", direction, account_id AS "accountId", bank_account_id AS "bankAccountId", memo
         FROM fin_bank_rules WHERE workspace_id = $1 AND is_active ORDER BY priority, created_at`,
      [workspaceId],
    );
  }

  async listRules(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, F.banking);
      const items = await tx.query(
        `SELECT r.id, r.name, r.match_text AS "matchText", r.direction, r.account_id AS "accountId", a.code AS "accountCode", a.name AS "accountName",
                r.bank_account_id AS "bankAccountId", b.name AS "bankAccountName", r.memo, r.priority, r.is_active AS "isActive"
           FROM fin_bank_rules r JOIN fin_accounts a ON a.id = r.account_id
           LEFT JOIN fin_bank_accounts b ON b.id = r.bank_account_id
          WHERE r.workspace_id = $1 ORDER BY r.priority, r.created_at`,
        [workspaceId],
      );
      return { items };
    });
  }

  async createRule(actor: Actor, workspaceId: string, body: z.infer<typeof ruleBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const [gl] = await tx.query<{ isActive: boolean }>(`SELECT is_active AS "isActive" FROM fin_accounts WHERE id = $1 AND workspace_id = $2`, [body.accountId, workspaceId]);
      if (!gl) throw new NotFoundError('Account', body.accountId);
      if (!gl.isActive) throw new DomainError('FIN_INACTIVE_ACCOUNT', 'The account is archived');
      if (body.bankAccountId) await this.bankAccount(tx, workspaceId, body.bankAccountId);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_bank_rules (id, workspace_id, bank_account_id, name, match_text, direction, account_id, memo, priority, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, body.bankAccountId ?? null, body.name, body.matchText, body.direction, body.accountId, body.memo ?? null, body.priority, actor.userId],
      );
      await this.audit(tx, scope, 'fin_bank_rule', id, 'created', { name: body.name }, body.name);
      return { id };
    });
  }

  async deleteRule(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.banking);
      const rows = await tx.query(`DELETE FROM fin_bank_rules WHERE id = $1 AND workspace_id = $2 RETURNING id`, [id, workspaceId]);
      if (!rows.length) throw new NotFoundError('Bank rule', id);
      await this.audit(tx, scope, 'fin_bank_rule', id, 'deleted');
      return { id };
    });
  }

  /**
   * Posts newly ingested feed transactions onto an open feed statement, skipping
   * fingerprints already seen on the account, then auto-matches the ledger.
   */
  async ingestFeedLines(
    workspaceId: string,
    bankAccountId: string,
    userId: string,
    lines: readonly { feedTxnId: string; txnDate: string; description: string; reference: string | null; amount: number }[],
    statementDate: string,
  ) {
    if (!lines.length) return { statementId: null as string | null, imported: 0, autoMatched: 0 };
    return this.sql.run(async (tx) => {
      const account = await this.bankAccount(tx, workspaceId, bankAccountId);
      if (!account.isActive) throw new DomainError('FIN_BANK_INACTIVE', 'This bank account is archived');
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('fin-bank:' || $1))`, [bankAccountId]);
      const [open] = await tx.query<{ id: string; openingBalance: number; statementDate: string }>(
        `SELECT id, opening_balance::float AS "openingBalance", statement_date::text AS "statementDate"
           FROM fin_bank_statements WHERE bank_account_id = $1 AND status = 'open' AND source = 'feed'
           ORDER BY statement_date DESC, created_at DESC LIMIT 1 FOR UPDATE`,
        [bankAccountId],
      );
      let statementId = open?.id ?? null;
      let opening = open?.openingBalance ?? 0;
      if (!statementId) {
        const [prev] = await tx.query<{ closing: number; statementDate: string }>(
          `SELECT closing_balance::float AS closing, statement_date::text AS "statementDate"
             FROM fin_bank_statements WHERE bank_account_id = $1 ORDER BY statement_date DESC, created_at DESC LIMIT 1`,
          [bankAccountId],
        );
        opening = prev?.closing ?? 0;
        const date = prev && statementDate < prev.statementDate ? prev.statementDate : statementDate;
        statementId = randomUUID();
        await tx.query(
          `INSERT INTO fin_bank_statements (id, workspace_id, bank_account_id, statement_date, opening_balance, closing_balance, status, file_name, source, created_by)
           VALUES ($1,$2,$3,$4,$5,$5,'open',$6,'feed',$7)`,
          [statementId, workspaceId, bankAccountId, date, money(opening), 'Bank feed', userId],
        );
      }
      const existing = new Set(
        (await tx.query<{ fingerprint: string }>(`SELECT fingerprint FROM fin_bank_lines WHERE bank_account_id = $1`, [bankAccountId])).map((r) => r.fingerprint),
      );
      const [maxLine] = await tx.query<{ n: number }>(`SELECT coalesce(max(line_no),0)::int AS n FROM fin_bank_lines WHERE statement_id = $1`, [statementId]);
      let lineNo = maxLine?.n ?? 0;
      let imported = 0;
      for (const line of lines) {
        if (!line.amount) continue;
        const fp = fingerprint({ ...line, reference: line.reference ?? line.feedTxnId });
        if (existing.has(fp)) {
          await tx.query(`UPDATE fin_bank_feed_txns SET statement_line_id = statement_line_id WHERE id = $1`, [line.feedTxnId]);
          continue;
        }
        existing.add(fp);
        lineNo += 1;
        const lineId = randomUUID();
        await tx.query(
          `INSERT INTO fin_bank_lines (id, workspace_id, statement_id, bank_account_id, line_no, txn_date, description, reference, amount, fingerprint, status, feed_txn_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'unmatched',$11)`,
          [lineId, workspaceId, statementId, bankAccountId, lineNo, line.txnDate, line.description, line.reference, money(line.amount), fp, line.feedTxnId],
        );
        await tx.query(`UPDATE fin_bank_feed_txns SET statement_line_id = $2 WHERE id = $1`, [line.feedTxnId, lineId]);
        imported += 1;
      }
      const [sum] = await tx.query<{ amount: number }>(`SELECT coalesce(sum(amount),0)::float AS amount FROM fin_bank_lines WHERE statement_id = $1`, [statementId]);
      const maxDate = lines.reduce((d, l) => (l.txnDate > d ? l.txnDate : d), open?.statementDate ?? statementDate);
      await tx.query(`UPDATE fin_bank_statements SET closing_balance = $2, statement_date = GREATEST(statement_date, $3::date) WHERE id = $1`, [
        statementId,
        money(opening + (sum?.amount ?? 0)),
        maxDate,
      ]);
      const autoMatched = await this.autoMatchIn(tx, workspaceId, statementId, userId);
      return { statementId, imported, autoMatched };
    });
  }
}
