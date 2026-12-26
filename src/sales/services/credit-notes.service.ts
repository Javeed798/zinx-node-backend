import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, priceLine, SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const creditNoteBody = z.object({
  companyId: z.string().uuid(),
  invoiceId: z.string().uuid().nullable().optional(),
  reason: text(500),
  notes: text(4000),
  issuedOn: z.string().regex(ISO_DATE).optional(),
  lines: z.array(z.object({
    itemId: z.string().uuid().nullable().optional(),
    description: z.string().trim().min(1).max(500),
    quantity: z.coerce.number().gt(0).max(1e9).default(1),
    unitPrice: z.coerce.number().gt(0).max(1e12),
    taxRate: z.coerce.number().min(0).max(100).default(0),
  })).min(1).max(100),
  apply: z.boolean().default(true),
});
export const creditNoteListQuery = z.object({
  status: z.enum(['open', 'applied', 'issued', 'void', 'all']).optional(),
  companyId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const applyCreditBody = z.object({
  invoiceId: z.string().uuid(),
  amount: z.coerce.number().gt(0).max(1e12).optional(),
});

export type CreditLine = { itemId: string | null; description: string; quantity: number; unitPrice: number; taxRate: number; net?: number; tax?: number };

type NoteRow = { id: string; number: string; status: string; companyId: string; total: number; amountApplied: number; currency: string; returnId: string | null };

/** Issues a credit note. Lines may carry pre-computed `net`/`tax` (returns credit what the order charged). */
export async function issueCreditNote(
  tx: SqlExecutor,
  scope: SupplyScope,
  input: { companyId: string; invoiceId?: string | null; returnId?: string | null; reason?: string | null; notes?: string | null; issuedOn?: string; lines: CreditLine[] },
): Promise<string> {
  const priced = input.lines.map((l) => {
    const p = l.net !== undefined ? { net: money(l.net), tax: money(l.tax ?? 0) } : priceLine({ quantity: l.quantity, unitPrice: l.unitPrice, discountPct: 0, taxRate: l.taxRate });
    return { ...l, net: p.net, tax: p.tax };
  });
  const subtotal = money(priced.reduce((s, l) => s + l.net, 0));
  const tax = money(priced.reduce((s, l) => s + l.tax, 0));
  const total = money(subtotal + tax);
  if (total <= 0) throw new ValidationError({ lines: 'A credit note must be for more than zero' });
  const id = randomUUID();
  const number = await nextNumber(tx, scope.organizationId, 'sls_credit_note', { ...SLS_PREFIXES, ...scope.settings.prefixes });
  await tx.query(
    `INSERT INTO sls_credit_notes (id, organization_id, workspace_id, number, company_id, return_id, invoice_id, currency, subtotal, tax_total, total,
                                   reason, issued_on, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,coalesce($13::date, current_date),$14,$15)`,
    [id, scope.organizationId, scope.workspaceId, number, input.companyId, input.returnId ?? null, input.invoiceId ?? null,
      scope.settings.baseCurrency.toUpperCase(), subtotal, tax, total, input.reason ?? null, input.issuedOn ?? null, input.notes ?? null, scope.actor.userId],
  );
  for (const [i, l] of priced.entries()) {
    await tx.query(
      `INSERT INTO sls_credit_note_lines (id, credit_note_id, line_no, item_id, description, quantity, unit_price, tax_rate, net_amount, tax_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [randomUUID(), id, i + 1, l.itemId, l.description, qty(l.quantity), l.unitPrice, l.taxRate, l.net, l.tax],
    );
  }
  await slsAudit(tx, scope, 'sls_credit_note', id, 'issued', { total, returnId: input.returnId ?? null }, number);
  return id;
}

/**
 * Settles part of an open invoice with a credit note. Recorded as an `sls_payments` row with method `credit_note`
 * so the invoice's paid amount stays the single source of truth; Finance skips these (the note itself already credited AR).
 */
export async function applyCreditNote(tx: SqlExecutor, scope: SupplyScope, noteId: string, invoiceId: string, amount?: number): Promise<number> {
  const note = await lockNote(tx, scope.workspaceId, noteId);
  if (note.status !== 'issued') throw new ConflictError('SLS_CREDIT_NOTE_STATE', 'This credit note is void');
  const invoices = await tx.query<{ id: string; number: string; status: string; amount: number; amountPaid: number; companyId: string | null; currency: string }>(
    `SELECT id, invoice_number AS number, status, amount::float AS amount, amount_paid::float AS "amountPaid", company_id AS "companyId", currency
       FROM crm_invoices WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
    [invoiceId, scope.workspaceId],
  );
  const invoice = invoices[0];
  if (!invoice) throw new NotFoundError('Invoice', invoiceId);
  if (invoice.companyId !== note.companyId) throw new ValidationError({ invoiceId: 'That invoice belongs to a different customer' });
  if (invoice.status !== 'sent') throw new ConflictError('SLS_INVOICE_STATE', `Credit can only be applied to an open invoice (this one is ${invoice.status})`);
  if (invoice.currency.toUpperCase() !== note.currency.toUpperCase()) throw new ValidationError({ invoiceId: 'The invoice is in a different currency' });
  const unapplied = money(note.total - note.amountApplied);
  const outstanding = money(invoice.amount - invoice.amountPaid);
  const take = money(Math.min(amount ?? Math.min(unapplied, outstanding), unapplied, outstanding));
  if (amount !== undefined && money(amount) > take + 0.005) {
    throw new ValidationError({ amount: `At most ${take.toFixed(2)} can be applied (credit left ${unapplied.toFixed(2)}, invoice open ${outstanding.toFixed(2)})` });
  }
  if (take <= 0) throw new ConflictError('SLS_NOTHING_TO_APPLY', 'Nothing left to apply');
  const paymentId = randomUUID();
  const number = await nextNumber(tx, scope.organizationId, 'sls_payment', { ...SLS_PREFIXES, ...scope.settings.prefixes });
  await tx.query(
    `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference,
                               received_on, notes, created_by, credit_note_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'credit_note',$9,current_date,$10,$11,$12)`,
    [paymentId, scope.organizationId, scope.workspaceId, number, invoice.companyId, invoice.id, take, invoice.currency, note.number,
      `Credit note ${note.number} applied`, scope.actor.userId, note.id],
  );
  await tx.query(
    `UPDATE crm_invoices SET amount_paid = amount_paid + $2, status = CASE WHEN amount_paid + $2 >= amount THEN 'paid' ELSE status END, updated_at = now()
      WHERE id = $1`,
    [invoice.id, take],
  );
  await tx.query(`UPDATE sls_credit_notes SET amount_applied = amount_applied + $2, updated_at = now() WHERE id = $1`, [note.id, take]);
  await slsAudit(tx, scope, 'sls_credit_note', note.id, 'applied', { invoiceId: invoice.id, amount: take }, note.number);
  return take;
}

/** Applies a credit note to the customer's open invoices, preferring `preferInvoiceIds` and then the oldest due. */
export async function autoApplyCreditNote(tx: SqlExecutor, scope: SupplyScope, noteId: string, preferInvoiceIds: readonly string[] = []): Promise<number> {
  const note = await lockNote(tx, scope.workspaceId, noteId);
  const open = await tx.query<{ id: string }>(
    `SELECT id FROM crm_invoices
      WHERE company_id = $1 AND workspace_id = $2 AND status = 'sent' AND deleted_at IS NULL AND amount > amount_paid AND upper(currency) = upper($3)
      ORDER BY (id = ANY($4::uuid[])) DESC, due_on NULLS LAST, created_at`,
    [note.companyId, scope.workspaceId, note.currency, preferInvoiceIds],
  );
  let applied = 0;
  let left = money(note.total - note.amountApplied);
  for (const inv of open) {
    if (left <= 0) break;
    const took = await applyCreditNote(tx, scope, noteId, inv.id);
    applied = money(applied + took);
    left = money(left - took);
  }
  return applied;
}

async function lockNote(tx: SqlExecutor, workspaceId: string, id: string): Promise<NoteRow> {
  const rows = await tx.query<NoteRow>(
    `SELECT id, number, status, company_id AS "companyId", total::float AS total, amount_applied::float AS "amountApplied", currency, return_id AS "returnId"
       FROM sls_credit_notes WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
    [id, workspaceId],
  );
  if (!rows[0]) throw new NotFoundError('Credit note', id);
  return rows[0];
}

/** Customer credit notes: from returns or raised by hand (price adjustments, goodwill), applied against open invoices. */
export class CreditNotesService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  async notes(actor: Actor, workspaceId: string, query: z.infer<typeof creditNoteListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.creditNotes);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['n.workspace_id = $1'];
      const status = query.status ?? 'all';
      if (status === 'open') where.push(`n.status = 'issued' AND n.amount_applied < n.total`);
      else if (status === 'applied') where.push(`n.status = 'issued' AND n.amount_applied >= n.total`);
      else if (status !== 'all') where.push(`n.status = ${p.add(status)}`);
      if (query.companyId) where.push(`n.company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(n.number ILIKE ${t} OR c.name ILIKE ${t} OR n.reason ILIKE ${t})`);
      }
      const from = `sls_credit_notes n JOIN crm_companies c ON c.id = n.company_id LEFT JOIN sls_returns r ON r.id = n.return_id
                    WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT n.id, n.number, n.status, n.company_id AS "companyId", c.name AS "customerName", n.return_id AS "returnId", r.number AS "returnNumber",
                n.currency, n.subtotal::float AS subtotal, n.tax_total::float AS "taxTotal", n.total::float AS total,
                n.amount_applied::float AS "amountApplied", (n.total - n.amount_applied)::float AS unapplied,
                n.reason, n.issued_on::text AS "issuedOn", n.created_at AS "createdAt"
           FROM ${from}
          ORDER BY (n.status = 'issued' AND n.amount_applied < n.total) DESC, n.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<Record<string, number>>(
        `SELECT coalesce(sum(total - amount_applied) FILTER (WHERE status = 'issued'), 0)::float AS unapplied,
                coalesce(sum(total) FILTER (WHERE status = 'issued' AND issued_on > current_date - 30), 0)::float AS "issued30",
                count(*) FILTER (WHERE status = 'issued' AND amount_applied < total)::int AS "openCount"
           FROM sls_credit_notes WHERE workspace_id = $1 AND upper(currency) = upper($2)`,
        [workspaceId, scope.settings.baseCurrency],
      );
      return { currency: scope.settings.baseCurrency.toUpperCase(), summary, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async note(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.creditNotes);
      return this.load(tx, scope, id);
    });
  }

  async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown> & { companyId: string }>(
      `SELECT n.id, n.number, n.status, n.company_id AS "companyId", c.name AS "customerName", n.return_id AS "returnId", r.number AS "returnNumber",
              n.invoice_id AS "invoiceId", v.invoice_number AS "invoiceNumber", n.currency, n.subtotal::float AS subtotal,
              n.tax_total::float AS "taxTotal", n.total::float AS total, n.amount_applied::float AS "amountApplied",
              (n.total - n.amount_applied)::float AS unapplied, n.reason, n.notes, n.issued_on::text AS "issuedOn", n.voided_at AS "voidedAt",
              (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = n.workspace_id AND j.source_type = 'sls_credit_note' AND j.source_id = n.id
                ORDER BY j.created_at DESC LIMIT 1) AS "journalNumber",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName", n.created_at AS "createdAt"
         FROM sls_credit_notes n
         JOIN crm_companies c ON c.id = n.company_id
         LEFT JOIN sls_returns r ON r.id = n.return_id
         LEFT JOIN crm_invoices v ON v.id = n.invoice_id
         LEFT JOIN core_users u ON u.id = n.created_by
        WHERE n.id = $1 AND n.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const note = rows[0];
    if (!note) throw new NotFoundError('Credit note', id);
    const lines = await tx.query(
      `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, l.description, l.quantity::float AS quantity,
              l.unit_price::float AS "unitPrice", l.tax_rate::float AS "taxRate", l.net_amount::float AS "netAmount", l.tax_amount::float AS "taxAmount"
         FROM sls_credit_note_lines l LEFT JOIN scm_items i ON i.id = l.item_id WHERE l.credit_note_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const applications = await tx.query(
      `SELECT p.id, p.number, p.status, p.amount::float AS amount, p.received_on::text AS "appliedOn", p.invoice_id AS "invoiceId",
              v.invoice_number AS "invoiceNumber"
         FROM sls_payments p JOIN crm_invoices v ON v.id = p.invoice_id WHERE p.credit_note_id = $1 ORDER BY p.created_at`,
      [id],
    );
    const openInvoices = await tx.query(
      `SELECT v.id, v.invoice_number AS number, (v.amount - v.amount_paid)::float AS outstanding, v.due_on::text AS "dueOn"
         FROM crm_invoices v WHERE v.company_id = $1 AND v.workspace_id = $2 AND v.status = 'sent' AND v.deleted_at IS NULL AND v.amount > v.amount_paid
        ORDER BY v.due_on NULLS LAST LIMIT 50`,
      [note.companyId, scope.workspaceId],
    );
    return { ...note, canApply: this.access.can(scope, S.creditNotes, AccessLevel.UPDATE), lines, applications, openInvoices };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof creditNoteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.creditNotes);
      const company = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.companyId, workspaceId]);
      if (!company[0]) throw new ValidationError({ companyId: 'Unknown customer' });
      if (body.invoiceId) {
        const inv = await tx.query<{ companyId: string | null }>(
          `SELECT company_id AS "companyId" FROM crm_invoices WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [body.invoiceId, workspaceId],
        );
        if (!inv[0] || inv[0].companyId !== body.companyId) throw new ValidationError({ invoiceId: 'Pick an invoice of this customer' });
      }
      const id = await issueCreditNote(tx, scope, {
        companyId: body.companyId,
        invoiceId: body.invoiceId ?? null,
        reason: body.reason ?? null,
        notes: body.notes ?? null,
        issuedOn: body.issuedOn,
        lines: body.lines.map((l) => ({ itemId: l.itemId ?? null, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate })),
      });
      if (body.apply && this.access.can(scope, S.creditNotes, AccessLevel.UPDATE)) {
        await autoApplyCreditNote(tx, scope, id, body.invoiceId ? [body.invoiceId] : []);
      }
      return this.load(tx, scope, id);
    });
  }

  async apply(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof applyCreditBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.creditNotes);
      await applyCreditNote(tx, scope, id, body.invoiceId, body.amount);
      return this.load(tx, scope, id);
    });
  }

  /** Voids a credit note that has not been applied; a credited return goes back to received. */
  async voidNote(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.creditNotes);
      const note = await lockNote(tx, workspaceId, id);
      if (note.status !== 'issued') throw new ConflictError('SLS_CREDIT_NOTE_STATE', 'This credit note is already void');
      if (note.amountApplied > 0) throw new ConflictError('SLS_CREDIT_NOTE_APPLIED', 'Reverse its applications on the invoices first');
      await tx.query(`UPDATE sls_credit_notes SET status = 'void', voided_at = now(), updated_at = now() WHERE id = $1`, [id]);
      if (note.returnId) await tx.query(`UPDATE sls_returns SET status = 'received', updated_at = now() WHERE id = $1 AND status = 'credited'`, [note.returnId]);
      await slsAudit(tx, scope, 'sls_credit_note', id, 'voided', {}, note.number);
      return this.load(tx, scope, id);
    });
  }
}
