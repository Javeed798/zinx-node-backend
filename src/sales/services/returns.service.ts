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
import type { Movement, StockLedger } from '../../supply/ledger.js';
import type { Actor } from '../../types/actor.js';
import { priceLine, RETURN_REASONS, RETURN_SOURCE, RETURNED_SQL, SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';
import { postContext } from '../stock.js';
import { autoApplyCreditNote, issueCreditNote } from './credit-notes.service.js';
import { INVOICED_SQL, STOCK_LINE_SQL } from './orders.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const returnBody = z.object({
  orderId: z.string().uuid(),
  warehouseId: z.string().uuid().optional(),
  reason: z.enum(RETURN_REASONS).default('other'),
  notes: text(4000),
  lines: z.array(z.object({
    orderLineId: z.string().uuid(),
    quantity: z.coerce.number().gt(0).max(1e9),
    restock: z.boolean().default(true),
  })).min(1).max(300),
});
export const returnListQuery = z.object({
  status: z.enum(['draft', 'received', 'credited', 'cancelled', 'open', 'all']).optional(),
  companyId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const creditReturnBody = z.object({ apply: z.boolean().default(true) });

type ReturnRow = { id: string; number: string; status: string; orderId: string; orderNumber: string; companyId: string; warehouseId: string };

/**
 * Customer returns (RMA) against a sales order. Only invoiced goods can come back; receiving puts restockable
 * lines back on hand at the cost they left at, and crediting issues a credit note for what the order charged.
 */
export class ReturnsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly ledger: StockLedger,
  ) {}

  async returns(actor: Actor, workspaceId: string, query: z.infer<typeof returnListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.returns);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['r.workspace_id = $1'];
      const status = query.status ?? 'all';
      if (status === 'open') where.push(`r.status IN ('draft','received')`);
      else if (status !== 'all') where.push(`r.status = ${p.add(status)}`);
      if (query.companyId) where.push(`r.company_id = ${p.add(query.companyId)}`);
      if (query.orderId) where.push(`r.order_id = ${p.add(query.orderId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(r.number ILIKE ${t} OR c.name ILIKE ${t} OR o.number ILIKE ${t})`);
      }
      const from = `sls_returns r JOIN crm_companies c ON c.id = r.company_id JOIN sls_orders o ON o.id = r.order_id
                    WHERE ${where.join(' AND ')}`;
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${from}`, p.values);
      const items = await tx.query(
        `SELECT r.id, r.number, r.status, r.reason, r.company_id AS "companyId", c.name AS "customerName", r.order_id AS "orderId",
                o.number AS "orderNumber", r.currency, r.total::float AS total,
                (SELECT sum(quantity)::float FROM sls_return_lines WHERE return_id = r.id) AS quantity,
                (SELECT n.number FROM sls_credit_notes n WHERE n.return_id = r.id AND n.status = 'issued' LIMIT 1) AS "creditNoteNumber",
                r.received_at AS "receivedAt", r.created_at AS "createdAt"
           FROM ${from}
          ORDER BY (r.status = 'draft') DESC, (r.status = 'received') DESC, r.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<Record<string, number>>(
        `SELECT count(*) FILTER (WHERE status = 'draft')::int AS awaiting, count(*) FILTER (WHERE status = 'received')::int AS "toCredit",
                coalesce(sum(total) FILTER (WHERE status IN ('received','credited') AND received_at > now() - interval '30 days'), 0)::float AS "returned30"
           FROM sls_returns WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency.toUpperCase(), summary, ...paged(items, count?.total ?? 0, page) };
    });
  }

  async returnOf(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.returns);
      return this.load(tx, scope, id);
    });
  }

  /** Lines of an order that can still come back: invoiced and not already on a return. */
  async returnable(actor: Actor, workspaceId: string, orderId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.returns);
      const orders = await tx.query<{ id: string; number: string; status: string; customerName: string; warehouseId: string; currency: string }>(
        `SELECT o.id, o.number, o.status, c.name AS "customerName", o.warehouse_id AS "warehouseId", o.currency
           FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id WHERE o.id = $1 AND o.workspace_id = $2`,
        [orderId, workspaceId],
      );
      if (!orders[0]) throw new NotFoundError('Sales order', orderId);
      const lines = await this.openLines(tx, orderId);
      return { ...orders[0], lines };
    });
  }

  private openLines(tx: SqlExecutor, orderId: string) {
    return tx.query<{ id: string; itemId: string | null; sku: string | null; description: string; quantity: number; invoicedQty: number; returnedQty: number;
      returnable: number; unitPrice: number; discountPct: number; taxRate: number; stock: boolean; unitCost: number }>(
      `SELECT l.id, l.item_id AS "itemId", i.sku, l.description, l.quantity::float AS quantity, ${INVOICED_SQL('l')}::float AS "invoicedQty",
              ${RETURNED_SQL('l')}::float AS "returnedQty", greatest(${INVOICED_SQL('l')} - ${RETURNED_SQL('l')}, 0)::float AS returnable,
              l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", l.tax_rate::float AS "taxRate",
              ${STOCK_LINE_SQL('l')} AS stock,
              CASE WHEN l.delivered_qty > 0 THEN l.cogs_value / l.delivered_qty ELSE 0 END::float AS "unitCost"
         FROM sls_order_lines l LEFT JOIN scm_items i ON i.id = l.item_id WHERE l.order_id = $1 ORDER BY l.line_no`,
      [orderId],
    );
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof returnBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.returns);
      const orders = await tx.query<{ id: string; number: string; status: string; companyId: string; warehouseId: string; currency: string }>(
        `SELECT id, number, status, company_id AS "companyId", warehouse_id AS "warehouseId", currency
           FROM sls_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [body.orderId, workspaceId],
      );
      const order = orders[0];
      if (!order) throw new NotFoundError('Sales order', body.orderId);
      if (!['confirmed', 'completed'].includes(order.status)) throw new ConflictError('SLS_ORDER_STATE', `Nothing can be returned on a ${order.status} order`);
      const warehouseId = body.warehouseId ?? order.warehouseId;
      if (body.warehouseId) {
        const wh = await tx.query(`SELECT 1 FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [warehouseId, workspaceId]);
        if (!wh[0]) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
      }
      const open = new Map((await this.openLines(tx, order.id)).map((l) => [l.id, l]));
      const seen = new Set<string>();
      const lines = body.lines.map((req, i) => {
        const line = open.get(req.orderLineId);
        if (!line) throw new ValidationError({ [`lines.${i}.orderLineId`]: 'Not a line of this order' });
        if (seen.has(line.id)) throw new ValidationError({ [`lines.${i}.orderLineId`]: 'This line is listed twice' });
        seen.add(line.id);
        if (req.quantity > line.returnable + 1e-9) {
          throw new ValidationError({ [`lines.${i}.quantity`]: `Only ${qty(line.returnable)} of ${line.sku ?? line.description} can be returned (invoiced, not already returned)` });
        }
        const priced = priceLine({ quantity: req.quantity, unitPrice: line.unitPrice, discountPct: line.discountPct, taxRate: line.taxRate });
        return { req, line, restock: req.restock && line.stock, priced };
      });
      const subtotal = money(lines.reduce((s, l) => s + l.priced.net, 0));
      const tax = money(lines.reduce((s, l) => s + l.priced.tax, 0));
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'sls_return', { ...SLS_PREFIXES, ...scope.settings.prefixes });
      await tx.query(
        `INSERT INTO sls_returns (id, organization_id, workspace_id, number, order_id, company_id, warehouse_id, reason, notes, currency, subtotal, tax_total,
                                  total, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, scope.organizationId, workspaceId, number, order.id, order.companyId, warehouseId, body.reason, body.notes ?? null, order.currency,
          subtotal, tax, money(subtotal + tax), actor.userId],
      );
      for (const l of lines) {
        const unitCost = l.restock ? l.line.unitCost : 0;
        await tx.query(
          `INSERT INTO sls_return_lines (id, return_id, workspace_id, order_line_id, item_id, description, quantity, restock, unit_price, discount_pct,
                                         tax_rate, net_amount, tax_amount, unit_cost, value)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [randomUUID(), id, workspaceId, l.line.id, l.line.itemId, l.line.description, qty(l.req.quantity), l.restock, l.line.unitPrice,
            l.line.discountPct, l.line.taxRate, l.priced.net, l.priced.tax, unitCost, money(unitCost * l.req.quantity)],
        );
      }
      await slsAudit(tx, scope, 'sls_return', id, 'created', { orderId: order.id, total: money(subtotal + tax) }, number);
      return this.load(tx, scope, id);
    });
  }

  /** Goods arrived back: restockable lines go on hand in the return warehouse at the cost they shipped at. */
  async receive(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.returns);
      const ret = await this.lock(tx, workspaceId, id);
      if (ret.status !== 'draft') throw new ConflictError('SLS_RETURN_STATE', `This return is already ${ret.status}`);
      const lines = await tx.query<{ id: string; itemId: string; quantity: number; unitCost: number }>(
        `SELECT id, item_id AS "itemId", quantity::float AS quantity, unit_cost::float AS "unitCost"
           FROM sls_return_lines WHERE return_id = $1 AND restock AND item_id IS NOT NULL`,
        [id],
      );
      const movements: Movement[] = lines.map((l) => ({
        itemId: l.itemId, warehouseId: ret.warehouseId, locationId: null, batchId: null, bucket: 'on_hand', quantity: l.quantity,
        unitCost: l.unitCost > 0 ? l.unitCost : null, movementType: 'customer_return', reasonCode: 'customer_return',
        reason: `Returned on ${ret.number} against ${ret.orderNumber}`, sourceType: RETURN_SOURCE, sourceId: id, sourceLineId: l.id, sourceRef: ret.number,
      }));
      if (movements.length) await this.ledger.post(tx, postContext(scope), movements);
      const value = money(lines.reduce((s, l) => s + l.quantity * l.unitCost, 0));
      await tx.query(
        `UPDATE sls_returns SET status = 'received', received_at = now(), received_by = $2, restock_value = $3, updated_at = now() WHERE id = $1`,
        [id, actor.userId, value],
      );
      await slsAudit(tx, scope, 'sls_return', id, 'received', { restocked: lines.length, value }, ret.number);
      return this.load(tx, scope, id);
    });
  }

  /** Issues the credit note for a received return and, by default, applies it to the customer's open invoices. */
  async credit(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof creditReturnBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.returns, [S.creditNotes]);
      const ret = await this.lock(tx, workspaceId, id);
      if (ret.status !== 'received') throw new ConflictError('SLS_RETURN_STATE', ret.status === 'draft' ? 'Receive the goods before crediting' : `This return is already ${ret.status}`);
      const lines = await tx.query<{ itemId: string | null; description: string; quantity: number; unitPrice: number; discountPct: number; taxRate: number;
        net: number; tax: number }>(
        `SELECT item_id AS "itemId", description, quantity::float AS quantity, unit_price::float AS "unitPrice", discount_pct::float AS "discountPct",
                tax_rate::float AS "taxRate", net_amount::float AS net, tax_amount::float AS tax
           FROM sls_return_lines WHERE return_id = $1 ORDER BY id`,
        [id],
      );
      const noteId = await issueCreditNote(tx, scope, {
        companyId: ret.companyId,
        returnId: id,
        reason: `Return ${ret.number} on ${ret.orderNumber}`,
        lines: lines.map((l) => ({
          itemId: l.itemId, description: l.description, quantity: l.quantity,
          unitPrice: l.quantity > 0 ? money(l.net / l.quantity) : l.unitPrice, taxRate: l.taxRate, net: l.net, tax: l.tax,
        })),
      });
      await tx.query(`UPDATE sls_returns SET status = 'credited', updated_at = now() WHERE id = $1`, [id]);
      if (body.apply) {
        const orderInvoices = await tx.query<{ id: string }>(`SELECT id FROM crm_invoices WHERE sales_order_id = $1 AND deleted_at IS NULL`, [ret.orderId]);
        await autoApplyCreditNote(tx, scope, noteId, orderInvoices.map((r) => r.id));
      }
      await slsAudit(tx, scope, 'sls_return', id, 'credited', { creditNoteId: noteId }, ret.number);
      return this.load(tx, scope, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.returns);
      const ret = await this.lock(tx, workspaceId, id);
      if (ret.status !== 'draft') throw new ConflictError('SLS_RETURN_STATE', 'Only a return that has not been received can be cancelled');
      await tx.query(`UPDATE sls_returns SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_return', id, 'cancelled', {}, ret.number);
      return this.load(tx, scope, id);
    });
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT r.id, r.number, r.status, r.reason, r.notes, r.company_id AS "companyId", c.name AS "customerName", r.order_id AS "orderId",
              o.number AS "orderNumber", r.warehouse_id AS "warehouseId", w.name AS "warehouseName", r.currency, r.subtotal::float AS subtotal,
              r.tax_total::float AS "taxTotal", r.total::float AS total, r.restock_value::float AS "restockValue",
              r.received_at AS "receivedAt", trim(concat_ws(' ', ru.first_name, ru.last_name)) AS "receivedByName",
              r.cancelled_at AS "cancelledAt", r.created_at AS "createdAt", trim(concat_ws(' ', cu.first_name, cu.last_name)) AS "createdByName"
         FROM sls_returns r
         JOIN crm_companies c ON c.id = r.company_id
         JOIN sls_orders o ON o.id = r.order_id
         JOIN scm_warehouses w ON w.id = r.warehouse_id
         LEFT JOIN core_users ru ON ru.id = r.received_by
         LEFT JOIN core_users cu ON cu.id = r.created_by
        WHERE r.id = $1 AND r.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const ret = rows[0];
    if (!ret) throw new NotFoundError('Return', id);
    const canSeeCost = this.access.canSeeCost(scope);
    const lines = await tx.query<Record<string, unknown>>(
      `SELECT l.id, l.order_line_id AS "orderLineId", l.item_id AS "itemId", i.sku, u.code AS uom, l.description, l.quantity::float AS quantity,
              l.restock, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", l.tax_rate::float AS "taxRate",
              l.net_amount::float AS "netAmount", l.tax_amount::float AS "taxAmount", l.unit_cost::float AS "unitCost", l.value::float AS value
         FROM sls_return_lines l LEFT JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE l.return_id = $1 ORDER BY l.description`,
      [id],
    );
    const creditNotes = await tx.query(
      `SELECT id, number, status, total::float AS total, amount_applied::float AS "amountApplied", issued_on::text AS "issuedOn"
         FROM sls_credit_notes WHERE return_id = $1 ORDER BY created_at`,
      [id],
    );
    return {
      ...ret,
      restockValue: canSeeCost ? ret.restockValue : null,
      canManage: this.access.can(scope, S.returns, AccessLevel.UPDATE),
      lines: canSeeCost ? lines : lines.map((l) => ({ ...l, unitCost: null, value: null })),
      creditNotes,
    };
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<ReturnRow> {
    const rows = await tx.query<ReturnRow>(
      `SELECT r.id, r.number, r.status, r.order_id AS "orderId", o.number AS "orderNumber", r.company_id AS "companyId", r.warehouse_id AS "warehouseId"
         FROM sls_returns r JOIN sls_orders o ON o.id = r.order_id WHERE r.id = $1 AND r.workspace_id = $2 FOR UPDATE OF r`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Return', id);
    return rows[0];
  }
}
