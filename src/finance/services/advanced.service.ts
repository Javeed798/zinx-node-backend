import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import {
  FinBookAdjustmentRecord,
  FinBookRecord,
  FinCashApplicationRecord,
  FinCashReceiptRecord,
  FinDeferredTaxRunRecord,
  FinIcNettingRecord,
  FinWithholdingRunRecord,
} from '../../persistence/finance-advanced.records.js';
import { FinControlSettingsRecord, FinFixedAssetRecord } from '../../persistence/finance-control.records.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import { money, nextNumber, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess, FinanceScope } from '../access.js';
import { FINANCE_SLUGS as F, SOURCE_TYPES } from '../common.js';
import { assertOpenPeriod, createJournal, ensureSystemAccount, type JournalLineInput } from '../journal.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const uuid = z.string().uuid();

export const cashReceiptBody = z.object({
  companyId: uuid.nullable().optional(),
  receivedOn: isoDate.optional(),
  amount: z.coerce.number().gt(0).max(1e13),
  method: z.enum(['bank_transfer', 'upi', 'card', 'cash', 'cheque', 'other', 'online']).default('bank_transfer'),
  reference: z.string().trim().max(80).nullable().optional(),
});
export const cashApplyBody = z.object({
  invoiceId: uuid,
  amount: z.coerce.number().gt(0).max(1e13).optional(),
});
export const withholdingBody = z.object({
  asOf: isoDate.optional(),
  rate: z.coerce.number().min(0).max(100).optional(),
});
export const deferredTaxBody = z.object({
  asOf: isoDate.optional(),
  rate: z.coerce.number().min(0).max(100).optional(),
});
export const bookAdjustmentBody = z.object({
  accountId: uuid,
  entryDate: isoDate,
  debit: z.coerce.number().min(0).max(1e13).default(0),
  credit: z.coerce.number().min(0).max(1e13).default(0),
  memo: z.string().trim().max(300).nullable().optional(),
});
export const bookQuery = z.object({ asOf: isoDate.optional() });
export const icNettingBody = z.object({
  counterpartyWorkspaceId: uuid,
  periodEnd: isoDate,
});
export const closePackQuery = z.object({ asOf: isoDate.optional() });

const dr = (accountId: string, amount: number, description?: string): JournalLineInput => ({ accountId, debit: amount, credit: 0, description: description ?? null });
const cr = (accountId: string, amount: number, description?: string): JournalLineInput => ({ accountId, debit: 0, credit: amount, description: description ?? null });

