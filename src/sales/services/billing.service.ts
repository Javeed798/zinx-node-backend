import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { addDaysIso, contains, money, nextNumber, pageFrom, paged, Params, qty, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { applyInvoiceTax, cancelInvoiceEinvoice, issueInvoiceEinvoice } from '../../finance/invoice-tax.js';
import { ISO_DATE, PAYMENT_METHODS, priceLine, SLS_PREFIXES, SLS_SLUGS as S, slsAudit, totals } from '../common.js';
import { INVOICED_SQL, refreshOrderStatus, STOCK_LINE_SQL, TARGET_SQL } from './orders.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const date = z.string().regex(ISO_DATE);

export const invoiceBody = z.object({
  orderId: z.string().uuid(),
  lines: z.array(z.object({ orderLineId: z.string().uuid(), quantity: z.coerce.number().min(0).max(1e9) })).max(300).optional(),
  issuedOn: date.optional(),
  dueOn: date.nullable().optional(),
  notes: text(4000),
  draft: z.boolean().default(false),
});
export const invoiceListQuery = z.object({
  status: z.enum(['draft', 'open', 'overdue', 'paid', 'void', 'all']).optional(),
  companyId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const paymentBody = z.object({
  invoiceId: z.string().uuid(),
  amount: z.coerce.number().gt(0).max(1e12),
  method: z.enum(PAYMENT_METHODS).default('bank_transfer'),
  reference: text(120),
  receivedOn: date.optional(),
  notes: text(2000),
});
export const paymentListQuery = z.object({
  status: z.enum(['recorded', 'reversed', 'all']).optional(),
  companyId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

type InvoiceRow = { id: string; number: string; status: string; amount: number; amountPaid: number; currency: string; companyId: string | null; salesOrderId: string | null };

const OUTSTANDING = `(x.amount - x.amount_paid)`;

/** Customer invoices (the CRM invoice table, now with lines and tax) and the payments received against them. */
export class BillingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  // ---- invoices

  async invoices(actor: Actor, workspaceId: string, query: z.infer<typeof invoiceListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.invoices);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['x.workspace_id = $1', 'x.deleted_at IS NULL'];
      const status = query.status ?? 'all';
      if (status === 'open') where.push(`x.status = 'sent'`);
      else if (status === 'overdue') where.push(`x.status = 'sent' AND x.due_on < current_date`);
      else if (status !== 'all') where.push(`x.status = ${p.add(status)}`);
      if (query.companyId) where.push(`x.company_id = ${p.add(query.companyId)}`);
      if (query.orderId) where.push(`x.sales_order_id = ${p.add(query.orderId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(x.invoice_number ILIKE ${t} OR c.name ILIKE ${t} OR o.number ILIKE ${t})`);
      }
      const from = `crm_invoices x LEFT JOIN crm_companies c ON c.id = x.company_id LEFT JOIN sls_orders o ON o.id = x.sales_order_id
                    WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT x.id, x.invoice_number AS number, x.status, x.company_id AS "companyId", c.name AS "customerName",
                x.sales_order_id AS "orderId", o.number AS "orderNumber", x.currency,
                coalesce(x.subtotal, x.amount)::float AS subtotal, x.tax_total::float AS "taxTotal", x.amount::float AS amount,
                x.amount_paid::float AS "amountPaid", ${OUTSTANDING}::float AS outstanding,
                coalesce(x.issued_on, x.created_at::date)::text AS "issuedOn", x.due_on::text AS "dueOn",
                CASE WHEN x.status = 'sent' AND x.due_on < current_date THEN current_date - x.due_on ELSE 0 END AS "daysOverdue",
                x.created_at AS "createdAt"
           FROM ${from}
          ORDER BY (x.status = 'draft') DESC, (x.status = 'sent') DESC, x.due_on NULLS LAST, x.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [sums] = await tx.query<{ open: number; overdue: number; draft: number }>(
        `SELECT coalesce(sum(${OUTSTANDING}) FILTER (WHERE x.status = 'sent'), 0)::float AS open,
                coalesce(sum(${OUTSTANDING}) FILTER (WHERE x.status = 'sent' AND x.due_on < current_date), 0)::float AS overdue,
                count(*) FILTER (WHERE x.status = 'draft')::int AS draft
           FROM crm_invoices x WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND upper(x.currency) = upper($2)`,
        [workspaceId, scope.settings.baseCurrency],
      );
      return { currency: scope.settings.baseCurrency, summary: sums, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async invoice(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.invoices);
      await applyInvoiceTax(tx, workspaceId, id, { currency: scope.settings.baseCurrency });
      return this.loadInvoice(tx, scope, id);
    });
  }

  /** Freight is billed once, on the first invoice raised against the order. */
  private async addFreightOnce(tx: SqlExecutor, workspaceId: string, orderId: string, invoiceId: string) {
    const [order] = await tx.query<{ freight: number; surcharge: number }>(
      `SELECT freight_amount::float AS freight, surcharge_amount::float AS surcharge FROM sls_orders WHERE id = $1`,
      [orderId],
    );
    if (!order || (order.freight <= 0 && order.surcharge <= 0)) return;
    const [prior] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM crm_invoices
        WHERE sales_order_id = $1 AND id <> $2 AND status <> 'void' AND deleted_at IS NULL`,
      [orderId, invoiceId],
    );
    if ((prior?.n ?? 0) > 0) return;
    const [line] = await tx.query<{ n: number }>(`SELECT coalesce(max(line_no), 0)::int AS n FROM sls_invoice_lines WHERE invoice_id = $1`, [invoiceId]);
    let lineNo = line?.n ?? 0;
    let extra = 0;
    for (const charge of [{ name: 'Freight', amount: order.freight }, { name: 'Surcharge', amount: order.surcharge }]) {
      if (charge.amount <= 0) continue;
      lineNo += 1;
      extra += charge.amount;
      await tx.query(
        `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, order_line_id, item_id, description, quantity, unit_price,
                                        discount_pct, tax_rate, net_amount, tax_amount)
         VALUES ($1,$2,$3,$4,NULL,NULL,$5,1,$6,0,0,$6,0)`,
        [randomUUID(), invoiceId, workspaceId, lineNo, charge.name, charge.amount],
      );
    }
    if (extra > 0) {
      await tx.query(
        `UPDATE crm_invoices SET subtotal = coalesce(subtotal, 0) + $2, amount = amount + $2, updated_at = now() WHERE id = $1`,
        [invoiceId, extra],
      );
    }
  }

  private async loadInvoice(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT x.id, x.invoice_number AS number, x.status, x.company_id AS "companyId", c.name AS "customerName", c.email AS "customerEmail",
              c.tax_registration_number AS "customerTaxNumber", trim(concat_ws(' ', ct.first_name, ct.last_name)) AS "contactName",
              x.sales_order_id AS "orderId", o.number AS "orderNumber", o.customer_po AS "customerPo", o.bill_to AS "billTo",
              x.currency, coalesce(x.subtotal, x.amount)::float AS subtotal, x.tax_total::float AS "taxTotal", x.amount::float AS amount,
              x.amount_paid::float AS "amountPaid", ${OUTSTANDING}::float AS outstanding,
              coalesce(x.issued_on, x.created_at::date)::text AS "issuedOn", x.due_on::text AS "dueOn", x.notes,
              x.place_of_supply AS "placeOfSupply", x.supply_type AS "supplyType", x.tax_regime AS "taxRegime",
              x.irn, x.irn_ack_no AS "irnAckNo", x.einvoice_status AS "einvoiceStatus", x.einvoice_qr AS "einvoiceQr",
              x.eway_bill_no AS "ewayBillNo", x.eway_valid_until::text AS "ewayValidUntil", x.reverse_charge AS "reverseCharge",
              (SELECT coalesce(sum(l.cgst_amount), 0)::float FROM sls_invoice_lines l WHERE l.invoice_id = x.id) AS "cgstTotal",
              (SELECT coalesce(sum(l.sgst_amount), 0)::float FROM sls_invoice_lines l WHERE l.invoice_id = x.id) AS "sgstTotal",
              (SELECT coalesce(sum(l.igst_amount), 0)::float FROM sls_invoice_lines l WHERE l.invoice_id = x.id) AS "igstTotal",
              CASE WHEN x.status = 'sent' AND x.due_on < current_date THEN current_date - x.due_on ELSE 0 END AS "daysOverdue",
              (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = x.workspace_id AND j.source_type = 'crm_invoice' AND j.source_id = x.id
                ORDER BY j.created_at DESC LIMIT 1) AS "journalNumber",
              x.created_at AS "createdAt"
         FROM crm_invoices x
         LEFT JOIN crm_companies c ON c.id = x.company_id
         LEFT JOIN crm_contacts ct ON ct.id = x.contact_id
         LEFT JOIN sls_orders o ON o.id = x.sales_order_id
        WHERE x.id = $1 AND x.workspace_id = $2 AND x.deleted_at IS NULL`,
      [id, scope.workspaceId],
    );
    const invoice = rows[0];
    if (!invoice) throw new NotFoundError('Invoice', id);
    const lines = await tx.query(
      `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, l.description, u.code AS uom, l.quantity::float AS quantity,
              l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", l.tax_rate::float AS "taxRate",
              l.net_amount::float AS "netAmount", l.tax_amount::float AS "taxAmount", l.hsn_code AS "hsnCode",
              l.cgst_amount::float AS "cgstAmount", l.sgst_amount::float AS "sgstAmount", l.igst_amount::float AS "igstAmount",
              l.vat_amount::float AS "vatAmount", l.sales_tax_amount::float AS "salesTaxAmount"
         FROM sls_invoice_lines l LEFT JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE l.invoice_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const payments = await tx.query(
      `SELECT p.id, p.number, p.amount::float AS amount, p.method, p.reference, p.received_on::text AS "receivedOn", p.status,
              p.credit_note_id AS "creditNoteId",
              (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = p.workspace_id AND j.source_type = 'sls_payment' AND j.source_id = p.id
                ORDER BY j.created_at DESC LIMIT 1) AS "journalNumber"
         FROM sls_payments p WHERE p.invoice_id = $1 ORDER BY p.received_on, p.created_at`,
      [id],
    );
    return { ...invoice, lines, payments };
  }

  /** Bills delivered-but-unbilled quantities of an order (services and free-text lines bill in full). */
  async createInvoice(actor: Actor, workspaceId: string, body: z.infer<typeof invoiceBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.invoices);
      const orders = await tx.query<{ id: string; number: string; status: string; companyId: string; contactId: string | null; dealId: string | null;
        currency: string; paymentTermsDays: number; ownerUserId: string | null }>(
        `SELECT id, number, status, company_id AS "companyId", contact_id AS "contactId", deal_id AS "dealId", currency,
                payment_terms_days AS "paymentTermsDays", owner_user_id AS "ownerUserId"
           FROM sls_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [body.orderId, workspaceId],
      );
      const order = orders[0];
      if (!order) throw new NotFoundError('Sales order', body.orderId);
      if (!['confirmed', 'completed'].includes(order.status)) throw new ConflictError('SLS_ORDER_STATE', `A ${order.status} order cannot be invoiced`);
      const open = await tx.query<{ id: string; itemId: string | null; description: string; unitPrice: number; discountPct: number; taxRate: number; billable: number }>(
        `SELECT l.id, l.item_id AS "itemId", l.description, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct",
                l.tax_rate::float AS "taxRate",
                (least(l.delivered_qty, ${TARGET_SQL('l', 'o')}) - ${INVOICED_SQL('l')})::float AS billable
           FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
          WHERE l.order_id = $1 ORDER BY l.line_no`,
        [order.id],
      );
      const byId = new Map(open.map((l) => [l.id, l]));
      const picks: { line: (typeof open)[number]; quantity: number }[] = [];
      if (body.lines) {
        for (const [i, req] of body.lines.entries()) {
          if (req.quantity <= 0) continue;
          const line = byId.get(req.orderLineId);
          if (!line) throw new ValidationError({ [`lines.${i}.orderLineId`]: 'Not a line of this order' });
          if (req.quantity > line.billable + 1e-9) {
            throw new ValidationError({ [`lines.${i}.quantity`]: `Only ${qty(Math.max(line.billable, 0))} can be billed (delivered and not invoiced yet)` });
          }
          picks.push({ line, quantity: qty(req.quantity) });
        }
      } else {
        for (const line of open) if (line.billable > 0) picks.push({ line, quantity: qty(line.billable) });
      }
      if (picks.length === 0) throw new ConflictError('SLS_NOTHING_TO_BILL', 'Nothing delivered is waiting to be invoiced');

      const priced = picks.map((p) => ({ ...p, unitPrice: p.line.unitPrice, discountPct: p.line.discountPct, taxRate: p.line.taxRate }));
      const t = totals(priced);
      const issuedOn = body.issuedOn ?? todayIso();
      const dueOn = body.dueOn === undefined ? addDaysIso(issuedOn, order.paymentTermsDays) : body.dueOn;
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_invoice', { ...SLS_PREFIXES, ...scope.settings.prefixes });
      await tx.query(
        `INSERT INTO crm_invoices (id, workspace_id, deal_id, company_id, contact_id, invoice_number, amount, subtotal, tax_total, currency, status,
                                   due_on, notes, owner_user_id, sales_order_id, issued_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [id, workspaceId, order.dealId, order.companyId, order.contactId, number, t.total, t.subtotal, t.tax, order.currency,
          body.draft ? 'draft' : 'sent', dueOn, body.notes ?? null, order.ownerUserId ?? actor.userId, order.id, issuedOn],
      );
      for (const [i, p] of priced.entries()) {
        const amounts = priceLine(p);
        await tx.query(
          `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, order_line_id, item_id, description, quantity, unit_price,
                                          discount_pct, tax_rate, net_amount, tax_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [randomUUID(), id, workspaceId, i + 1, p.line.id, p.line.itemId, p.line.description, p.quantity, p.unitPrice, p.discountPct,
            p.taxRate, amounts.net, amounts.tax],
        );
      }
      await this.addFreightOnce(tx, workspaceId, order.id, id);
      await applyInvoiceTax(tx, workspaceId, id, { reprice: true, issue: !body.draft, currency: order.currency });
      await refreshOrderStatus(tx, order.id);
      await slsAudit(tx, scope, 'sls_invoice', id, body.draft ? 'drafted' : 'issued', { orderId: order.id, total: t.total }, number);
      return this.loadInvoice(tx, scope, id);
    });
  }

  async issue(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.invoices);
      const invoice = await this.lockInvoice(tx, workspaceId, id);
      if (invoice.status !== 'draft') throw new ConflictError('SLS_INVOICE_STATE', `This invoice is already ${invoice.status}`);
      await tx.query(
        `UPDATE crm_invoices SET status = 'sent', issued_on = coalesce(issued_on, current_date), updated_at = now() WHERE id = $1`,
        [id],
      );
      await applyInvoiceTax(tx, workspaceId, id, { reprice: true, issue: true, currency: invoice.currency });
      await slsAudit(tx, scope, 'sls_invoice', id, 'issued', {}, invoice.number);
      return this.loadInvoice(tx, scope, id);
    });
  }

  async einvoice(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.invoices);
      await applyInvoiceTax(tx, workspaceId, id, { currency: scope.settings.baseCurrency });
      await issueInvoiceEinvoice(tx, workspaceId, id);
      await slsAudit(tx, scope, 'sls_invoice', id, 'einvoiced', {}, id);
      return this.loadInvoice(tx, scope, id);
    });
  }

  /** Voids an unpaid invoice; its order lines become billable again. */
  async voidInvoice(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.invoices);
      const invoice = await this.lockInvoice(tx, workspaceId, id);
      if (!['draft', 'sent'].includes(invoice.status)) throw new ConflictError('SLS_INVOICE_STATE', `A ${invoice.status} invoice cannot be voided`);
      if (invoice.amountPaid > 0) throw new ConflictError('SLS_INVOICE_PAID', 'Reverse the payments on this invoice first');
      await tx.query(`UPDATE crm_invoices SET status = 'void', updated_at = now() WHERE id = $1`, [id]);
      await cancelInvoiceEinvoice(tx, id);
      if (invoice.salesOrderId) await refreshOrderStatus(tx, invoice.salesOrderId);
      await slsAudit(tx, scope, 'sls_invoice', id, 'voided', {}, invoice.number);
      return this.loadInvoice(tx, scope, id);
    });
  }

  // ---- payments

  async payments(actor: Actor, workspaceId: string, query: z.infer<typeof paymentListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1'];
      if (query.status && query.status !== 'all') where.push(`p.status = ${p.add(query.status)}`);
      if (query.companyId) where.push(`p.company_id = ${p.add(query.companyId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(p.number ILIKE ${t} OR p.reference ILIKE ${t} OR c.name ILIKE ${t} OR x.invoice_number ILIKE ${t})`);
      }
      const from = `sls_payments p JOIN crm_invoices x ON x.id = p.invoice_id LEFT JOIN crm_companies c ON c.id = p.company_id
                    WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT p.id, p.number, p.status, p.amount::float AS amount, p.currency, p.method, p.reference, p.received_on::text AS "receivedOn",
                p.company_id AS "companyId", c.name AS "customerName", p.invoice_id AS "invoiceId", x.invoice_number AS "invoiceNumber",
                (SELECT j.number FROM fin_journal_entries j WHERE j.workspace_id = p.workspace_id AND j.source_type = 'sls_payment' AND j.source_id = p.id
                  ORDER BY j.created_at DESC LIMIT 1) AS "journalNumber",
                p.created_at AS "createdAt"
           FROM ${from}
          ORDER BY p.received_on DESC, p.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [sums] = await tx.query<{ month: number; last30: number }>(
        `SELECT coalesce(sum(amount) FILTER (WHERE received_on >= date_trunc('month', current_date)), 0)::float AS month,
                coalesce(sum(amount) FILTER (WHERE received_on > current_date - 30), 0)::float AS last30
           FROM sls_payments WHERE workspace_id = $1 AND status = 'recorded' AND method <> 'credit_note' AND upper(currency) = upper($2)`,
        [workspaceId, scope.settings.baseCurrency],
      );
      return { currency: scope.settings.baseCurrency, summary: sums, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async recordPayment(actor: Actor, workspaceId: string, body: z.infer<typeof paymentBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments);
      const invoice = await this.lockInvoice(tx, workspaceId, body.invoiceId);
      if (invoice.status !== 'sent') throw new ConflictError('SLS_INVOICE_STATE', `Payments can only be recorded against an open invoice (this one is ${invoice.status})`);
      const outstanding = money(invoice.amount - invoice.amountPaid);
      const amount = money(body.amount);
      if (amount > outstanding + 0.005) throw new ValidationError({ amount: `Only ${outstanding.toFixed(2)} is outstanding on ${invoice.number}` });
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_payment', { ...SLS_PREFIXES, ...scope.settings.prefixes });
      await tx.query(
        `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference,
                                   received_on, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::date, current_date),$12,$13)`,
        [id, scope.organizationId, workspaceId, number, invoice.companyId, invoice.id, amount, invoice.currency, body.method,
          body.reference ?? null, body.receivedOn ?? null, body.notes ?? null, actor.userId],
      );
      const paid = money(invoice.amountPaid + amount);
      await tx.query(
        `UPDATE crm_invoices SET amount_paid = $2, status = CASE WHEN $2 >= amount THEN 'paid' ELSE status END, updated_at = now() WHERE id = $1`,
        [invoice.id, paid],
      );
      await slsAudit(tx, scope, 'sls_payment', id, 'recorded', { invoiceId: invoice.id, amount }, number);
      return this.loadInvoice(tx, scope, invoice.id);
    });
  }

  async reversePayment(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.payments);
      const rows = await tx.query<{ id: string; number: string; status: string; amount: number; invoiceId: string; creditNoteId: string | null }>(
        `SELECT id, number, status, amount::float AS amount, invoice_id AS "invoiceId", credit_note_id AS "creditNoteId"
           FROM sls_payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const payment = rows[0];
      if (!payment) throw new NotFoundError('Payment', id);
      if (payment.status !== 'recorded') throw new ConflictError('SLS_PAYMENT_STATE', 'This payment is already reversed');
      const invoice = await this.lockInvoice(tx, workspaceId, payment.invoiceId);
      await tx.query(`UPDATE sls_payments SET status = 'reversed', reversed_at = now(), reversed_by = $2, updated_at = now() WHERE id = $1`, [id, actor.userId]);
      await tx.query(
        `UPDATE crm_invoices SET amount_paid = greatest(amount_paid - $2, 0), status = CASE WHEN status = 'paid' THEN 'sent' ELSE status END,
                updated_at = now() WHERE id = $1`,
        [invoice.id, payment.amount],
      );
      if (payment.creditNoteId) {
        await tx.query(
          `UPDATE sls_credit_notes SET amount_applied = greatest(amount_applied - $2, 0), updated_at = now() WHERE id = $1`,
          [payment.creditNoteId, payment.amount],
        );
      }
      await slsAudit(tx, scope, 'sls_payment', id, 'reversed', { invoiceId: invoice.id, amount: payment.amount }, payment.number);
      return this.loadInvoice(tx, scope, invoice.id);
    });
  }

  // ---- dashboard

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.dashboard);
      const currency = scope.settings.baseCurrency.toUpperCase();
      const canSeeCost = this.access.canSeeCost(scope);
      const [orders] = await tx.query<Record<string, number>>(
        `SELECT count(*) FILTER (WHERE o.status = 'draft')::int AS drafts,
                count(*) FILTER (WHERE o.status = 'confirmed')::int AS confirmed,
                coalesce(sum(o.total) FILTER (WHERE o.status IN ('draft','confirmed')), 0)::float AS "openValue",
                count(*) FILTER (WHERE o.status = 'confirmed' AND o.requested_date < current_date
                                   AND EXISTS (SELECT 1 FROM sls_order_lines l WHERE l.order_id = o.id AND l.delivered_qty < l.quantity))::int AS late,
                count(*) FILTER (WHERE o.status = 'confirmed' AND EXISTS (SELECT 1 FROM sls_order_lines l WHERE l.order_id = o.id AND l.delivered_qty < l.quantity))::int AS "toShip",
                coalesce(sum(o.total) FILTER (WHERE o.order_date > current_date - 30 AND o.status <> 'cancelled'), 0)::float AS "booked30"
           FROM sls_orders o WHERE o.workspace_id = $1`,
        [workspaceId],
      );
      const [lines] = await tx.query<{ toInvoice: number; backorderLines: number }>(
        `SELECT coalesce(sum(CASE WHEN l.quantity > 0 THEN (least(l.delivered_qty, ${TARGET_SQL('l', 'o')}) - ${INVOICED_SQL('l')}) * l.net_amount / l.quantity END)
                         FILTER (WHERE o.status IN ('confirmed','completed')), 0)::float AS "toInvoice",
                count(*) FILTER (WHERE o.status = 'confirmed' AND ${STOCK_LINE_SQL('l')} AND l.quantity - l.delivered_qty >
                  coalesce((SELECT sum(r.quantity - r.fulfilled_qty - r.released_qty) FROM scm_reservations r
                             WHERE r.source_type = 'sales_order' AND r.source_id = l.id AND r.status IN ('active','partially_fulfilled')), 0))::int AS "backorderLines"
           FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id WHERE o.workspace_id = $1`,
        [workspaceId],
      );
      const [ar] = await tx.query<Record<string, number>>(
        `SELECT coalesce(sum(x.amount - x.amount_paid) FILTER (WHERE x.status = 'sent'), 0)::float AS receivable,
                coalesce(sum(x.amount - x.amount_paid) FILTER (WHERE x.status = 'sent' AND x.due_on < current_date), 0)::float AS overdue,
                count(*) FILTER (WHERE x.status = 'sent' AND x.due_on < current_date)::int AS "overdueCount",
                coalesce(sum(coalesce(x.subtotal, x.amount)) FILTER (WHERE x.status IN ('sent','paid')
                  AND coalesce(x.issued_on, x.created_at::date) > current_date - 30), 0)::float AS "invoiced30"
           FROM crm_invoices x WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND upper(x.currency) = $2`,
        [workspaceId, currency],
      );
      const [cash] = await tx.query<{ collected30: number }>(
        `SELECT coalesce(sum(amount), 0)::float AS collected30 FROM sls_payments
          WHERE workspace_id = $1 AND status = 'recorded' AND method <> 'credit_note' AND received_on > current_date - 30 AND upper(currency) = $2`,
        [workspaceId, currency],
      );
      const [margin] = canSeeCost
        ? await tx.query<{ revenue: number; cogs: number }>(
          `SELECT coalesce(sum(dl.quantity * ol.net_amount / ol.quantity), 0)::float AS revenue, coalesce(sum(dl.value), 0)::float AS cogs
             FROM sls_delivery_lines dl JOIN sls_deliveries d ON d.id = dl.delivery_id JOIN sls_order_lines ol ON ol.id = dl.order_line_id
            WHERE d.workspace_id = $1 AND d.status = 'shipped' AND d.shipped_at > now() - interval '30 days'`,
          [workspaceId],
        )
        : [];
      const trend = await tx.query<{ day: string; invoiced: number; collected: number }>(
        `SELECT d::date::text AS day,
                coalesce((SELECT sum(coalesce(x.subtotal, x.amount)) FROM crm_invoices x
                           WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status IN ('sent','paid') AND upper(x.currency) = $2
                             AND coalesce(x.issued_on, x.created_at::date) = d::date), 0)::float AS invoiced,
                coalesce((SELECT sum(p.amount) FROM sls_payments p
                           WHERE p.workspace_id = $1 AND p.status = 'recorded' AND p.method <> 'credit_note' AND upper(p.currency) = $2
                             AND p.received_on = d::date), 0)::float AS collected
           FROM generate_series(current_date - 13, current_date, interval '1 day') d ORDER BY d`,
        [workspaceId, currency],
      );
      const aging = await tx.query<{ bucket: string; amount: number; count: number }>(
        `SELECT CASE WHEN x.due_on IS NULL OR x.due_on >= current_date THEN 'current'
                     WHEN current_date - x.due_on <= 30 THEN '1_30'
                     WHEN current_date - x.due_on <= 60 THEN '31_60'
                     WHEN current_date - x.due_on <= 90 THEN '61_90' ELSE '90_plus' END AS bucket,
                sum(x.amount - x.amount_paid)::float AS amount, count(*)::int AS count
           FROM crm_invoices x WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status = 'sent' AND upper(x.currency) = $2
          GROUP BY 1`,
        [workspaceId, currency],
      );
      const topCustomers = await tx.query(
        `SELECT c.id, c.name, sum(coalesce(x.subtotal, x.amount))::float AS invoiced, sum(x.amount - x.amount_paid) FILTER (WHERE x.status = 'sent')::float AS outstanding
           FROM crm_invoices x JOIN crm_companies c ON c.id = x.company_id
          WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status IN ('sent','paid') AND upper(x.currency) = $2
            AND coalesce(x.issued_on, x.created_at::date) > current_date - 90
          GROUP BY c.id, c.name ORDER BY 3 DESC LIMIT 5`,
        [workspaceId, currency],
      );
      const toShip = await tx.query(
        `SELECT o.id, o.number, c.name AS "customerName", o.requested_date::text AS "requestedDate", o.total::float AS total,
                (o.requested_date < current_date) AS late,
                sum(least(l.delivered_qty, l.quantity))::float AS delivered, sum(l.quantity)::float AS ordered
           FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id JOIN sls_order_lines l ON l.order_id = o.id
          WHERE o.workspace_id = $1 AND o.status = 'confirmed'
          GROUP BY o.id, c.name HAVING sum(least(l.delivered_qty, l.quantity)) < sum(l.quantity)
          ORDER BY o.requested_date NULLS LAST, o.created_at LIMIT 8`,
        [workspaceId],
      );
      return {
        currency,
        kpis: { ...orders, ...lines, ...ar, ...cash },
        margin: margin ? { revenue: money(margin.revenue), cogs: money(margin.cogs), margin: money(margin.revenue - margin.cogs) } : null,
        trend,
        aging,
        topCustomers,
        toShip,
      };
    });
  }

  private async lockInvoice(tx: SqlExecutor, workspaceId: string, id: string): Promise<InvoiceRow> {
    const rows = await tx.query<InvoiceRow>(
      `SELECT id, invoice_number AS number, status, amount::float AS amount, amount_paid::float AS "amountPaid", currency,
              company_id AS "companyId", sales_order_id AS "salesOrderId"
         FROM crm_invoices WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Invoice', id);
    return rows[0];
  }
}
