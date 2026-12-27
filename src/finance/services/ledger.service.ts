import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { pageFields, queryText, requestedPage, type ListQuery } from '../../http/list-page.js';
import { audit, contains, type Page, pageFrom, paged, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type FinanceAccess, type FinanceScope, loadFinanceSettings } from '../access.js';
import { ACCOUNT_TYPES, FINANCE_SLUGS as F, REVERSIBLE_SOURCES } from '../common.js';
import { convertLines, requireRate } from '../fx.js';
import { assertAccountCurrencies, assertAccounts, assertBudgetControl, assertOpenPeriod, createJournal, type JournalLineInput, reverseJournal, validateLines, writeLines } from '../journal.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const accountBody = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(120),
  accountType: z.enum(ACCOUNT_TYPES as [string, ...string[]]),
  subtype: z.string().trim().max(40).nullable().optional(),
  parentId: z.string().uuid().nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code').transform((v) => v.toUpperCase()).nullable().optional(),
});
export const accountPatch = accountBody.partial().extend({ isActive: z.boolean().optional() });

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
export const journalBody = z.object({
  entryDate: isoDate,
  memo: z.string().trim().max(1000).nullable().optional(),
  lines: z.array(lineBody).min(2).max(200),
  post: z.boolean().default(false),
  /** Transaction currency; amounts on the lines are in this currency and converted to base. */
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code').transform((v) => v.toUpperCase()).nullable().optional(),
  exchangeRate: z.coerce.number().positive().max(1e9).nullable().optional(),
});
export const journalPatch = journalBody.omit({ post: true }).partial();
export const journalListQuery = z.object({
  status: z.enum(['draft', 'posted', 'reversed']).optional(),
  source: z.string().trim().max(40).optional(),
  accountId: z.string().uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const settingsPatch = z.object({
  baseCurrency: z.string().trim().length(3).transform((v) => v.toUpperCase()).optional(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  lockDate: isoDate.nullable().optional(),
  autoPost: z.boolean().optional(),
});

type AccountRow = {
  id: string;
  code: string;
  name: string;
  accountType: string;
  subtype: string | null;
  systemKey: string | null;
  parentId: string | null;
  description: string | null;
  isActive: boolean;
  debit: number;
  credit: number;
  balance: number;
  entryCount: number;
  currency: string | null;
  txnBalance: number | null;
};

export class LedgerService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  private audit(tx: SqlExecutor, scope: FinanceScope, entity: string, entityId: string | null, action: string, data: Record<string, unknown> = {}, ref: string | null = null) {
    return audit(tx, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      actor: scope.auditActor,
      entity,
      entityId,
      entityRef: ref,
      action,
      data,
    });
  }

  // ---- accounts

  async accounts(actor: Actor, workspaceId: string, includeArchived: boolean, query: ListQuery = {}) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.accounts);
      const page = requestedPage(query);
      const q = queryText(query.q ?? query.search);
      const params: unknown[] = [workspaceId, includeArchived];
      let filter = `a.workspace_id = $1 AND ($2::boolean OR a.is_active)`;
      if (q) {
        params.push(`%${q}%`);
        filter += ` AND (a.code ILIKE $${params.length} OR a.name ILIKE $${params.length})`;
      }
      const from = `FROM fin_accounts a
           LEFT JOIN fin_journal_lines l ON l.account_id = a.id
            AND EXISTS (SELECT 1 FROM fin_journal_entries e WHERE e.id = l.entry_id AND e.status <> 'draft')
          WHERE ${filter}`;
      const summaryRows = await tx.query<{ accountType: string; balance: number; count: number }>(
        `SELECT a.account_type AS "accountType",
                coalesce(sum(CASE WHEN a.account_type IN ('asset','expense') THEN coalesce(l.debit - l.credit, 0)
                                  ELSE coalesce(l.credit - l.debit, 0) END), 0)::float AS balance,
                count(DISTINCT a.id)::int AS count
           ${from}
          GROUP BY a.account_type`,
        params,
      );
      const total = summaryRows.reduce((sum, row) => sum + row.count, 0);
      const balances = Object.fromEntries(summaryRows.map((row) => [row.accountType, row.balance]));
      let limit = '';
      if (page) {
        params.push(page.pageSize, page.offset);
        limit = ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
      }
      const rows = await tx.query<AccountRow>(
        `SELECT a.id, a.code, a.name, a.account_type AS "accountType", a.subtype, a.system_key AS "systemKey",
                a.parent_id AS "parentId", a.description, a.is_active AS "isActive",
                coalesce(sum(l.debit), 0)::float AS debit, coalesce(sum(l.credit), 0)::float AS credit,
                (CASE WHEN a.account_type IN ('asset','expense') THEN coalesce(sum(l.debit - l.credit), 0)
                      ELSE coalesce(sum(l.credit - l.debit), 0) END)::float AS balance,
                count(DISTINCT l.entry_id)::int AS "entryCount", a.currency,
                CASE WHEN a.currency IS NULL THEN NULL
                     WHEN a.account_type IN ('asset','expense') THEN coalesce(sum(coalesce(l.txn_debit, 0) - coalesce(l.txn_credit, 0)), 0)
                     ELSE coalesce(sum(coalesce(l.txn_credit, 0) - coalesce(l.txn_debit, 0)), 0) END::float AS "txnBalance"
           ${from}
          GROUP BY a.id ORDER BY a.code${limit}`,
        params,
      );
      return { currency: scope.settings.baseCurrency, items: rows, balances, ...pageFields(total, page) };
    });
  }

  async createAccount(actor: Actor, workspaceId: string, body: z.infer<typeof accountBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.accounts);
      await this.assertCodeFree(tx, workspaceId, body.code, null);
      if (body.parentId) await this.account(tx, workspaceId, body.parentId);
      const currency = body.currency && body.currency !== scope.settings.baseCurrency ? body.currency : null;
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_accounts (id, workspace_id, code, name, account_type, subtype, parent_id, description, created_by, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, workspaceId, body.code, body.name, body.accountType, body.subtype ?? null, body.parentId ?? null, body.description ?? null, actor.userId, currency],
      );
      await this.audit(tx, scope, 'fin_account', id, 'created', { code: body.code, name: body.name }, body.code);
      return { id };
    });
  }

  async updateAccount(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof accountPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.accounts);
      const current = await this.account(tx, workspaceId, id);
      if (body.code !== undefined) await this.assertCodeFree(tx, workspaceId, body.code, id);
      if (body.parentId === id) throw new DomainError('FIN_PARENT_SELF', 'An account cannot be its own parent');
      if (current.systemKey && body.accountType && body.accountType !== current.accountType) {
        throw new DomainError('FIN_SYSTEM_ACCOUNT', 'The type of a system account cannot change');
      }
      if (current.systemKey && body.isActive === false) {
        throw new DomainError('FIN_SYSTEM_ACCOUNT', 'System accounts are used by automatic postings and cannot be archived');
      }
      if (body.accountType && body.accountType !== current.accountType && current.entryCount > 0) {
        throw new DomainError('FIN_ACCOUNT_IN_USE', 'This account already has postings; create a new account instead of changing its type');
      }
      const currency = body.currency === undefined ? undefined : body.currency && body.currency !== scope.settings.baseCurrency ? body.currency : null;
      if (currency !== undefined && currency !== current.currency) {
        if (current.systemKey) throw new DomainError('FIN_SYSTEM_ACCOUNT', 'System accounts are kept in the base currency');
        if (current.entryCount > 0) throw new DomainError('FIN_ACCOUNT_IN_USE', 'This account already has postings; its currency cannot change');
      }
      await tx.query(
        `UPDATE fin_accounts SET
           code = coalesce($3, code), name = coalesce($4, name), account_type = coalesce($5, account_type),
           subtype = CASE WHEN $6::boolean THEN $7 ELSE subtype END,
           parent_id = CASE WHEN $8::boolean THEN $9::uuid ELSE parent_id END,
           description = CASE WHEN $10::boolean THEN $11 ELSE description END,
           is_active = coalesce($12, is_active),
           currency = CASE WHEN $13::boolean THEN $14 ELSE currency END, updated_at = now()
         WHERE id = $1 AND workspace_id = $2`,
        [
          id, workspaceId, body.code ?? null, body.name ?? null, body.accountType ?? null,
          body.subtype !== undefined, body.subtype ?? null, body.parentId !== undefined, body.parentId ?? null,
          body.description !== undefined, body.description ?? null, body.isActive ?? null,
          currency !== undefined, currency ?? null,
        ],
      );
      await this.audit(tx, scope, 'fin_account', id, 'updated', body, current.code);
      return { id };
    });
  }

  private async account(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ code: string; accountType: string; systemKey: string | null; entryCount: number; currency: string | null }>(
      `SELECT a.code, a.account_type AS "accountType", a.system_key AS "systemKey", a.currency,
              (SELECT count(*)::int FROM fin_journal_lines l WHERE l.account_id = a.id) AS "entryCount"
         FROM fin_accounts a WHERE a.id = $1 AND a.workspace_id = $2`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Account', id);
    return row;
  }

  private async assertCodeFree(tx: SqlExecutor, workspaceId: string, code: string, exceptId: string | null) {
    const rows = await tx.query(
      `SELECT 1 FROM fin_accounts WHERE workspace_id = $1 AND lower(code) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, code, exceptId],
    );
    if (rows.length) throw new ConflictError('FIN_ACCOUNT_CODE_TAKEN', `Account code ${code} is already used`);
  }

  // ---- journals

  async journals(actor: Actor, workspaceId: string, query: z.infer<typeof journalListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const page: Page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['e.workspace_id = $1'];
      if (query.status) where.push(`e.status = ${p.add(query.status)}`);
      if (query.source) where.push(`e.source_type = ${p.add(query.source)}`);
      if (query.from) where.push(`e.entry_date >= ${p.add(query.from)}`);
      if (query.to) where.push(`e.entry_date <= ${p.add(query.to)}`);
      if (query.accountId) where.push(`EXISTS (SELECT 1 FROM fin_journal_lines x WHERE x.entry_id = e.id AND x.account_id = ${p.add(query.accountId)})`);
      if (query.q) {
        const term = p.add(contains(query.q));
        where.push(`(e.number ILIKE ${term} OR e.memo ILIKE ${term} OR e.source_ref ILIKE ${term})`);
      }
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM fin_journal_entries e WHERE ${clause}`, p.values);
      const items = await tx.query(
        `SELECT e.id, e.number, e.entry_date::text AS "entryDate", e.memo, e.status, e.source_type AS "sourceType",
                e.source_ref AS "sourceRef", e.total::float AS total, e.currency, e.created_at AS "createdAt",
                e.txn_currency AS "txnCurrency", e.exchange_rate::float AS "exchangeRate",
                (SELECT string_agg(DISTINCT a.name, ', ') FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id WHERE l.entry_id = e.id) AS accounts
           FROM fin_journal_entries e WHERE ${clause}
          ORDER BY e.entry_date DESC, e.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return { currency: scope.settings.baseCurrency, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async journal(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, F.ledger);
      return this.loadJournal(tx, workspaceId, id);
    });
  }

  private async loadJournal(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<Record<string, unknown> & { sourceType: string }>(
      `SELECT e.id, e.number, e.entry_date::text AS "entryDate", e.memo, e.status, e.source_type AS "sourceType",
              e.source_id AS "sourceId", e.source_ref AS "sourceRef", e.reversal_of_id AS "reversalOfId",
              (SELECT r.id FROM fin_journal_entries r WHERE r.reversal_of_id = e.id LIMIT 1) AS "reversedById",
              e.total::float AS total, e.currency, e.created_at AS "createdAt", e.posted_at AS "postedAt",
              e.txn_currency AS "txnCurrency", e.exchange_rate::float AS "exchangeRate",
              trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName",
              trim(concat_ws(' ', pu.first_name, pu.last_name)) AS "postedByName"
         FROM fin_journal_entries e
         LEFT JOIN core_users cu ON cu.id = e.created_by
         LEFT JOIN core_users pu ON pu.id = e.posted_by
        WHERE e.id = $1 AND e.workspace_id = $2`,
      [id, workspaceId],
    );
    const entry = rows[0];
    if (!entry) throw new NotFoundError('Journal entry', id);
    const lines = await tx.query(
      `SELECT l.id, l.line_no AS "lineNo", l.account_id AS "accountId", a.code AS "accountCode", a.name AS "accountName",
              a.account_type AS "accountType", l.description, l.debit::float AS debit, l.credit::float AS credit,
              l.department_id AS "departmentId", dep.name AS "departmentName", l.location_id AS "locationId", loc.name AS "locationName",
              l.project_id AS "projectId", prj.name AS "projectName", l.class_id AS "classId", cls.name AS "className",
              l.txn_debit::float AS "txnDebit", l.txn_credit::float AS "txnCredit", a.currency AS "accountCurrency",
              l.counterparty_workspace_id AS "counterpartyWorkspaceId", cw.name AS "counterpartyName"
         FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id
         LEFT JOIN core_workspaces cw ON cw.id = l.counterparty_workspace_id
         LEFT JOIN cfg_options dep ON dep.id = l.department_id
         LEFT JOIN peo_locations loc ON loc.id = l.location_id
         LEFT JOIN prj_projects prj ON prj.id = l.project_id
         LEFT JOIN fin_classes cls ON cls.id = l.class_id
        WHERE l.entry_id = $1 ORDER BY l.line_no`,
      [id],
    );
    return { ...entry, lines };
  }

  async createJournal(actor: Actor, workspaceId: string, body: z.infer<typeof journalBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      if (body.post) {
        if (!scope.privileged && scope.level < AccessLevel.UPDATE) {
          throw new AuthorizationError('FIN_FORBIDDEN', 'You can save drafts, but posting needs edit access to the ledger');
        }
        assertOpenPeriod(body.entryDate, scope.settings.lockDate);
      }
      const fx = await this.convert(tx, scope, body.entryDate, body.currency ?? null, body.exchangeRate ?? null, body.lines);
      const total = validateLines(fx.lines).total;
      if (body.post) await assertBudgetControl(tx, workspaceId, fx.lines);
      const hold = body.post ? await this.holdForApproval(tx, workspaceId, total) : false;
      const created = await createJournal(tx, {
        organizationId: scope.organizationId,
        workspaceId,
        entryDate: body.entryDate,
        memo: body.memo ?? null,
        currency: scope.settings.baseCurrency,
        lines: fx.lines,
        status: body.post && !hold ? 'posted' : 'draft',
        userId: actor.userId,
        txnCurrency: fx.currency,
        exchangeRate: fx.rate,
      });
      if (hold) await this.queueApproval(tx, workspaceId, created.id, actor.userId);
      await this.audit(tx, scope, 'fin_journal', created.id, hold ? 'submitted' : body.post ? 'posted' : 'created', {}, created.number);
      return { ...created, pendingApproval: hold };
    });
  }

  async updateJournal(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof journalPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const entry = await this.lockDraft(tx, workspaceId, id);
      const fxChange = body.currency !== undefined || body.exchangeRate !== undefined;
      if (fxChange && !body.lines) throw new DomainError('FIN_LINES_REQUIRED', 'Send the lines again when changing the currency or rate');
      let total: number | null = null;
      let fx: { currency: string | null; rate: number | null } = { currency: entry.txnCurrency, rate: entry.exchangeRate };
      if (body.lines) {
        const currency = body.currency !== undefined ? body.currency : entry.txnCurrency;
        const rate = body.exchangeRate !== undefined ? body.exchangeRate : body.currency !== undefined ? null : entry.exchangeRate;
        const converted = await this.convert(tx, scope, body.entryDate ?? entry.entryDate, currency, rate, body.lines);
        fx = converted;
        const checked = validateLines(converted.lines);
        total = checked.total;
        await assertAccounts(tx, workspaceId, checked.lines);
        await assertAccountCurrencies(tx, workspaceId, checked.lines, scope.settings.baseCurrency, converted.currency);
        await writeLines(tx, id, workspaceId, checked.lines);
      }
      await tx.query(
        `UPDATE fin_journal_entries SET entry_date = coalesce($3, entry_date),
                memo = CASE WHEN $4::boolean THEN $5 ELSE memo END, total = coalesce($6, total),
                txn_currency = $7, exchange_rate = $8, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, body.entryDate ?? null, body.memo !== undefined, body.memo?.trim() || null, total, fx.currency, fx.rate],
      );
      await this.audit(tx, scope, 'fin_journal', id, 'updated', {}, entry.number);
      return { id };
    });
  }

  async deleteJournal(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const entry = await this.lockDraft(tx, workspaceId, id);
      await tx.query(`DELETE FROM fin_journal_entries WHERE id = $1`, [id]);
      await this.audit(tx, scope, 'fin_journal', id, 'deleted', {}, entry.number);
      return { id };
    });
  }

  async postJournal(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const entry = await this.lockDraft(tx, workspaceId, id);
      assertOpenPeriod(entry.entryDate, scope.settings.lockDate);
      const lines = await tx.query<{ accountId: string; debit: number; credit: number }>(
        `SELECT account_id AS "accountId", debit::float AS debit, credit::float AS credit FROM fin_journal_lines WHERE entry_id = $1`,
        [id],
      );
      const checked = validateLines(lines);
      await assertAccounts(tx, workspaceId, lines);
      await assertBudgetControl(tx, workspaceId, lines);
      if (await this.holdForApproval(tx, workspaceId, checked.total)) {
        const approval = await tx.query<{ status: string }>(`SELECT status FROM fin_journal_approvals WHERE journal_id = $1`, [id]);
        if (approval[0]?.status !== 'approved') {
          await this.queueApproval(tx, workspaceId, id, actor.userId);
          await this.audit(tx, scope, 'fin_journal', id, 'submitted', {}, entry.number);
          return { id, pendingApproval: true };
        }
      }
      await tx.query(
        `UPDATE fin_journal_entries SET status = 'posted', posted_by = $2, posted_at = now(), updated_at = now() WHERE id = $1`,
        [id, actor.userId],
      );
      await this.audit(tx, scope, 'fin_journal', id, 'posted', {}, entry.number);
      return { id, pendingApproval: false };
    });
  }

  async reverse(actor: Actor, workspaceId: string, id: string, body: { entryDate?: string | undefined; memo?: string | null | undefined }) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      const rows = await tx.query<{ sourceType: string; number: string }>(
        `SELECT source_type AS "sourceType", number FROM fin_journal_entries WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
      );
      const entry = rows[0];
      if (!entry) throw new NotFoundError('Journal entry', id);
      if (!REVERSIBLE_SOURCES.includes(entry.sourceType)) {
        throw new DomainError('FIN_SYSTEM_ENTRY', 'This entry was posted from another module; cancel or void the source document instead');
      }
      const date = body.entryDate ?? todayIso();
      assertOpenPeriod(date, scope.settings.lockDate);
      const reversal = await reverseJournal(tx, workspaceId, id, date, actor.userId, body.memo ?? null);
      await this.audit(tx, scope, 'fin_journal', id, 'reversed', { reversalId: reversal.id }, entry.number);
      return reversal;
    });
  }

  /** Converts transaction-currency lines to base at the given rate, or the organization's spot rate for the date. */
  private async convert(
    tx: SqlExecutor,
    scope: FinanceScope,
    entryDate: string,
    currency: string | null,
    rate: number | null,
    lines: readonly JournalLineInput[],
  ): Promise<{ currency: string | null; rate: number | null; lines: JournalLineInput[] }> {
    if (!currency || currency.toUpperCase() === scope.settings.baseCurrency) return { currency: null, rate: null, lines: [...lines] };
    const used = rate ?? (await requireRate(tx, scope.organizationId, currency, scope.settings.baseCurrency, entryDate)).rate;
    return { currency: currency.toUpperCase(), rate: used, lines: convertLines(lines, used) };
  }

  private async holdForApproval(tx: SqlExecutor, workspaceId: string, total: number): Promise<boolean> {
    const [row] = await tx.query<{ require: boolean; threshold: number }>(
      `SELECT require_journal_approval AS require, journal_approval_threshold::float AS threshold
         FROM fin_control_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    return !!row?.require && total >= row.threshold;
  }

  private async queueApproval(tx: SqlExecutor, workspaceId: string, journalId: string, userId: string): Promise<void> {
    await tx.query(
      `INSERT INTO fin_journal_approvals (id, workspace_id, journal_id, status, requested_by)
       VALUES ($1, $2, $3, 'pending', $4)
       ON CONFLICT (journal_id) DO NOTHING`,
      [randomUUID(), workspaceId, journalId, userId],
    );
  }

  private async lockDraft(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ status: string; number: string; entryDate: string; txnCurrency: string | null; exchangeRate: number | null }>(
      `SELECT status, number, entry_date::text AS "entryDate", txn_currency AS "txnCurrency", exchange_rate::float AS "exchangeRate"
         FROM fin_journal_entries WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    const entry = rows[0];
    if (!entry) throw new NotFoundError('Journal entry', id);
    if (entry.status !== 'draft') throw new DomainError('FIN_NOT_DRAFT', 'Posted entries cannot be changed; reverse them instead');
    return entry;
  }

  // ---- settings

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => (await this.access.scope(tx, actor, workspaceId, F.settings)).settings);
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof settingsPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.settings);
      if (body.baseCurrency && body.baseCurrency !== scope.settings.baseCurrency) {
        const used = await tx.query(`SELECT 1 FROM fin_journal_entries WHERE workspace_id = $1 LIMIT 1`, [workspaceId]);
        if (used.length) throw new DomainError('FIN_CURRENCY_LOCKED', 'The base currency cannot change once journal entries exist');
      }
      if (body.fiscalYearStartMonth && body.fiscalYearStartMonth !== scope.settings.fiscalYearStartMonth) {
        const closed = await tx.query(`SELECT 1 FROM fin_periods WHERE workspace_id = $1 AND status = 'closed' LIMIT 1`, [workspaceId]);
        if (closed.length) throw new DomainError('FIN_FISCAL_YEAR_LOCKED', 'The fiscal year cannot move once an accounting period has been closed');
        await tx.query(`DELETE FROM fin_periods WHERE workspace_id = $1`, [workspaceId]);
      }
      if (body.lockDate !== undefined) {
        const [closed] = await tx.query<{ end: string | null }>(
          `SELECT max(period_end)::text AS "end" FROM fin_periods WHERE workspace_id = $1 AND status = 'closed'`,
          [workspaceId],
        );
        if (closed?.end && (body.lockDate === null || body.lockDate < closed.end)) {
          throw new DomainError('FIN_LOCK_BEHIND_CLOSE', `Periods are closed through ${closed.end}; reopen them from Period close instead of moving the lock date back`);
        }
      }
      await tx.query(
        `UPDATE fin_settings SET base_currency = coalesce($2, base_currency),
                fiscal_year_start_month = coalesce($3, fiscal_year_start_month),
                lock_date = CASE WHEN $4::boolean THEN $5::date ELSE lock_date END,
                auto_post = coalesce($6, auto_post), updated_by = $7, updated_at = now()
          WHERE workspace_id = $1`,
        [workspaceId, body.baseCurrency ?? null, body.fiscalYearStartMonth ?? null, body.lockDate !== undefined, body.lockDate ?? null, body.autoPost ?? null, actor.userId],
      );
      await this.audit(tx, scope, 'fin_settings', null, 'updated', body);
      return loadFinanceSettings(tx, workspaceId);
    });
  }
}
