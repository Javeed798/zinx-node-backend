import { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess } from '../../supply/access.js';
import { contains, money, pageFrom, paged, Params } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { EXPOSURE_SQL, SLS_SLUGS as S, slsAudit } from '../common.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const customerListQuery = z.object({
  view: z.enum(['all', 'on_hold', 'over_limit', 'near_limit', 'with_terms']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const termsBody = z.object({
  creditLimit: z.coerce.number().min(0).max(1e13).nullable().optional(),
  creditHold: z.boolean().optional(),
  holdReason: text(500),
  paymentTermsDays: z.coerce.number().int().min(0).max(365).nullable().optional(),
  priceListId: z.string().uuid().nullable().optional(),
  notes: text(2000),
});

export type CreditCheck = {
  limit: number | null;
  hold: boolean;
  holdReason: string | null;
  exposure: number;
  orderAmount: number;
  available: number | null;
  blocked: boolean;
  reason: string | null;
};

/** Exposure after adding `orderAmount`, and whether the account's hold or limit blocks it. */
export async function creditCheck(tx: SqlExecutor, companyId: string, orderAmount: number): Promise<CreditCheck> {
  const [row] = await tx.query<{ limit: number | null; hold: boolean | null; holdReason: string | null; exposure: number }>(
    `SELECT t.credit_limit::float AS "limit", t.credit_hold AS hold, t.hold_reason AS "holdReason", ${EXPOSURE_SQL('$1')}::float AS exposure
       FROM (SELECT $1::uuid AS company_id) c LEFT JOIN sls_customer_terms t ON t.company_id = c.company_id`,
    [companyId],
  );
  const limit = row?.limit ?? null;
  const exposure = money(row?.exposure ?? 0);
  const after = money(exposure + orderAmount);
  const hold = !!row?.hold;
  let reason: string | null = null;
  if (hold) reason = `This customer is on credit hold${row?.holdReason ? `: ${row.holdReason}` : ''}`;
  else if (limit !== null && after > limit + 0.005) {
    reason = `This order takes the customer to ${after.toFixed(2)} against a credit limit of ${limit.toFixed(2)}`;
  }
  return {
    limit,
    hold,
    holdReason: row?.holdReason ?? null,
    exposure,
    orderAmount: money(orderAmount),
    available: limit === null ? null : money(limit - exposure),
    blocked: reason !== null,
    reason,
  };
}

const CUSTOMER_COLUMNS = `
  c.id, c.name, c.email, c.lifecycle_status AS "lifecycleStatus",
  t.credit_limit::float AS "creditLimit", coalesce(t.credit_hold, false) AS "creditHold", t.hold_reason AS "holdReason",
  t.payment_terms_days AS "paymentTermsDays", t.price_list_id AS "priceListId", pl.name AS "priceListName", t.notes,
  coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v
             WHERE v.company_id = c.id AND v.status = 'sent' AND v.deleted_at IS NULL), 0)::float AS outstanding,
  coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v
             WHERE v.company_id = c.id AND v.status = 'sent' AND v.deleted_at IS NULL AND v.due_on < current_date), 0)::float AS overdue,
  coalesce((SELECT sum(n.total - n.amount_applied) FROM sls_credit_notes n WHERE n.company_id = c.id AND n.status = 'issued'), 0)::float AS "unappliedCredit",
  ${EXPOSURE_SQL('c.id')}::float AS exposure,
  t.updated_at AS "updatedAt"`;

/** Customer accounts as Sales sees them: credit limit and hold, default payment terms and price list. */
export class CustomersService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  async customers(actor: Actor, workspaceId: string, query: z.infer<typeof customerListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.customers);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = [
        'c.workspace_id = $1', 'c.deleted_at IS NULL', 'c.archived_at IS NULL',
        `(c.lifecycle_status = 'customer' OR t.company_id IS NOT NULL OR EXISTS (SELECT 1 FROM sls_orders o WHERE o.company_id = c.id))`,
      ];
      const view = query.view ?? 'all';
      if (view === 'on_hold') where.push('t.credit_hold');
      if (view === 'with_terms') where.push('t.company_id IS NOT NULL');
      if (view === 'over_limit') where.push(`t.credit_limit IS NOT NULL AND ${EXPOSURE_SQL('c.id')} > t.credit_limit`);
      if (view === 'near_limit') where.push(`t.credit_limit > 0 AND ${EXPOSURE_SQL('c.id')} >= t.credit_limit * 0.8`);
      if (query.q) where.push(`(c.name ILIKE ${p.add(contains(query.q))} OR c.email ILIKE ${p.add(contains(query.q))})`);
      const from = `crm_companies c LEFT JOIN sls_customer_terms t ON t.company_id = c.id LEFT JOIN sls_price_lists pl ON pl.id = t.price_list_id
                    WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT ${CUSTOMER_COLUMNS} FROM ${from}
          ORDER BY coalesce(t.credit_hold, false) DESC, (t.credit_limit IS NOT NULL AND ${EXPOSURE_SQL('c.id')} > t.credit_limit) DESC, c.name
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<Record<string, number>>(
        `SELECT count(*) FILTER (WHERE t.credit_hold)::int AS "onHold",
                count(*) FILTER (WHERE t.credit_limit IS NOT NULL AND ${EXPOSURE_SQL('t.company_id')} > t.credit_limit)::int AS "overLimit",
                count(*) FILTER (WHERE t.credit_limit IS NOT NULL)::int AS "withLimit",
                coalesce(sum(t.credit_limit), 0)::float AS "totalLimit"
           FROM sls_customer_terms t WHERE t.workspace_id = $1`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        canEdit: this.access.can(scope, S.customers, AccessLevel.UPDATE),
        summary,
        ...paged(items, count?.total ?? 0, page),
      };
    });
  }

  async customer(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.customers);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${CUSTOMER_COLUMNS}
           FROM crm_companies c LEFT JOIN sls_customer_terms t ON t.company_id = c.id LEFT JOIN sls_price_lists pl ON pl.id = t.price_list_id
          WHERE c.id = $1 AND c.workspace_id = $2 AND c.deleted_at IS NULL`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Customer', id);
      const orders = await tx.query(
        `SELECT o.id, o.number, o.status, o.order_date::text AS "orderDate", o.total::float AS total
           FROM sls_orders o WHERE o.company_id = $1 ORDER BY o.created_at DESC LIMIT 10`,
        [id],
      );
      const invoices = await tx.query(
        `SELECT v.id, v.invoice_number AS number, v.status, v.amount::float AS amount, (v.amount - v.amount_paid)::float AS outstanding,
                v.due_on::text AS "dueOn", (v.status = 'sent' AND v.due_on < current_date) AS overdue
           FROM crm_invoices v WHERE v.company_id = $1 AND v.deleted_at IS NULL AND v.status = 'sent'
          ORDER BY v.due_on NULLS LAST LIMIT 20`,
        [id],
      );
      const creditNotes = await tx.query(
        `SELECT n.id, n.number, n.status, n.total::float AS total, (n.total - n.amount_applied)::float AS unapplied, n.issued_on::text AS "issuedOn"
           FROM sls_credit_notes n WHERE n.company_id = $1 ORDER BY n.created_at DESC LIMIT 10`,
        [id],
      );
      const [stats] = await tx.query<Record<string, number>>(
        `SELECT coalesce(sum(coalesce(v.subtotal, v.amount)) FILTER (WHERE coalesce(v.issued_on, v.created_at::date) > current_date - 365), 0)::float AS "billed12m",
                coalesce(avg(p.received_on - coalesce(v.issued_on, v.created_at::date)) FILTER (WHERE p.method <> 'credit_note'), 0)::float AS "avgDaysToPay"
           FROM crm_invoices v LEFT JOIN sls_payments p ON p.invoice_id = v.id AND p.status = 'recorded'
          WHERE v.company_id = $1 AND v.deleted_at IS NULL AND v.status IN ('sent','paid')`,
        [id],
      );
      return {
        ...rows[0],
        currency: scope.settings.baseCurrency.toUpperCase(),
        canEdit: this.access.can(scope, S.customers, AccessLevel.UPDATE),
        stats,
        orders,
        invoices,
        creditNotes,
      };
    });
  }

  async updateTerms(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof termsBody>) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.customers);
      const company = await tx.query<{ name: string }>(
        `SELECT name FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [id, workspaceId],
      );
      if (!company[0]) throw new NotFoundError('Customer', id);
      if (body.priceListId) {
        const list = await tx.query(`SELECT 1 FROM sls_price_lists WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.priceListId, workspaceId]);
        if (!list[0]) throw new ValidationError({ priceListId: 'Unknown price list' });
      }
      if (body.creditHold && !body.holdReason?.trim()) {
        const current = await tx.query<{ holdReason: string | null }>(`SELECT hold_reason AS "holdReason" FROM sls_customer_terms WHERE company_id = $1`, [id]);
        if (!current[0]?.holdReason) throw new ValidationError({ holdReason: 'Say why the account is on hold' });
      }
      await tx.query(
        `INSERT INTO sls_customer_terms (company_id, workspace_id, credit_limit, credit_hold, hold_reason, payment_terms_days, price_list_id, notes, updated_by)
         VALUES ($1,$2,$3,coalesce($4,false),$5,$6,$7,$8,$9)
         ON CONFLICT (company_id) DO UPDATE SET
           credit_limit = CASE WHEN $10 THEN EXCLUDED.credit_limit ELSE sls_customer_terms.credit_limit END,
           credit_hold = coalesce($4, sls_customer_terms.credit_hold),
           hold_reason = CASE WHEN $4 = false THEN NULL WHEN $11 THEN EXCLUDED.hold_reason ELSE sls_customer_terms.hold_reason END,
           payment_terms_days = CASE WHEN $12 THEN EXCLUDED.payment_terms_days ELSE sls_customer_terms.payment_terms_days END,
           price_list_id = CASE WHEN $13 THEN EXCLUDED.price_list_id ELSE sls_customer_terms.price_list_id END,
           notes = CASE WHEN $14 THEN EXCLUDED.notes ELSE sls_customer_terms.notes END,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [
          id, workspaceId, body.creditLimit ?? null, body.creditHold ?? null, body.holdReason ?? null, body.paymentTermsDays ?? null,
          body.priceListId ?? null, body.notes ?? null, actor.userId,
          body.creditLimit !== undefined, body.holdReason !== undefined, body.paymentTermsDays !== undefined,
          body.priceListId !== undefined, body.notes !== undefined,
        ],
      );
      await slsAudit(tx, scope, 'sls_customer', id, body.creditHold === true ? 'credit_hold' : body.creditHold === false ? 'credit_release' : 'terms_updated',
        { ...body }, company[0].name);
    });
    return this.customer(actor, workspaceId, id);
  }

  /** Credit position of an account for an order of `amount` (shown before confirming). */
  async check(actor: Actor, workspaceId: string, id: string, amount: number) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      const company = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
      if (!company[0]) throw new NotFoundError('Customer', id);
      return creditCheck(tx, id, amount);
    });
  }
}