function calendarDay(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10);
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${value.getFullYear()}-${month}-${day}`;
}

async function accountBy(tx: OrmTx, workspaceId: string, key: Parameters<typeof ensureSystemAccount>[2] | null, code: string): Promise<string> {
  if (key) {
    try {
      return await ensureSystemAccount(tx.sql, workspaceId, key);
    } catch {
      // Fall through to the chart code used by the default books.
    }
  }
  const rows = await tx.sql.query<{ id: string }>(`SELECT id FROM fin_accounts WHERE workspace_id = $1 AND code = $2`, [workspaceId, code]);
  if (!rows[0]) throw new DomainError('FIN_ACCOUNT_MISSING', `Account ${code} is missing from the chart`);
  return rows[0].id;
}

/**
 * Second-wave finance desks: cash application, withholding, deferred tax,
 * secondary books, intercompany netting, FX exposure and the close pack.
 *
 * Receipts, books and tax runs are TypeORM records. Open invoices, trial
 * balances, exposure and close health stay on SQL.
 */
export class AdvancedFinanceService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  private async scope(tx: OrmTx, actor: Actor, workspaceId: string, slug: string): Promise<FinanceScope> {
    return this.access.scope(tx.sql, actor, workspaceId, slug);
  }

  private async settingsOf(tx: OrmTx, scope: FinanceScope): Promise<FinControlSettingsRecord> {
    let row = await tx.em.findOne(FinControlSettingsRecord, { where: { workspaceId: scope.workspaceId } });
    if (row) return row;
    row = tx.em.create(FinControlSettingsRecord, {
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
      requireJournalApproval: false,
      journalApprovalThreshold: 0,
      budgetControlMode: 'warn',
      dunningDays: [7, 21, 45],
      defaultTaxCodeId: null,
      deferredTaxRate: 25,
      withholdingRate: 0,
      updatedBy: null,
      updatedAt: new Date(),
    });
    await tx.em.save(row);
    return row;
  }

  private async settingsRead(tx: OrmTx, scope: FinanceScope): Promise<FinControlSettingsRecord> {
    const row = await tx.em.findOne(FinControlSettingsRecord, { where: { workspaceId: scope.workspaceId } });
    if (row) return row;
    return {
      workspaceId: scope.workspaceId,
      organizationId: scope.organizationId,
      requireJournalApproval: false,
      journalApprovalThreshold: 0,
      budgetControlMode: 'warn',
      dunningDays: [7, 21, 45],
      defaultTaxCodeId: null,
      deferredTaxRate: 25,
      withholdingRate: 0,
      updatedBy: null,
      updatedAt: new Date(),
    };
  }

  private async post(
    tx: OrmTx,
    scope: FinanceScope,
    actor: Actor,
    entryDate: string,
    memo: string,
    sourceType: string,
    sourceRef: string,
    lines: JournalLineInput[],
  ) {
    assertOpenPeriod(entryDate, scope.settings.lockDate);
    return createJournal(tx.sql, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      entryDate,
      memo,
      currency: scope.settings.baseCurrency,
      lines,
      status: 'posted',
      userId: actor.userId,
      sourceType,
      sourceId: randomUUID(),
      sourceRef,
    });
  }

  async cashApplication(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.cashApplication);
      const receipts = await tx.sql.query(
        `SELECT r.id, r.number, r.company_id AS "companyId", c.name AS company, r.received_on::text AS "receivedOn",
                r.amount::float AS amount, r.unapplied::float AS unapplied, r.method, r.reference, r.status,
                r.journal_id AS "journalId", e.number AS "journalNumber"
           FROM fin_cash_receipts r
           LEFT JOIN crm_companies c ON c.id = r.company_id
           LEFT JOIN fin_journal_entries e ON e.id = r.journal_id
          WHERE r.workspace_id = $1
          ORDER BY r.created_at DESC
          LIMIT 100`,
        [workspaceId],
      );
      const invoices = await tx.sql.query(
        `SELECT v.id, v.invoice_number AS number, v.company_id AS "companyId", c.name AS company,
                v.amount::float AS amount, v.amount_paid::float AS "amountPaid",
                (v.amount - v.amount_paid)::float AS outstanding, v.due_on::text AS "dueOn", v.currency
           FROM crm_invoices v
           LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE v.workspace_id = $1 AND v.status = 'sent' AND v.deleted_at IS NULL AND v.amount > v.amount_paid
          ORDER BY v.due_on NULLS LAST, v.invoice_number
          LIMIT 200`,
        [workspaceId],
      );
      const companies = await tx.sql.query(
        `SELECT id, name FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY name LIMIT 200`,
        [workspaceId],
      );
      const applications = await tx.sql.query(
        `SELECT a.id, a.receipt_id AS "receiptId", a.invoice_id AS "invoiceId", a.amount::float AS amount,
                r.number AS "receiptNumber", v.invoice_number AS "invoiceNumber", a.created_at AS "createdAt",
                a.journal_id AS "journalId", e.number AS "journalNumber", c.name AS company
           FROM fin_cash_applications a
           JOIN fin_cash_receipts r ON r.id = a.receipt_id
           JOIN crm_invoices v ON v.id = a.invoice_id
           LEFT JOIN crm_companies c ON c.id = v.company_id
           LEFT JOIN fin_journal_entries e ON e.id = a.journal_id
          WHERE a.workspace_id = $1
          ORDER BY a.created_at DESC
          LIMIT 80`,
        [workspaceId],
      );
      const openReceipts = (receipts as { status: string; unapplied: number }[]).filter((r) => r.status === 'open');
      return {
        currency: scope.settings.baseCurrency,
        unapplied: money(openReceipts.reduce((s, r) => s + r.unapplied, 0)),
        receipts,
        invoices,
        companies,
        applications,
      };
    });
  }

  async createReceipt(actor: Actor, workspaceId: string, body: z.infer<typeof cashReceiptBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.cashApplication);
      if (body.companyId) {
        const [company] = await tx.sql.query<{ id: string }>(
          `SELECT id FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [body.companyId, workspaceId],
        );
        if (!company) throw new NotFoundError('Company', body.companyId);
      }
      const receivedOn = body.receivedOn ?? todayIso();
      const amount = money(body.amount);
      const row = tx.em.create(FinCashReceiptRecord, {
        id: randomUUID(),
        organizationId: scope.organizationId,
        workspaceId,
        number: await nextNumber(tx.sql, scope.organizationId, 'fin_cash_receipt', { fin_cash_receipt: 'CR' }),
        companyId: body.companyId ?? null,
        receivedOn,
        amount,
        unapplied: amount,
        method: body.method,
        reference: body.reference ?? null,
        status: 'open',
        journalId: null,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const bank = await accountBy(tx, workspaceId, 'bank', '1010');
      const unapplied = await accountBy(tx, workspaceId, 'unapplied_cash', '1050');
      const journal = await this.post(tx, scope, actor, receivedOn, `Unapplied receipt ${row.number}`, SOURCE_TYPES.cashReceipt, row.number, [
        dr(bank, amount, row.number),
        cr(unapplied, amount, 'Unapplied cash'),
      ]);
      row.journalId = journal.id;
      await tx.em.save(row);
      return row;
    });
  }

  async applyReceipt(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof cashApplyBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.cashApplication);
      const receipt = await tx.em.findOne(FinCashReceiptRecord, { where: { id, workspaceId } });
      if (!receipt) throw new NotFoundError('Cash receipt', id);
      if (receipt.status !== 'open' || receipt.unapplied <= 0) throw new ConflictError('FIN_CASH_APPLIED', 'This receipt has nothing left to apply');
      const [invoice] = await tx.sql.query<{
        id: string; number: string; companyId: string | null; amount: number; amountPaid: number; status: string; currency: string;
      }>(
        `SELECT id, invoice_number AS number, company_id AS "companyId", amount::float AS amount,
                amount_paid::float AS "amountPaid", status, currency
           FROM crm_invoices WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [body.invoiceId, workspaceId],
      );
      if (!invoice) throw new NotFoundError('Invoice', body.invoiceId);
      if (invoice.status !== 'sent') throw new ConflictError('FIN_CASH_INVOICE', `Only an open invoice can take a receipt (this one is ${invoice.status})`);
      if (receipt.companyId && invoice.companyId && receipt.companyId !== invoice.companyId) {
        throw new DomainError('FIN_CASH_COMPANY', 'This receipt belongs to a different customer');
      }
      const outstanding = money(invoice.amount - invoice.amountPaid);
      const amount = money(body.amount ?? Math.min(receipt.unapplied, outstanding));
      if (amount > receipt.unapplied + 0.005) throw new DomainError('FIN_CASH_UNAPPLIED', `Only ${receipt.unapplied.toFixed(2)} is unapplied on ${receipt.number}`);
      if (amount > outstanding + 0.005) throw new DomainError('FIN_CASH_OUTSTANDING', `Only ${outstanding.toFixed(2)} is outstanding on ${invoice.number}`);

      const paymentId = randomUUID();
      const paymentNumber = await nextNumber(tx.sql, scope.organizationId, 'sls_payment', { sls_payment: 'RCT' });
      await tx.sql.query(
        `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference,
                                   received_on, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [paymentId, scope.organizationId, workspaceId, paymentNumber, invoice.companyId, invoice.id, amount, invoice.currency,
          receipt.method === 'cash' ? 'cash' : receipt.method, `CA-${receipt.number}`, receipt.receivedOn,
          `Applied from finance receipt ${receipt.number}`, actor.userId],
      );
      const paid = money(invoice.amountPaid + amount);
      await tx.sql.query(
        `UPDATE crm_invoices SET amount_paid = $2, status = CASE WHEN $2 >= amount THEN 'paid' ELSE status END, updated_at = now() WHERE id = $1`,
        [invoice.id, paid],
      );

      const unapplied = await accountBy(tx, workspaceId, 'unapplied_cash', '1050');
      const ar = await accountBy(tx, workspaceId, 'ar', '1100');
      // Receipts entered from the desk use the local calendar date. todayIso() is UTC,
      // so just after midnight the application must not post before the receipt.
      const receivedOn = calendarDay(receipt.receivedOn);
      const appliedOn = receivedOn > todayIso() ? receivedOn : todayIso();
      const journal = await this.post(tx, scope, actor, appliedOn, `Apply ${receipt.number} to ${invoice.number}`, SOURCE_TYPES.cashApplication, `${receipt.number}-${invoice.number}`, [
        dr(unapplied, amount, receipt.number),
        cr(ar, amount, invoice.number),
      ]);

      receipt.unapplied = money(receipt.unapplied - amount);
      receipt.status = receipt.unapplied <= 0.005 ? 'applied' : 'open';
      receipt.updatedAt = new Date();
      await tx.em.save(receipt);
      const application = tx.em.create(FinCashApplicationRecord, {
        id: randomUUID(), workspaceId, receiptId: receipt.id, invoiceId: invoice.id, paymentId, amount, journalId: journal.id,
        createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(application);
      return { receipt, application, journalId: journal.id, journalNumber: journal.number };
    });
  }

  async withholdingPreview(actor: Actor, workspaceId: string, query: z.infer<typeof withholdingBody>) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.withholding);
      const settings = await this.settingsRead(tx, scope);
      const rate = query.rate ?? settings.withholdingRate;
      const asOf = query.asOf ?? todayIso();
      const items = await tx.sql.query<{ id: string; number: string; vendor: string; subtotal: number; outstanding: number }>(
        `SELECT i.id, i.number, v.name AS vendor, i.subtotal::float AS subtotal, (i.total - i.amount_paid)::float AS outstanding
           FROM scm_vendor_invoices i
           JOIN scm_vendors v ON v.id = i.vendor_id
          WHERE i.workspace_id = $1 AND i.status IN ('approved','partially_paid') AND i.total > i.amount_paid
            AND coalesce(i.invoice_date, i.created_at::date) <= $2::date
          ORDER BY i.due_date NULLS LAST
          LIMIT 200`,
        [workspaceId, asOf],
      );
      const amount = money(items.reduce((s, row) => s + row.subtotal * (rate / 100), 0));
      return { currency: scope.settings.baseCurrency, asOf, rate, amount, items: items.map((row) => ({ ...row, withheld: money(row.subtotal * (rate / 100)) })) };
    });
  }

  async postWithholding(actor: Actor, workspaceId: string, body: z.infer<typeof withholdingBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.withholding);
      const settings = await this.settingsOf(tx, scope);
      const rate = body.rate ?? settings.withholdingRate;
      if (rate <= 0) throw new DomainError('FIN_WHT_RATE', 'Set a withholding rate before posting');
      const asOf = body.asOf ?? todayIso();
      const [agg] = await tx.sql.query<{ amount: number }>(
        `SELECT coalesce(sum(subtotal), 0)::float AS amount
           FROM scm_vendor_invoices
          WHERE workspace_id = $1 AND status IN ('approved','partially_paid') AND total > amount_paid
            AND coalesce(invoice_date, created_at::date) <= $2::date`,
        [workspaceId, asOf],
      );
      const amount = money((agg?.amount ?? 0) * (rate / 100));
      if (amount <= 0) throw new DomainError('FIN_WHT_EMPTY', 'No open vendor bills to withhold against');
      const ap = await accountBy(tx, workspaceId, 'ap', '2000');
      const wht = await accountBy(tx, workspaceId, 'wht_payable', '2210');
      const number = await nextNumber(tx.sql, scope.organizationId, 'fin_wht', { fin_wht: 'WHT' });
      const journal = await this.post(tx, scope, actor, asOf, `Withholding ${number} at ${rate}%`, SOURCE_TYPES.withholding, number, [
        dr(ap, amount, 'Tax withheld at source'),
        cr(wht, amount, 'Withholding tax payable'),
      ]);
      const row = tx.em.create(FinWithholdingRunRecord, {
        id: randomUUID(), workspaceId, number, asOf, rate, amount, journalId: journal.id, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(row);
      if (body.rate !== undefined) {
        settings.withholdingRate = rate;
        settings.updatedBy = actor.userId;
        settings.updatedAt = new Date();
        await tx.em.save(settings);
      }
      return { ...row, journalNumber: journal.number };
    });
  }

  async withholdingRuns(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.withholding);
      const items = await tx.sql.query(
        `SELECT r.id, r.number, r.as_of::text AS "asOf", r.rate::float AS rate, r.amount::float AS amount,
                r.journal_id AS "journalId", e.number AS "journalNumber"
           FROM fin_withholding_runs r
           LEFT JOIN fin_journal_entries e ON e.id = r.journal_id
          WHERE r.workspace_id = $1
          ORDER BY r.created_at DESC
          LIMIT 40`,
        [workspaceId],
      );
      return { items };
    });
  }

  async deferredTaxPreview(actor: Actor, workspaceId: string, query: z.infer<typeof deferredTaxBody>) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.deferredTax);
      const settings = await this.settingsRead(tx, scope);
      const rate = query.rate ?? settings.deferredTaxRate;
      const asOf = query.asOf ?? todayIso();
      const assets = await tx.em.find(FinFixedAssetRecord, { where: { workspaceId } });
      const gaap = money(assets.reduce((s, a) => s + a.accumulated, 0));
      const tax = money(assets.reduce((s, a) => s + a.taxAccumulated, 0));
      const temporaryDiff = money(tax - gaap);
      const target = money(temporaryDiff * (rate / 100));
      const last = await tx.em.find(FinDeferredTaxRunRecord, { where: { workspaceId }, order: { createdAt: 'DESC' }, take: 1 });
      const booked = last[0]?.amount ?? 0;
      return {
        currency: scope.settings.baseCurrency,
        asOf,
        rate,
        gaapAccumulated: gaap,
        taxAccumulated: tax,
        temporaryDiff,
        target,
        booked,
        movement: money(target - booked),
        kind: target >= 0 ? 'liability' : 'asset',
      };
    });
  }

  async deferredTaxRuns(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.deferredTax);
      const items = await tx.sql.query(
        `SELECT r.id, r.as_of::text AS "asOf", r.rate::float AS rate, r.temporary_diff::float AS "temporaryDiff",
                r.amount::float AS amount, r.journal_id AS "journalId", e.number AS "journalNumber"
           FROM fin_deferred_tax_runs r
           LEFT JOIN fin_journal_entries e ON e.id = r.journal_id
          WHERE r.workspace_id = $1
          ORDER BY r.created_at DESC
          LIMIT 40`,
        [workspaceId],
      );
      return { items };
    });
  }

  async postDeferredTax(actor: Actor, workspaceId: string, body: z.infer<typeof deferredTaxBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.deferredTax);
      const settings = await this.settingsOf(tx, scope);
      const rate = body.rate ?? settings.deferredTaxRate;
      const asOf = body.asOf ?? todayIso();
      const assets = await tx.em.find(FinFixedAssetRecord, { where: { workspaceId } });
      const temporaryDiff = money(assets.reduce((s, a) => s + a.taxAccumulated - a.accumulated, 0));
      const target = money(temporaryDiff * (rate / 100));
      const last = await tx.em.find(FinDeferredTaxRunRecord, { where: { workspaceId }, order: { createdAt: 'DESC' }, take: 1 });
      const movement = money(target - (last[0]?.amount ?? 0));
      if (Math.abs(movement) < 0.005) throw new DomainError('FIN_DT_NONE', 'Deferred tax is already at the computed balance');
      const expense = await accountBy(tx, workspaceId, 'deferred_tax', '6800');
      const dtl = await accountBy(tx, workspaceId, 'dtl', '2560');
      const dta = await accountBy(tx, workspaceId, 'dta', '1460');
      const lines: JournalLineInput[] = [];
      if (movement > 0) {
        lines.push(dr(expense, movement, 'Deferred tax expense'), cr(dtl, movement, 'Deferred tax liability'));
      } else {
        lines.push(dr(dta, Math.abs(movement), 'Deferred tax asset'), cr(expense, Math.abs(movement), 'Deferred tax benefit'));
      }
      const journal = await this.post(tx, scope, actor, asOf, `Deferred tax as of ${asOf}`, SOURCE_TYPES.deferredTax, asOf, lines);
      const row = tx.em.create(FinDeferredTaxRunRecord, {
        id: randomUUID(), workspaceId, asOf, rate, temporaryDiff, amount: target, journalId: journal.id, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(row);
      settings.deferredTaxRate = rate;
      settings.updatedBy = actor.userId;
      settings.updatedAt = new Date();
      await tx.em.save(settings);
      return { ...row, movement, journalNumber: journal.number };
    });
  }

  async books(actor: Actor, workspaceId: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.books);
      await this.ensureBooks(tx, workspaceId);
      const items = await tx.em.find(FinBookRecord, { where: { workspaceId }, order: { code: 'ASC' } });
      const adjustments = await tx.sql.query(
        `SELECT a.id, a.book_id AS "bookId", a.account_id AS "accountId", acc.code, acc.name,
                a.entry_date::text AS "entryDate", a.debit::float AS debit, a.credit::float AS credit, a.memo
           FROM fin_book_adjustments a
           JOIN fin_accounts acc ON acc.id = a.account_id
          WHERE a.workspace_id = $1
          ORDER BY a.entry_date DESC, a.created_at DESC
          LIMIT 80`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, items, adjustments };
    });
  }

  private async ensureBooks(tx: OrmTx, workspaceId: string) {
    const existing = await tx.em.find(FinBookRecord, { where: { workspaceId } });
    if (existing.length) return existing;
    const now = new Date();
    const rows = [
      tx.em.create(FinBookRecord, { id: randomUUID(), workspaceId, code: 'PRIMARY', name: 'Primary books', kind: 'primary', isPrimary: true, createdAt: now }),
      tx.em.create(FinBookRecord, { id: randomUUID(), workspaceId, code: 'TAX', name: 'Tax books', kind: 'tax', isPrimary: false, createdAt: now }),
      tx.em.create(FinBookRecord, { id: randomUUID(), workspaceId, code: 'IFRS', name: 'IFRS adjustments', kind: 'ifrs', isPrimary: false, createdAt: now }),
    ];
    await tx.em.save(rows);
    return rows;
  }

  async bookTrialBalance(actor: Actor, workspaceId: string, bookId: string, query: z.infer<typeof bookQuery>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.books);
      await this.ensureBooks(tx, workspaceId);
      const book = await tx.em.findOne(FinBookRecord, { where: { id: bookId, workspaceId } });
      if (!book) throw new NotFoundError('Book', bookId);
      const asOf = query.asOf ?? todayIso();
      const lines = await tx.sql.query<{ id: string; code: string; name: string; accountType: string; debit: number; credit: number }>(
        `SELECT a.id, a.code, a.name, a.account_type AS "accountType",
                coalesce(sum(CASE WHEN e.id IS NULL THEN 0 ELSE l.debit END), 0)::float AS debit,
                coalesce(sum(CASE WHEN e.id IS NULL THEN 0 ELSE l.credit END), 0)::float AS credit
           FROM fin_accounts a
           LEFT JOIN fin_journal_lines l ON l.account_id = a.id
           LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $2
          WHERE a.workspace_id = $1
          GROUP BY a.id
          ORDER BY a.code`,
        [workspaceId, asOf],
      );
      const byId = new Map(lines.map((l) => [l.id, { ...l }]));
      if (!book.isPrimary) {
        const adjustments = await tx.sql.query<{ accountId: string; debit: number; credit: number }>(
          `SELECT account_id AS "accountId", sum(debit)::float AS debit, sum(credit)::float AS credit
             FROM fin_book_adjustments
            WHERE workspace_id = $1 AND book_id = $2 AND entry_date <= $3
            GROUP BY account_id`,
          [workspaceId, book.id, asOf],
        );
        for (const adj of adjustments) {
          const row = byId.get(adj.accountId);
          if (!row) continue;
          row.debit = money(row.debit + adj.debit);
          row.credit = money(row.credit + adj.credit);
        }
      }
      if (book.kind === 'tax') {
        const [dep] = await tx.sql.query<{ gaap: number; tax: number }>(
          `SELECT coalesce(sum(CASE WHEN book = 'gaap' THEN amount ELSE 0 END), 0)::float AS gaap,
                  coalesce(sum(CASE WHEN book = 'tax' THEN amount ELSE 0 END), 0)::float AS tax
             FROM fin_fa_depreciation d
             JOIN fin_fixed_assets a ON a.id = d.asset_id
            WHERE d.workspace_id = $1 AND d.period_end <= $2`,
          [workspaceId, asOf],
        );
        const delta = money((dep?.tax ?? 0) - (dep?.gaap ?? 0));
        if (Math.abs(delta) >= 0.005) {
          const expense = [...byId.values()].find((l) => l.code === '6600');
          const accum = [...byId.values()].find((l) => l.code === '1590');
          if (expense && accum) {
            if (delta > 0) {
              expense.debit = money(expense.debit + delta);
              accum.credit = money(accum.credit + delta);
            } else {
              expense.credit = money(expense.credit + Math.abs(delta));
              accum.debit = money(accum.debit + Math.abs(delta));
            }
          }
        }
      }
      const items = [...byId.values()].map((l) => {
        const net = money(l.debit - l.credit);
        return { ...l, debitBalance: net > 0 ? net : 0, creditBalance: net < 0 ? -net : 0 };
      }).filter((l) => l.debitBalance || l.creditBalance);
      const debit = money(items.reduce((s, l) => s + l.debitBalance, 0));
      const credit = money(items.reduce((s, l) => s + l.creditBalance, 0));
      return { currency: scope.settings.baseCurrency, book, asOf, items, totals: { debit, credit, balanced: Math.abs(debit - credit) < 0.01 } };
    });
  }

  async addBookAdjustment(actor: Actor, workspaceId: string, bookId: string, body: z.infer<typeof bookAdjustmentBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, F.books);
      await this.ensureBooks(tx, workspaceId);
      const book = await tx.em.findOne(FinBookRecord, { where: { id: bookId, workspaceId } });
      if (!book) throw new NotFoundError('Book', bookId);
      if (book.isPrimary) throw new DomainError('FIN_BOOK_PRIMARY', 'Post primary-book entries as journals');
      const debit = money(body.debit);
      const credit = money(body.credit);
      if ((debit > 0) === (credit > 0)) throw new DomainError('FIN_BOOK_SIDE', 'Enter either a debit or a credit');
      const [account] = await tx.sql.query<{ id: string }>(`SELECT id FROM fin_accounts WHERE id = $1 AND workspace_id = $2`, [body.accountId, workspaceId]);
      if (!account) throw new NotFoundError('Account', body.accountId);
      const row = tx.em.create(FinBookAdjustmentRecord, {
        id: randomUUID(), workspaceId, bookId, accountId: body.accountId, entryDate: body.entryDate,
        debit, credit, memo: body.memo ?? null, createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async icNettingPreview(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.icNetting);
      const items = await tx.sql.query(
        `SELECT l.counterparty_workspace_id AS "counterpartyWorkspaceId", w.name AS counterparty,
                coalesce(sum(CASE WHEN a.system_key = 'ic_receivable' THEN l.debit - l.credit ELSE 0 END), 0)::float AS receivable,
                coalesce(sum(CASE WHEN a.system_key = 'ic_payable' THEN l.credit - l.debit ELSE 0 END), 0)::float AS payable
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
           JOIN fin_accounts a ON a.id = l.account_id AND a.system_key IN ('ic_receivable','ic_payable')
           JOIN core_workspaces w ON w.id = l.counterparty_workspace_id
          WHERE l.workspace_id = $1 AND l.counterparty_workspace_id IS NOT NULL
          GROUP BY l.counterparty_workspace_id, w.name
          ORDER BY w.name`,
        [workspaceId],
      );
      const runs = await tx.em.find(FinIcNettingRecord, { where: { workspaceId }, order: { createdAt: 'DESC' }, take: 40 });
      return {
        currency: scope.settings.baseCurrency,
        items: (items as { receivable: number; payable: number }[]).map((row) => ({
          ...row,
          net: money(row.receivable - row.payable),
          offset: money(Math.min(Math.max(row.receivable, 0), Math.max(row.payable, 0))),
        })),
        runs,
      };
    });
  }

  async proposeNetting(actor: Actor, workspaceId: string, body: z.infer<typeof icNettingBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.icNetting);
      if (body.counterpartyWorkspaceId === workspaceId) throw new DomainError('FIN_IC_SELF', 'An entity cannot net against itself');
      const [bal] = await tx.sql.query<{ receivable: number; payable: number }>(
        `SELECT coalesce(sum(CASE WHEN a.system_key = 'ic_receivable' THEN l.debit - l.credit ELSE 0 END), 0)::float AS receivable,
                coalesce(sum(CASE WHEN a.system_key = 'ic_payable' THEN l.credit - l.debit ELSE 0 END), 0)::float AS payable
           FROM fin_journal_lines l
           JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft' AND e.entry_date <= $3
           JOIN fin_accounts a ON a.id = l.account_id AND a.system_key IN ('ic_receivable','ic_payable')
          WHERE l.workspace_id = $1 AND l.counterparty_workspace_id = $2`,
        [workspaceId, body.counterpartyWorkspaceId, body.periodEnd],
      );
      const receivable = money(bal?.receivable ?? 0);
      const payable = money(bal?.payable ?? 0);
      const row = tx.em.create(FinIcNettingRecord, {
        id: randomUUID(), organizationId: scope.organizationId, workspaceId,
        counterpartyWorkspaceId: body.counterpartyWorkspaceId, periodEnd: body.periodEnd,
        receivable, payable, net: money(receivable - payable), status: 'proposed', journalId: null,
        createdBy: actor.userId, createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async settleNetting(actor: Actor, workspaceId: string, id: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.icNetting);
      const row = await tx.em.findOne(FinIcNettingRecord, { where: { id, workspaceId } });
      if (!row) throw new NotFoundError('Netting', id);
      if (row.status !== 'proposed') throw new ConflictError('FIN_IC_SETTLED', 'This netting is already settled');
      const offset = money(Math.min(Math.max(row.receivable, 0), Math.max(row.payable, 0)));
      if (offset <= 0) throw new DomainError('FIN_IC_OFFSET', 'There is no receivable and payable to offset');
      const icRec = await accountBy(tx, workspaceId, 'ic_receivable', '1400');
      const icPay = await accountBy(tx, workspaceId, 'ic_payable', '2400');
      const journal = await this.post(tx, scope, actor, row.periodEnd, `IC netting ${row.periodEnd}`, SOURCE_TYPES.icNetting, row.id, [
        dr(icPay, offset, 'Offset intercompany payable'),
        cr(icRec, offset, 'Offset intercompany receivable'),
      ]);
      row.status = 'settled';
      row.journalId = journal.id;
      await tx.em.save(row);
      return { ...row, journalNumber: journal.number, offset };
    });
  }

  async closePack(actor: Actor, workspaceId: string, query: z.infer<typeof closePackQuery>) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.closePack);
      const asOf = query.asOf ?? todayIso();
      const [health] = await tx.sql.query<{
        drafts: number; unmatchedBank: number; openRecs: number; unexplainedFlux: number; unappliedCash: number;
        overdueAr: number; openIc: number; pendingApprovals: number;
      }>(
        `SELECT
            (SELECT count(*)::int FROM fin_journal_entries WHERE workspace_id = $1 AND status = 'draft') AS drafts,
            (SELECT count(*)::int FROM fin_bank_lines WHERE workspace_id = $1 AND status = 'unmatched') AS "unmatchedBank",
            (SELECT count(*)::int FROM fin_account_recs WHERE workspace_id = $1 AND status <> 'certified') AS "openRecs",
            (SELECT count(*)::int FROM fin_accounts a
              WHERE a.workspace_id = $1 AND a.account_type IN ('revenue','expense')
                AND NOT EXISTS (SELECT 1 FROM fin_flux_notes n WHERE n.account_id = a.id AND n.period_end = $2::date)) AS "unexplainedFlux",
            (SELECT coalesce(sum(unapplied), 0)::float FROM fin_cash_receipts WHERE workspace_id = $1 AND status = 'open') AS "unappliedCash",
            (SELECT coalesce(sum(amount - amount_paid), 0)::float FROM crm_invoices
              WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL AND due_on < $2::date) AS "overdueAr",
            (SELECT count(*)::int FROM fin_ic_matches WHERE workspace_id = $1 AND status = 'exception') AS "openIc",
            (SELECT count(*)::int FROM fin_journal_approvals WHERE workspace_id = $1 AND status = 'pending') AS "pendingApprovals"`,
        [workspaceId, asOf],
      );
      const items = [
        { key: 'drafts', label: 'Draft journals', count: health?.drafts ?? 0, href: '/finance/ledger', ok: (health?.drafts ?? 0) === 0 },
        { key: 'bank', label: 'Unmatched bank lines', count: health?.unmatchedBank ?? 0, href: '/finance/banking', ok: (health?.unmatchedBank ?? 0) === 0 },
        { key: 'recs', label: 'Open account reconciliations', count: health?.openRecs ?? 0, href: '/finance/reconciliations', ok: (health?.openRecs ?? 0) === 0 },
        { key: 'approvals', label: 'Journals waiting for approval', count: health?.pendingApprovals ?? 0, href: '/finance/approvals', ok: (health?.pendingApprovals ?? 0) === 0 },
        { key: 'cash', label: 'Unapplied cash', count: health?.unappliedCash ?? 0, href: '/finance/cash-application', ok: (health?.unappliedCash ?? 0) === 0 },
        { key: 'ar', label: 'Overdue receivables', count: health?.overdueAr ?? 0, href: '/finance/invoices', ok: (health?.overdueAr ?? 0) === 0 },
        { key: 'ic', label: 'Intercompany exceptions', count: health?.openIc ?? 0, href: '/finance/ic-match', ok: (health?.openIc ?? 0) === 0 },
        { key: 'flux', label: 'Unexplained flux accounts', count: health?.unexplainedFlux ?? 0, href: '/finance/flux', ok: (health?.unexplainedFlux ?? 0) === 0 },
      ];
      const blockers = items.filter((i) => !i.ok).length;
      return { currency: scope.settings.baseCurrency, asOf, blockers, ready: blockers === 0, items, unexplainedFlux: health?.unexplainedFlux ?? 0 };
    });
  }

  async fxExposure(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.fxExposure);
      const accounts = await tx.sql.query(
        `SELECT a.id, a.code, a.name, a.currency,
                coalesce(sum(CASE WHEN e.id IS NULL THEN 0 ELSE coalesce(l.txn_debit, l.debit) - coalesce(l.txn_credit, l.credit) END), 0)::float AS "txnBalance",
                coalesce(sum(CASE WHEN e.id IS NULL THEN 0 ELSE l.debit - l.credit END), 0)::float AS "baseBalance"
           FROM fin_accounts a
           LEFT JOIN fin_journal_lines l ON l.account_id = a.id
           LEFT JOIN fin_journal_entries e ON e.id = l.entry_id AND e.status <> 'draft'
          WHERE a.workspace_id = $1 AND a.currency IS NOT NULL AND upper(a.currency) <> upper($2)
          GROUP BY a.id
          ORDER BY a.code`,
        [workspaceId, scope.settings.baseCurrency],
      );
      const receivables = await tx.sql.query(
        `SELECT currency, coalesce(sum(amount - amount_paid), 0)::float AS outstanding
           FROM crm_invoices
          WHERE workspace_id = $1 AND status = 'sent' AND deleted_at IS NULL AND upper(currency) <> upper($2)
          GROUP BY currency`,
        [workspaceId, scope.settings.baseCurrency],
      );
      const payables = await tx.sql.query(
        `SELECT currency, coalesce(sum(total - amount_paid), 0)::float AS outstanding
           FROM scm_vendor_invoices
          WHERE workspace_id = $1 AND status IN ('approved','partially_paid','on_hold') AND upper(currency) <> upper($2)
          GROUP BY currency`,
        [workspaceId, scope.settings.baseCurrency],
      );
      const receivableDocs = await tx.sql.query(
        `SELECT v.id, v.invoice_number AS number, c.name AS company, v.currency, (v.amount - v.amount_paid)::float AS outstanding, v.due_on::text AS "dueOn"
           FROM crm_invoices v
           LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE v.workspace_id = $1 AND v.status = 'sent' AND v.deleted_at IS NULL AND v.amount > v.amount_paid AND upper(v.currency) <> upper($2)
          ORDER BY v.due_on NULLS LAST
          LIMIT 40`,
        [workspaceId, scope.settings.baseCurrency],
      );
      const payableDocs = await tx.sql.query(
        `SELECT i.id, i.number, v.name AS vendor, i.currency, (i.total - i.amount_paid)::float AS outstanding, i.due_date::text AS "dueOn"
           FROM scm_vendor_invoices i
           JOIN scm_vendors v ON v.id = i.vendor_id
          WHERE i.workspace_id = $1 AND i.status IN ('approved','partially_paid','on_hold') AND i.total > i.amount_paid AND upper(i.currency) <> upper($2)
          ORDER BY i.due_date NULLS LAST
          LIMIT 40`,
        [workspaceId, scope.settings.baseCurrency],
      );
      return { currency: scope.settings.baseCurrency, accounts, receivables, payables, receivableDocs, payableDocs };
    });
  }

  async paymentRuns(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, F.paymentRuns);
      const items = await tx.sql.query(
        `SELECT r.id, r.number, r.status, r.pay_date::text AS "payDate", r.due_by::text AS "dueBy",
                r.method, r.currency, r.total::float AS total, r.invoice_count AS "invoiceCount", r.vendor_count AS "vendorCount"
           FROM scm_payment_runs r
          WHERE r.workspace_id = $1
          ORDER BY r.created_at DESC
          LIMIT 50`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency, items };
    });
  }
}
