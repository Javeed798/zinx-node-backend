import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { contains, json, money, nextNumber, paged, pageFrom, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const EPS = 0.005;
const OPEN = ['approved', 'partially_paid'];
const METHODS = ['bank_transfer', 'cheque', 'card', 'cash', 'ach', 'wire', 'other'] as const;

export const applyCreditBody = z.object({
  creditNoteId: uuid,
  invoiceId: uuid,
  amount: z.coerce.number().positive().max(1e12),
});

export const runBody = z.object({
  dueBy: isoDate,
  payDate: isoDate.optional(),
  method: z.enum(METHODS).default('bank_transfer'),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  vendorId: uuid.nullable().optional(),
  includeCredits: z.boolean().default(true),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export const runItemPatch = z.object({
  selected: z.boolean().optional(),
  amount: z.coerce.number().min(0).max(1e12).optional(),
});

export const executeBody = z.object({ reference: z.string().trim().max(200).nullable().optional() });

export const runListQuery = z.object({
  status: z.enum(['draft', 'executed', 'cancelled']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export const unbilledQuery = z.object({
  vendorId: uuid.optional(),
  direction: z.enum(['all', 'received', 'invoiced']).default('all'),
  q: z.string().trim().max(120).optional(),
});

type DocRow = { id: string; number: string; vendorId: string; kind: string; status: string; total: number; amountPaid: number; currency: string; vendorInvoiceNo: string };
type CreditAlloc = { creditNoteId: string; number: string; amount: number };
type RunRow = {
  id: string; number: string; status: string; payDate: string; dueBy: string; method: string; currency: string; vendorId: string | null;
  includeCredits: boolean; total: number; creditsApplied: number; invoiceCount: number; vendorCount: number; notes: string | null;
};

const DOC = `id, number, vendor_id AS "vendorId", kind, status, total::float AS total, amount_paid::float AS "amountPaid", currency, vendor_invoice_no AS "vendorInvoiceNo"`;
const runCols = (a: string) => `${a}.id, ${a}.number, ${a}.status, ${a}.pay_date::text AS "payDate", ${a}.due_by::text AS "dueBy", ${a}.method, ${a}.currency,
  ${a}.vendor_id AS "vendorId", ${a}.include_credits AS "includeCredits", ${a}.total::float AS total, ${a}.credits_applied::float AS "creditsApplied",
  ${a}.invoice_count AS "invoiceCount", ${a}.vendor_count AS "vendorCount", ${a}.notes`;
const userName = (a: string) => `nullif(trim(concat_ws(' ', ${a}.first_name, ${a}.last_name)), '')`;
const PENDING = `coalesce((SELECT sum(p.amount) FROM scm_payments p WHERE p.invoice_id = i.id AND p.status IN ('scheduled','processing')), 0)`;
const IN_DRAFT_RUN = `EXISTS (SELECT 1 FROM scm_payment_run_items ri JOIN scm_payment_runs r ON r.id = ri.run_id
                       WHERE ri.invoice_id = i.id AND ri.selected AND r.status = 'draft')`;

/**
 * Accounts payable beyond single invoices: applying vendor credit notes, batch payment
 * runs (propose → review → execute → bank file) and the goods-received / invoiced
 * accrual view per purchase-order line.
 */
export class PayablesService {
  constructor(private readonly ctx: SupplyContext) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  private async lockDoc(tx: SqlExecutor, workspaceId: string, id: string): Promise<DocRow> {
    const rows = await tx.query<DocRow>(`SELECT ${DOC} FROM scm_vendor_invoices WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Invoice', id);
    return rows[0];
  }

  private async pendingPayments(tx: SqlExecutor, invoiceId: string): Promise<number> {
    const rows = await tx.query<{ q: number }>(
      `SELECT coalesce(sum(amount), 0)::float AS q FROM scm_payments WHERE invoice_id = $1 AND status IN ('scheduled','processing')`, [invoiceId]);
    return rows[0]?.q ?? 0;
  }

  /** Moves settled value on an invoice or credit note; the status follows the balance. */
  private async settle(tx: SqlExecutor, id: string, delta: number) {
    await tx.query(
      `UPDATE scm_vendor_invoices SET amount_paid = greatest(amount_paid + $2, 0),
              status = CASE WHEN amount_paid + $2 >= total - 0.005 THEN 'paid'
                            WHEN amount_paid + $2 <= 0.005 THEN 'approved' ELSE 'partially_paid' END,
              updated_at = now()
        WHERE id = $1`,
      [id, delta],
    );
  }

  // =============================== Credit notes ===============================

  /** Applications on a document plus what it could still be applied against. */
  async credits(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.invoices);
      const docs = await tx.query<DocRow>(`SELECT ${DOC} FROM scm_vendor_invoices WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      const doc = docs[0];
      if (!doc) throw new NotFoundError('Invoice', id);
      const isCredit = doc.kind === 'credit_note';
      const applications = await tx.query<Record<string, unknown>>(
        `SELECT a.id, a.amount::float AS amount, a.currency, a.status, a.applied_at AS "appliedAt", a.reversed_at AS "reversedAt", a.reverse_reason AS "reverseReason",
                a.credit_note_id AS "creditNoteId", c.number AS "creditNoteNumber", c.vendor_invoice_no AS "creditNoteRef",
                a.invoice_id AS "invoiceId", i.number AS "invoiceNumber", i.vendor_invoice_no AS "invoiceRef",
                a.payment_run_id AS "paymentRunId", r.number AS "paymentRunNumber", ${userName('u')} AS "appliedByName"
           FROM scm_credit_applications a
           JOIN scm_vendor_invoices c ON c.id = a.credit_note_id
           JOIN scm_vendor_invoices i ON i.id = a.invoice_id
           LEFT JOIN scm_payment_runs r ON r.id = a.payment_run_id
           LEFT JOIN core_users u ON u.id = a.applied_by
          WHERE a.workspace_id = $1 AND ${isCredit ? 'a.credit_note_id' : 'a.invoice_id'} = $2
          ORDER BY a.applied_at DESC`,
        [workspaceId, id],
      );
      const remaining = money(doc.total - doc.amountPaid - (isCredit ? 0 : await this.pendingPayments(tx, id)));
      const candidates = OPEN.includes(doc.status)
        ? await tx.query<Record<string, unknown>>(
          `SELECT i.id, i.number, i.vendor_invoice_no AS "vendorInvoiceNo", i.due_date::text AS "dueDate", i.total::float AS total,
                  (i.total - i.amount_paid - ${isCredit ? PENDING : '0'})::float AS open
             FROM scm_vendor_invoices i
            WHERE i.workspace_id = $1 AND i.vendor_id = $2 AND i.currency = $3 AND i.kind = $4 AND i.status IN ('approved','partially_paid')
              AND i.total - i.amount_paid - ${isCredit ? PENDING : '0'} > 0.005
            ORDER BY i.due_date, i.number LIMIT 100`,
          [workspaceId, doc.vendorId, doc.currency, isCredit ? 'invoice' : 'credit_note'],
        )
        : [];
      return { kind: doc.kind, status: doc.status, currency: doc.currency, remaining: Math.max(remaining, 0), applications, candidates };
    });
  }

  async applyCredit(actor: Actor, workspaceId: string, input: z.infer<typeof applyCreditBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.capPayments, AccessLevel.WRITE, 'Applying credit notes needs the payments permission');
      const id = await this.applyTx(tx, scope, input.creditNoteId, input.invoiceId, money(input.amount), actor.userId, null);
      return { id };
    });
  }

  private async applyTx(tx: SqlExecutor, scope: SupplyScope, creditNoteId: string, invoiceId: string, amount: number, userId: string, runId: string | null) {
    // Lock in id order so two applications touching the same pair cannot deadlock.
    const [first, second] = [creditNoteId, invoiceId].sort();
    const a = await this.lockDoc(tx, scope.workspaceId, first!);
    const b = await this.lockDoc(tx, scope.workspaceId, second!);
    const credit = a.id === creditNoteId ? a : b;
    const invoice = a.id === invoiceId ? a : b;
    if (credit.kind !== 'credit_note') throw new ConflictError('NOT_CREDIT_NOTE', `${credit.number} is not a credit note`);
    if (invoice.kind !== 'invoice') throw new ConflictError('NOT_INVOICE', `${invoice.number} is not an invoice`);
    if (credit.vendorId !== invoice.vendorId) throw new ConflictError('VENDOR_MISMATCH', 'A credit note can only be applied to the same vendor\'s invoices');
    if (credit.currency !== invoice.currency) throw new ConflictError('CURRENCY_MISMATCH', `${credit.number} is in ${credit.currency} but ${invoice.number} is in ${invoice.currency}`);
    if (!OPEN.includes(credit.status)) throw new ConflictError('CREDIT_NOT_OPEN', `${credit.number} is ${credit.status.replace(/_/g, ' ')}, so it has nothing left to apply`);
    if (!OPEN.includes(invoice.status)) throw new ConflictError('INVOICE_NOT_OPEN', `${invoice.number} is ${invoice.status.replace(/_/g, ' ')}, so it cannot take a credit`);
    const creditLeft = money(credit.total - credit.amountPaid);
    const invoiceLeft = money(invoice.total - invoice.amountPaid - (await this.pendingPayments(tx, invoiceId)));
    if (amount > creditLeft + EPS) throw new ConflictError('CREDIT_EXCEEDED', `Only ${creditLeft.toFixed(2)} ${credit.currency} is left on ${credit.number}`);
    if (amount > invoiceLeft + EPS) throw new ConflictError('OVERPAYMENT', `Only ${invoiceLeft.toFixed(2)} ${invoice.currency} is outstanding on ${invoice.number}`);

    const id = randomUUID();
    await tx.query(
      `INSERT INTO scm_credit_applications (id, organization_id, workspace_id, credit_note_id, invoice_id, vendor_id, amount, currency, payment_run_id, applied_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, scope.organizationId, scope.workspaceId, creditNoteId, invoiceId, invoice.vendorId, amount, invoice.currency, runId, userId],
    );
    await this.settle(tx, creditNoteId, amount);
    await this.settle(tx, invoiceId, amount);
    await auditOf(tx, scope, 'invoice', invoiceId, 'credit_applied', { creditNoteId, amount, runId }, invoice.number);
    await auditOf(tx, scope, 'invoice', creditNoteId, 'credit_applied', { invoiceId, amount, runId }, credit.number);
    return id;
  }

  async reverseCredit(actor: Actor, workspaceId: string, applicationId: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.capPayments, AccessLevel.UPDATE, 'Reversing a credit application needs payments update rights');
      const rows = await tx.query<{ creditNoteId: string; invoiceId: string; amount: number; status: string }>(
        `SELECT credit_note_id AS "creditNoteId", invoice_id AS "invoiceId", amount::float AS amount, status
           FROM scm_credit_applications WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [applicationId, workspaceId],
      );
      const app = rows[0];
      if (!app) throw new NotFoundError('Credit application', applicationId);
      if (app.status !== 'applied') throw new ConflictError('ALREADY_REVERSED', 'This credit application was already reversed');
      const [first, second] = [app.creditNoteId, app.invoiceId].sort();
      const a = await this.lockDoc(tx, workspaceId, first!);
      const b = await this.lockDoc(tx, workspaceId, second!);
      for (const doc of [a, b]) {
        if (!['approved', 'partially_paid', 'paid'].includes(doc.status)) {
          throw new ConflictError('DOC_STATE', `${doc.number} is ${doc.status.replace(/_/g, ' ')}; its settlements can no longer change`);
        }
      }
      await tx.query(`UPDATE scm_credit_applications SET status = 'reversed', reversed_at = now(), reversed_by = $2, reverse_reason = $3 WHERE id = $1`,
        [applicationId, actor.userId, reason]);
      await this.settle(tx, app.creditNoteId, -app.amount);
      await this.settle(tx, app.invoiceId, -app.amount);
      const invoice = a.id === app.invoiceId ? a : b;
      await auditOf(tx, scope, 'invoice', app.invoiceId, 'credit_reversed', { applicationId, amount: app.amount, reason }, invoice.number);
      return { ok: true };
    });
  }

  // =============================== Payment runs ===============================

  async runs(actor: Actor, workspaceId: string, query: z.infer<typeof runListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.paymentRuns);
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${runCols('r')}, v.name AS "vendorName", r.created_at AS "createdAt", r.executed_at AS "executedAt",
                ${userName('u')} AS "createdByName", count(*) OVER()::int AS "totalCount"
           FROM scm_payment_runs r
           LEFT JOIN scm_vendors v ON v.id = r.vendor_id
           LEFT JOIN core_users u ON u.id = r.created_by
          WHERE r.workspace_id = $1 AND ($2::text IS NULL OR r.status = $2)
          ORDER BY r.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [workspaceId, query.status ?? null],
      );
      const due = await tx.query<{ currency: string; amount: number; invoices: number; overdue: number }>(
        `SELECT i.currency, sum(i.total - i.amount_paid - ${PENDING})::float AS amount, count(*)::int AS invoices,
                count(*) FILTER (WHERE i.due_date < CURRENT_DATE)::int AS overdue
           FROM scm_vendor_invoices i
          WHERE i.workspace_id = $1 AND i.kind = 'invoice' AND i.status IN ('approved','partially_paid')
            AND i.due_date <= CURRENT_DATE + 7 AND i.total - i.amount_paid - ${PENDING} > 0.005 AND NOT ${IN_DRAFT_RUN}
          GROUP BY i.currency ORDER BY amount DESC`,
        [workspaceId],
      );
      return { ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page), baseCurrency: scope.settings.baseCurrency, dueThisWeek: due };
    });
  }

  private async loadRun(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<RunRow> {
    const rows = await tx.query<RunRow>(`SELECT ${runCols('r')} FROM scm_payment_runs r WHERE r.id = $1 AND r.workspace_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Payment run', id);
    return rows[0];
  }

  async run(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.paymentRuns);
      return this.runDetail(tx, workspaceId, id);
    });
  }

  private async runDetail(tx: SqlExecutor, workspaceId: string, id: string) {
    const head = await tx.query<Record<string, unknown>>(
      `SELECT r.created_at AS "createdAt", r.executed_at AS "executedAt", r.cancelled_at AS "cancelledAt", v.name AS "vendorName",
              ${userName('cu')} AS "createdByName", ${userName('eu')} AS "executedByName"
         FROM scm_payment_runs r
         LEFT JOIN scm_vendors v ON v.id = r.vendor_id
         LEFT JOIN core_users cu ON cu.id = r.created_by
         LEFT JOIN core_users eu ON eu.id = r.executed_by
        WHERE r.id = $1`,
      [id],
    );
    const run = await this.loadRun(tx, workspaceId, id);
    const items = await tx.query<Record<string, unknown> & { vendorId: string; amount: number; credit: number; selected: boolean; vendorName: string; bankReady: boolean }>(
      `SELECT ri.id, ri.vendor_id AS "vendorId", v.name AS "vendorName", ri.invoice_id AS "invoiceId", i.number AS "invoiceNumber",
              i.vendor_invoice_no AS "vendorInvoiceNo", i.due_date::text AS "dueDate", (i.due_date < $2::date) AS overdue, i.total::float AS "invoiceTotal",
              ri.outstanding::float AS outstanding, ri.credit::float AS credit, ri.credits, ri.amount::float AS amount, ri.selected,
              ri.payment_id AS "paymentId", p.number AS "paymentNumber", p.status AS "paymentStatus",
              (coalesce(v.bank_details->>'accountNumber', '') <> '' OR coalesce(v.bank_details->>'iban', '') <> '') AS "bankReady"
         FROM scm_payment_run_items ri
         JOIN scm_vendors v ON v.id = ri.vendor_id
         JOIN scm_vendor_invoices i ON i.id = ri.invoice_id
         LEFT JOIN scm_payments p ON p.id = ri.payment_id
        WHERE ri.run_id = $1
        ORDER BY v.name, i.due_date, i.number`,
      [id, run.payDate],
    );
    const vendors = new Map<string, { vendorId: string; vendorName: string; invoices: number; credit: number; amount: number; bankReady: boolean }>();
    for (const it of items) {
      if (!it.selected) continue;
      const v = vendors.get(it.vendorId) ?? { vendorId: it.vendorId, vendorName: it.vendorName, invoices: 0, credit: 0, amount: 0, bankReady: it.bankReady };
      v.invoices += 1;
      v.credit = money(v.credit + it.credit);
      v.amount = money(v.amount + it.amount);
      vendors.set(it.vendorId, v);
    }
    return { ...run, ...head[0], items, vendors: [...vendors.values()] };
  }

  async createRun(actor: Actor, workspaceId: string, input: z.infer<typeof runBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.paymentRuns);
      this.ctx.access.require(scope, S.paymentRuns, AccessLevel.WRITE);
      const currency = input.currency ?? scope.settings.baseCurrency;
      const payDate = input.payDate ?? todayIso();
      if (payDate < todayIso()) throw new ValidationError({ payDate: 'The payment date cannot be in the past' });

      const invoices = await tx.query<{ id: string; vendorId: string; outstanding: number }>(
        `SELECT i.id, i.vendor_id AS "vendorId", (i.total - i.amount_paid - ${PENDING})::float AS outstanding
           FROM scm_vendor_invoices i JOIN scm_vendors v ON v.id = i.vendor_id
          WHERE i.workspace_id = $1 AND i.kind = 'invoice' AND i.status IN ('approved','partially_paid') AND i.currency = $2
            AND i.due_date <= $3::date AND ($4::uuid IS NULL OR i.vendor_id = $4) AND v.status NOT IN ('blocked','blacklisted','suspended')
            AND i.total - i.amount_paid - ${PENDING} > 0.005 AND NOT ${IN_DRAFT_RUN}
          ORDER BY v.name, i.due_date, i.number`,
        [workspaceId, currency, input.dueBy, input.vendorId ?? null],
      );
      if (invoices.length === 0) throw new ConflictError('NOTHING_DUE', `No approved ${currency} invoices are due by ${input.dueBy} outside other draft runs`);

      const pools = new Map<string, { id: string; number: string; left: number }[]>();
      if (input.includeCredits) {
        const credits = await tx.query<{ id: string; number: string; vendorId: string; left: number }>(
          `SELECT c.id, c.number, c.vendor_id AS "vendorId", (c.total - c.amount_paid)::float AS left
             FROM scm_vendor_invoices c
            WHERE c.workspace_id = $1 AND c.kind = 'credit_note' AND c.status IN ('approved','partially_paid') AND c.currency = $2
              AND c.vendor_id = ANY($3::uuid[]) AND c.total - c.amount_paid > 0.005
              AND NOT EXISTS (SELECT 1 FROM scm_payment_run_items ri JOIN scm_payment_runs r ON r.id = ri.run_id
                               WHERE r.status = 'draft' AND ri.selected AND ri.credits @> jsonb_build_array(jsonb_build_object('creditNoteId', c.id::text)))
            ORDER BY c.created_at`,
          [workspaceId, currency, [...new Set(invoices.map((i) => i.vendorId))]],
        );
        for (const c of credits) pools.set(c.vendorId, [...(pools.get(c.vendorId) ?? []), { id: c.id, number: c.number, left: c.left }]);
      }

      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'payment_run', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_payment_runs (id, organization_id, workspace_id, number, pay_date, due_by, method, currency, vendor_id, include_credits, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, scope.organizationId, workspaceId, number, payDate, input.dueBy, input.method, currency, input.vendorId ?? null, input.includeCredits, input.notes ?? null, actor.userId],
      );
      for (const inv of invoices) {
        const outstanding = money(inv.outstanding);
        const allocs: CreditAlloc[] = [];
        let need = outstanding;
        for (const c of pools.get(inv.vendorId) ?? []) {
          if (need <= EPS) break;
          const take = money(Math.min(c.left, need));
          if (take <= EPS) continue;
          allocs.push({ creditNoteId: c.id, number: c.number, amount: take });
          c.left = money(c.left - take);
          need = money(need - take);
        }
        const credit = money(allocs.reduce((s, a) => s + a.amount, 0));
        await tx.query(
          `INSERT INTO scm_payment_run_items (id, run_id, workspace_id, vendor_id, invoice_id, outstanding, credit, credits, amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
          [randomUUID(), id, workspaceId, inv.vendorId, inv.id, outstanding, credit, json(allocs), money(outstanding - credit)],
        );
      }
      await this.refreshTotals(tx, id);
      await auditOf(tx, scope, 'payment_run', id, 'proposed', { dueBy: input.dueBy, payDate, currency, invoices: invoices.length }, number);
      return this.runDetail(tx, workspaceId, id);
    });
  }

  private async refreshTotals(tx: SqlExecutor, runId: string) {
    await tx.query(
      `UPDATE scm_payment_runs r SET
              total = coalesce(s.total, 0), credits_applied = coalesce(s.credit, 0), invoice_count = coalesce(s.invoices, 0), vendor_count = coalesce(s.vendors, 0), updated_at = now()
         FROM (SELECT sum(amount) AS total, sum(credit) AS credit, count(*) AS invoices, count(DISTINCT vendor_id) AS vendors
                 FROM scm_payment_run_items WHERE run_id = $1 AND selected) s
        WHERE r.id = $1`,
      [runId],
    );
  }

  async updateItem(actor: Actor, workspaceId: string, runId: string, itemId: string, patch: z.infer<typeof runItemPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.paymentRuns);
      this.ctx.access.require(scope, S.paymentRuns, AccessLevel.WRITE);
      const run = await this.loadRun(tx, workspaceId, runId, true);
      if (run.status !== 'draft') throw new ConflictError('RUN_STATE', `${run.number} is ${run.status}; only draft runs can be changed`);
      const rows = await tx.query<{ invoiceId: string; outstanding: number; credit: number; selected: boolean }>(
        `SELECT invoice_id AS "invoiceId", outstanding::float AS outstanding, credit::float AS credit, selected FROM scm_payment_run_items WHERE id = $1 AND run_id = $2`,
        [itemId, runId],
      );
      const item = rows[0];
      if (!item) throw new NotFoundError('Payment run line', itemId);
      if (patch.selected === true && !item.selected) {
        const clash = await tx.query<{ number: string }>(
          `SELECT r.number FROM scm_payment_run_items ri JOIN scm_payment_runs r ON r.id = ri.run_id
            WHERE ri.invoice_id = $1 AND ri.selected AND r.status = 'draft' AND r.id <> $2 LIMIT 1`,
          [item.invoiceId, runId],
        );
        if (clash[0]) throw new ConflictError('IN_OTHER_RUN', `This invoice is already in draft run ${clash[0].number}`);
      }
      if (patch.amount !== undefined) {
        const max = money(item.outstanding - item.credit);
        if (patch.amount > max + EPS) throw new ValidationError({ amount: `At most ${max.toFixed(2)} can be paid on this invoice after credits` });
      }
      await tx.query(`UPDATE scm_payment_run_items SET selected = coalesce($2, selected), amount = coalesce($3, amount) WHERE id = $1`,
        [itemId, patch.selected ?? null, patch.amount === undefined ? null : money(patch.amount)]);
      await this.refreshTotals(tx, runId);
      return this.runDetail(tx, workspaceId, runId);
    });
  }

  async cancelRun(actor: Actor, workspaceId: string, runId: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.paymentRuns);
      this.ctx.access.require(scope, S.paymentRuns, AccessLevel.WRITE);
      const run = await this.loadRun(tx, workspaceId, runId, true);
      if (run.status !== 'draft') throw new ConflictError('RUN_STATE', `${run.number} is ${run.status}; only draft runs can be cancelled`);
      await tx.query(`UPDATE scm_payment_runs SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [runId]);
      await auditOf(tx, scope, 'payment_run', runId, 'cancelled', {}, run.number);
      return { ok: true };
    });
  }

  /**
   * Applies each selected line's credits, then pays the rest. Payments dated today are
   * booked as paid; a future pay date leaves them scheduled until marked paid. Every
   * line is re-checked under lock, so anything paid or held since the proposal fails
   * the whole run rather than overpaying.
   */
  async executeRun(actor: Actor, workspaceId: string, runId: string, input: z.infer<typeof executeBody>) {
    const events: { paymentId: string; number: string; invoiceId: string; amount: number; vendorId: string }[] = [];
    const result = await this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.paymentRuns);
      this.ctx.access.require(scope, S.paymentRuns, AccessLevel.UPDATE, 'Executing a payment run needs payment-run update rights');
      this.ctx.access.require(scope, S.capPayments, AccessLevel.WRITE, 'Executing a payment run needs the payments permission');
      const run = await this.loadRun(tx, workspaceId, runId, true);
      if (run.status !== 'draft') throw new ConflictError('RUN_STATE', `${run.number} is already ${run.status}`);
      const items = await tx.query<{ id: string; invoiceId: string; vendorId: string; credit: number; credits: CreditAlloc[]; amount: number }>(
        `SELECT id, invoice_id AS "invoiceId", vendor_id AS "vendorId", credit::float AS credit, credits, amount::float AS amount
           FROM scm_payment_run_items WHERE run_id = $1 AND selected ORDER BY invoice_id`,
        [runId],
      );
      if (items.length === 0) throw new ConflictError('RUN_EMPTY', 'Select at least one invoice to pay');
      const paid = run.payDate <= todayIso();
      const reference = input.reference?.trim() || run.number;

      for (const it of items) {
        const inv = await this.lockDoc(tx, workspaceId, it.invoiceId);
        if (!OPEN.includes(inv.status)) {
          throw new ConflictError('RUN_STALE', `${inv.number} is now ${inv.status.replace(/_/g, ' ')}. Untick it or cancel this run and propose a new one.`);
        }
        const left = money(inv.total - inv.amountPaid - (await this.pendingPayments(tx, inv.id)));
        if (it.credit + it.amount > left + EPS) {
          throw new ConflictError('RUN_STALE', `Only ${left.toFixed(2)} is now outstanding on ${inv.number}. Untick it or cancel this run and propose a new one.`);
        }
        for (const c of it.credits) await this.applyTx(tx, scope, c.creditNoteId, inv.id, c.amount, actor.userId, runId);
        if (it.amount <= EPS) continue;

        const paymentId = randomUUID();
        const number = await nextNumber(tx, scope.organizationId, 'payment', scope.settings.prefixes);
        await tx.query(
          `INSERT INTO scm_payments (id, organization_id, workspace_id, number, invoice_id, vendor_id, amount, currency, paid_on, scheduled_for, method, reference, status, provider, created_by, payment_run_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'manual',$14,$15)`,
          [paymentId, scope.organizationId, workspaceId, number, inv.id, inv.vendorId, it.amount, inv.currency, paid ? run.payDate : null, paid ? null : run.payDate,
            run.method, reference, paid ? 'paid' : 'scheduled', actor.userId, runId],
        );
        if (paid) {
          await this.settle(tx, inv.id, it.amount);
          events.push({ paymentId, number, invoiceId: inv.id, amount: it.amount, vendorId: inv.vendorId });
        }
        await tx.query(`UPDATE scm_payment_run_items SET payment_id = $2 WHERE id = $1`, [it.id, paymentId]);
        await auditOf(tx, scope, 'payment', paymentId, paid ? 'paid' : 'scheduled', { invoiceId: inv.id, amount: it.amount, runId }, number);
      }
      await tx.query(`UPDATE scm_payment_runs SET status = 'executed', executed_at = now(), executed_by = $2, updated_at = now() WHERE id = $1`, [runId, actor.userId]);
      await auditOf(tx, scope, 'payment_run', runId, 'executed', { paid, reference }, run.number);
      return this.runDetail(tx, workspaceId, runId);
    });
    for (const e of events) this.ctx.emit(workspaceId, 'scm.payment.recorded', e);
    return result;
  }

  /** One row per vendor, for upload to the bank's bulk-payment screen. */
  async bankFile(actor: Actor, workspaceId: string, runId: string): Promise<{ fileName: string; csv: string }> {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.paymentRuns);
      this.ctx.access.require(scope, S.capPayments, AccessLevel.READ, 'The bank file needs the payments permission');
      const run = await this.loadRun(tx, workspaceId, runId);
      if (run.status !== 'executed') throw new ConflictError('RUN_STATE', 'Execute the run before downloading the bank file');
      const rows = await tx.query<{ name: string; bank: Record<string, string | null>; amount: number; invoices: string }>(
        `SELECT v.name, v.bank_details AS bank, sum(p.amount)::float AS amount, string_agg(i.vendor_invoice_no, ' ' ORDER BY i.vendor_invoice_no) AS invoices
           FROM scm_payments p JOIN scm_vendors v ON v.id = p.vendor_id JOIN scm_vendor_invoices i ON i.id = p.invoice_id
          WHERE p.payment_run_id = $1 AND p.status IN ('paid','scheduled','processing')
          GROUP BY v.id, v.name, v.bank_details ORDER BY v.name`,
        [runId],
      );
      const cell = (v: unknown) => {
        const s = String(v ?? '');
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = ['Payee', 'Account name', 'Account number', 'IFSC', 'IBAN', 'SWIFT', 'Bank', 'Branch', 'Amount', 'Currency', 'Value date', 'Reference', 'Invoices'];
      const lines = rows.map((r) => {
        const b = r.bank ?? {};
        return [r.name, b.accountName, b.accountNumber, b.ifsc, b.iban, b.swift, b.bankName, b.branch, r.amount.toFixed(2), run.currency, run.payDate, run.number, r.invoices.slice(0, 140)]
          .map(cell).join(',');
      });
      return { fileName: `${run.number}.csv`, csv: [header.join(','), ...lines].join('\n') + '\n' };
    });
  }

  // =============================== Received, not invoiced ===============================

  /**
   * Goods received vs invoiced per purchase-order line, valued at the PO's net unit
   * price (after discount, before tax). Positive = received but not billed (accrue);
   * negative = billed ahead of receipt.
   */
  async unbilled(actor: Actor, workspaceId: string, query: z.infer<typeof unbilledQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.unbilled);
      const showCost = this.ctx.access.can(scope, S.capCostView, AccessLevel.READ) || this.ctx.access.can(scope, S.invoices, AccessLevel.READ);
      const p: unknown[] = [workspaceId];
      let where = '';
      if (query.vendorId) where += ` AND po.vendor_id = $${p.push(query.vendorId)}`;
      if (query.q) where += ` AND (po.number ILIKE $${p.push(contains(query.q))} OR it.name ILIKE $${p.length} OR it.sku ILIKE $${p.length} OR v.name ILIKE $${p.length})`;
      if (query.direction === 'received') where += ` AND l.accepted_qty - l.returned_qty - l.invoiced_qty > 0.0001`;
      if (query.direction === 'invoiced') where += ` AND l.accepted_qty - l.returned_qty - l.invoiced_qty < -0.0001`;
      const rows = await tx.query<{
        lineId: string; poId: string; poNumber: string; poStatus: string; orderDate: string; vendorId: string; vendorName: string; currency: string;
        itemId: string | null; sku: string | null; itemName: string | null; description: string | null; ordered: number; received: number; invoiced: number;
        unitNet: number; lastReceiptAt: string | null;
      }>(
        `SELECT l.id AS "lineId", po.id AS "poId", po.number AS "poNumber", po.status AS "poStatus", po.order_date::text AS "orderDate",
                po.vendor_id AS "vendorId", v.name AS "vendorName", po.currency, l.item_id AS "itemId", it.sku, it.name AS "itemName", l.description,
                l.quantity::float AS ordered, (l.accepted_qty - l.returned_qty)::float AS received, l.invoiced_qty::float AS invoiced,
                (l.unit_price * (1 - coalesce(l.discount_pct, 0) / 100))::float AS "unitNet",
                (SELECT max(g.received_at) FROM scm_goods_receipts g WHERE g.po_id = po.id AND g.status = 'completed') AS "lastReceiptAt"
           FROM scm_po_lines l
           JOIN scm_purchase_orders po ON po.id = l.po_id
           JOIN scm_vendors v ON v.id = po.vendor_id
           LEFT JOIN scm_items it ON it.id = l.item_id
          WHERE l.workspace_id = $1 AND po.deleted_at IS NULL
            AND po.status NOT IN ('draft','pending_approval','rejected','cancelled')
            AND abs(l.accepted_qty - l.returned_qty - l.invoiced_qty) > 0.0001 ${where}
          ORDER BY v.name, po.order_date, po.number, l.line_no
          LIMIT 1000`,
        p,
      );
      const lines = rows.map((r) => {
        const diff = qty(r.received - r.invoiced);
        return { ...r, unitNet: showCost ? money(r.unitNet) : null, difference: diff, value: showCost ? money(diff * r.unitNet) : null };
      });
      type Bucket = { receivedNotInvoiced: number; invoicedNotReceived: number; lines: number };
      const byCurrency = new Map<string, Bucket>();
      const byVendor = new Map<string, Bucket & { vendorId: string; vendorName: string; currency: string }>();
      for (const l of lines) {
        const v = l.value ?? 0;
        const c = byCurrency.get(l.currency) ?? { receivedNotInvoiced: 0, invoicedNotReceived: 0, lines: 0 };
        const key = `${l.vendorId}:${l.currency}`;
        const vb = byVendor.get(key) ?? { vendorId: l.vendorId, vendorName: l.vendorName, currency: l.currency, receivedNotInvoiced: 0, invoicedNotReceived: 0, lines: 0 };
        for (const b of [c, vb]) {
          if (v >= 0) b.receivedNotInvoiced = money(b.receivedNotInvoiced + v);
          else b.invoicedNotReceived = money(b.invoicedNotReceived - v);
          b.lines += 1;
        }
        byCurrency.set(l.currency, c);
        byVendor.set(key, vb);
      }
      return {
        showCost,
        truncated: rows.length === 1000,
        totals: [...byCurrency.entries()].map(([currency, b]) => ({ currency, ...b })),
        vendors: [...byVendor.values()].sort((a, b) => b.receivedNotInvoiced + b.invoicedNotReceived - (a.receivedNotInvoiced + a.invoicedNotReceived)),
        lines,
      };
    });
  }
}
