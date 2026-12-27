import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import {
  ensureCompany,
  ensureWarehouse,
  listPosCatalog,
  listWarehouses,
  loadSellableItem,
  priceRetailLines,
  recordRetailBooks,
  restockRetail,
  retailScope,
  retailSettings,
  shipRetailStock,
  voidRetailBooks,
  workspaceActor,
} from '../commerce/unify.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { ModuleAccess } from '../platform/module-access.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { money, nextNumber, pageFrom, paged } from '../supply/common.js';
import type { StockLedger } from '../supply/ledger.js';
import type { Actor } from '../types/actor.js';

export const POS_SLUGS = {
  dashboard: 'pos.dashboard',
  register: 'pos.register',
  orders: 'pos.orders',
  sessions: 'pos.sessions',
} as const;

export const registerBody = z.object({
  name: z.string().trim().min(2).max(80),
  location: z.string().trim().max(160).nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
});
export const openSessionBody = z.object({
  registerId: z.string().uuid(),
  openingCash: z.coerce.number().min(0).default(0),
});
export const closeSessionBody = z.object({
  closingCash: z.coerce.number().min(0),
  note: z.string().trim().max(400).nullable().optional(),
});
export const checkoutBody = z.object({
  sessionId: z.string().uuid(),
  customerName: z.string().trim().max(160).nullable().optional(),
  paymentMethod: z.enum(['cash', 'card', 'upi', 'other']).default('cash'),
  tax: z.coerce.number().min(0).optional(),
  discount: z.coerce.number().min(0).default(0),
  note: z.string().trim().max(400).nullable().optional(),
  lines: z.array(z.object({
    productId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(1).max(160).optional(),
    quantity: z.coerce.number().positive(),
    unitPrice: z.coerce.number().min(0).optional(),
  })).min(1).max(80),
});
export const voidBody = z.object({
  reason: z.string().trim().max(400).nullable().optional(),
});
export const orderListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
export const sessionListQuery = orderListQuery.pick({ page: true, pageSize: true });
export const catalogQuery = z.object({
  q: z.string().trim().max(120).optional(),
});

const S = POS_SLUGS;

export class PosService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ModuleAccess,
    private readonly ledger: StockLedger,
  ) {}

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.dashboard);
      const [kpis] = await tx.query<Record<string, number>>(
        `SELECT
           (SELECT count(*) FROM pos_sessions WHERE workspace_id = $1 AND status = 'open')::int AS "openSessions",
           (SELECT count(*) FROM pos_orders WHERE workspace_id = $1 AND created_at::date = current_date AND status = 'paid')::int AS "todayOrders",
           (SELECT coalesce(sum(total),0) FROM pos_orders WHERE workspace_id = $1 AND created_at::date = current_date AND status = 'paid')::float AS "todaySales",
           (SELECT count(*) FROM pos_registers WHERE workspace_id = $1 AND deleted_at IS NULL AND is_active)::int AS registers`,
        [workspaceId],
      );
      const recent = await tx.query(
        `SELECT o.id, o.number, o.total, o.payment_method AS "paymentMethod", o.customer_name AS "customerName", o.status, o.created_at AS "createdAt"
           FROM pos_orders o WHERE o.workspace_id = $1 ORDER BY o.created_at DESC LIMIT 8`,
        [workspaceId],
      );
      return { kpis, recent };
    });
  }

  async registers(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.register);
      const items = await tx.query(
        `SELECT r.id, r.name, r.location, r.warehouse_id AS "warehouseId", r.is_active AS "isActive",
                s.id AS "openSessionId", s.opening_cash AS "openingCash"
           FROM pos_registers r
           LEFT JOIN pos_sessions s ON s.register_id = r.id AND s.status = 'open'
          WHERE r.workspace_id = $1 AND r.deleted_at IS NULL
          ORDER BY r.name`,
        [workspaceId],
      );
      return { items, warehouses: await listWarehouses(tx, workspaceId), canEdit: this.access.can(scope, S.register, AccessLevel.WRITE) };
    });
  }

  async createRegister(actor: Actor, workspaceId: string, body: z.infer<typeof registerBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.register);
      this.access.require(scope, S.register, AccessLevel.WRITE);
      const warehouseId = await ensureWarehouse(tx, scope.organizationId, workspaceId, body.warehouseId);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO pos_registers (id, organization_id, workspace_id, name, location, warehouse_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, scope.organizationId, workspaceId, body.name, body.location ?? null, warehouseId],
      );
      return { id, warehouseId };
    });
  }

  async sessions(actor: Actor, workspaceId: string, query: z.infer<typeof sessionListQuery> = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.sessions);
      const page = pageFrom(query);
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM pos_sessions WHERE workspace_id = $1`, [workspaceId]);
      const items = await tx.query(
        `SELECT s.id, s.status, s.opening_cash AS "openingCash", s.closing_cash AS "closingCash",
                s.opened_at AS "openedAt", s.closed_at AS "closedAt", s.close_note AS "closeNote", r.name AS "registerName",
                (SELECT coalesce(sum(total),0) FROM pos_orders o WHERE o.session_id = s.id AND o.status = 'paid')::float AS sales,
                (s.opening_cash + coalesce((
                   SELECT sum(o.total) FROM pos_orders o
                    WHERE o.session_id = s.id AND o.status = 'paid' AND o.payment_method = 'cash'
                 ), 0))::float AS "expectedCash"
           FROM pos_sessions s JOIN pos_registers r ON r.id = s.register_id
          WHERE s.workspace_id = $1 ORDER BY s.opened_at DESC LIMIT $2 OFFSET $3`,
        [workspaceId, page.pageSize, page.offset],
      );
      return paged(
        items.map((row) => {
          const item = row as { closingCash: number | null; expectedCash: number; status: string };
          return {
            ...item,
            variance: item.status === 'closed' && item.closingCash != null ? money(Number(item.closingCash) - Number(item.expectedCash)) : null,
          };
        }),
        counted[0]?.count ?? 0,
        page,
      );
    });
  }

  async openSession(actor: Actor, workspaceId: string, body: z.infer<typeof openSessionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.sessions);
      this.access.require(scope, S.sessions, AccessLevel.WRITE);
      const registers = await tx.query(`SELECT id FROM pos_registers WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.registerId, workspaceId]);
      if (!registers.length) throw new NotFoundError('Register');
      const open = await tx.query(`SELECT id FROM pos_sessions WHERE register_id = $1 AND status = 'open'`, [body.registerId]);
      if (open.length) throw new ConflictError('POS_SESSION_OPEN', 'This register already has an open session');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO pos_sessions (id, organization_id, workspace_id, register_id, opened_by, opening_cash)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, scope.organizationId, workspaceId, body.registerId, actor.userId, body.openingCash],
      );
      return { id };
    });
  }

  async closeSession(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof closeSessionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.sessions);
      this.access.require(scope, S.sessions, AccessLevel.WRITE);
      const rows = await tx.query<{ status: string; openingCash: number }>(
        `SELECT status, opening_cash::float AS "openingCash" FROM pos_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const session = rows[0];
      if (!session) throw new NotFoundError('Session');
      if (session.status !== 'open') throw new ConflictError('POS_SESSION_CLOSED', 'This session is already closed');
      const expectedCash = await this.expectedCash(tx, id, Number(session.openingCash));
      const closingCash = money(body.closingCash);
      await tx.query(
        `UPDATE pos_sessions SET status = 'closed', closing_cash = $2, closed_by = $3, closed_at = now(), close_note = $4 WHERE id = $1`,
        [id, closingCash, actor.userId, body.note ?? null],
      );
      return { id, expectedCash, closingCash, variance: money(closingCash - expectedCash) };
    });
  }

  async catalog(actor: Actor, workspaceId: string, query: z.infer<typeof catalogQuery> = {}) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      const warehouseId = await ensureWarehouse(tx, scope.organizationId, workspaceId);
      return listPosCatalog(tx, scope.organizationId, workspaceId, warehouseId, query.q);
    });
  }

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof orderListQuery>) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      await tx.query(
        `UPDATE pos_orders o SET status = 'paid'
           FROM crm_invoices v
          WHERE o.workspace_id = $1 AND o.invoice_id = v.id AND o.status = 'awaiting_payment' AND v.status = 'paid'`,
        [workspaceId],
      );
      const page = pageFrom(query);
      const params: unknown[] = [workspaceId];
      let where = `workspace_id = $1`;
      if (query.q) {
        params.push(`%${query.q}%`);
        where += ` AND (number ILIKE $2 OR coalesce(customer_name,'') ILIKE $2)`;
      }
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM pos_orders WHERE ${where}`, params);
      const count = counted[0]?.count ?? 0;
      params.push(page.pageSize, page.offset);
      const items = await tx.query(
        `SELECT id, number, customer_name AS "customerName", payment_method AS "paymentMethod",
                subtotal::float AS subtotal, discount::float AS discount, tax::float AS tax, total::float AS total,
                status, invoice_id AS "invoiceId", pay_token AS "payToken", created_at AS "createdAt"
           FROM pos_orders WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return paged(items, count, page);
    });
  }

  async order(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      await tx.query(
        `UPDATE pos_orders o SET status = 'paid'
           FROM crm_invoices v
          WHERE o.id = $1 AND o.workspace_id = $2 AND o.invoice_id = v.id AND o.status = 'awaiting_payment' AND v.status = 'paid'`,
        [id, workspaceId],
      );
      const rows = await tx.query(
        `SELECT o.id, o.number, o.customer_name AS "customerName", o.payment_method AS "paymentMethod",
                o.subtotal::float AS subtotal, o.discount::float AS discount, o.tax::float AS tax, o.total::float AS total,
                o.status, o.note, o.invoice_id AS "invoiceId", o.sales_order_id AS "salesOrderId", o.pay_token AS "payToken",
                o.created_at AS "createdAt", o.voided_at AS "voidedAt", s.status AS "sessionStatus", r.name AS "registerName"
           FROM pos_orders o
           JOIN pos_sessions s ON s.id = o.session_id
           JOIN pos_registers r ON r.id = s.register_id
          WHERE o.id = $1 AND o.workspace_id = $2`,
        [id, workspaceId],
      );
      const order = rows[0];
      if (!order) throw new NotFoundError('Receipt');
      const lines = await tx.query(
        `SELECT id, coalesce(item_id, product_id) AS "productId", item_id AS "itemId", name, quantity::float AS quantity, unit_price::float AS "unitPrice", line_total::float AS "lineTotal"
           FROM pos_order_lines WHERE order_id = $1 ORDER BY name`,
        [id],
      );
      return { ...order, lines };
    });
  }

  async checkout(actor: Actor, workspaceId: string, body: z.infer<typeof checkoutBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      this.access.require(scope, S.orders, AccessLevel.WRITE);
      const sessions = await tx.query<{ id: string; status: string; warehouseId: string | null }>(
        `SELECT s.id, s.status, r.warehouse_id AS "warehouseId"
           FROM pos_sessions s JOIN pos_registers r ON r.id = s.register_id
          WHERE s.id = $1 AND s.workspace_id = $2 FOR UPDATE OF s`,
        [body.sessionId, workspaceId],
      );
      const session = sessions[0];
      if (!session) throw new NotFoundError('Session');
      if (session.status !== 'open') throw new ValidationError({ sessionId: 'Open a register session before selling' });

      const warehouseId = await ensureWarehouse(tx, scope.organizationId, workspaceId, session.warehouseId);
      const settings = await retailSettings(tx, scope.organizationId, workspaceId);
      const sellable = [];
      const quantities: number[] = [];
      for (const line of body.lines) {
        if (line.productId) {
          sellable.push(await loadSellableItem(tx, scope.organizationId, workspaceId, line.productId, warehouseId, line.quantity));
          quantities.push(line.quantity);
          continue;
        }
        if (!line.name || line.unitPrice == null) throw new ValidationError({ lines: 'A custom line needs a name and a price' });
        const custom = await loadSellableItem(
          tx, scope.organizationId, workspaceId,
          (await this.ensureCustomItem(tx, scope.organizationId, workspaceId, line.name, line.unitPrice)),
          warehouseId, line.quantity,
        );
        sellable.push({ ...custom, unitPrice: money(line.unitPrice), itemType: 'service' });
        quantities.push(line.quantity);
      }

      for (const [i, item] of sellable.entries()) {
        if (item.itemType !== 'service' && item.available + 1e-9 < quantities[i]!) {
          throw new ConflictError('INSUFFICIENT_STOCK', `Not enough ${item.sku || item.name} in the till warehouse`);
        }
      }

      const priced = priceRetailLines(sellable, quantities, body.discount);
      if (body.tax != null && priced.tax === 0 && priced.lines.length) {
        const net = money(priced.subtotal - priced.discount);
        priced.lines[0]!.taxAmount = money(body.tax);
        priced.lines[0]!.taxRate = net > 0 ? Math.min(100, money((body.tax / net) * 100)) : 0;
        priced.tax = money(body.tax);
        priced.total = money(net + priced.tax);
      }
      const tax = priced.tax;
      const total = priced.total;
      const companyId = await ensureCompany(tx, workspaceId, body.customerName?.trim() || 'POS walk-in');
      const online = body.paymentMethod === 'card' || body.paymentMethod === 'upi';
      const books = await recordRetailBooks(tx, {
        organizationId: scope.organizationId,
        workspaceId,
        actor,
        companyId,
        warehouseId,
        currency: settings.baseCurrency,
        sourceNumber: 'POS',
        notes: body.note ?? null,
        lines: priced.lines,
        settle: online ? null : { method: body.paymentMethod === 'cash' ? 'cash' : 'other' },
        collectOnline: online,
      });
      const [billed] = await tx.query<{ amount: number; tax: number }>(
        `SELECT amount::float AS amount, tax_total::float AS tax FROM crm_invoices WHERE id = $1`,
        [books.invoiceId],
      );
      const billedTotal = billed?.amount ?? total;
      const billedTax = billed?.tax ?? tax;
      const settled = Boolean(books.paymentId) || !books.payToken;
      if (online && !books.payToken && !books.paymentId) {
        // No gateway: cashier collected the card/UPI tender at the till.
        const paymentId = randomUUID();
        const paymentNumber = await nextNumber(tx, scope.organizationId, 'sls_payment', { sls_payment: 'RCT' });
        await tx.query(
          `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference, received_on, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,current_date,$11)`,
          [paymentId, scope.organizationId, workspaceId, paymentNumber, companyId, books.invoiceId, billedTotal, settings.baseCurrency,
            body.paymentMethod, 'Till tender', actor.userId],
        );
        await tx.query(`UPDATE crm_invoices SET amount_paid = $2, status = 'paid', updated_at = now() WHERE id = $1`, [books.invoiceId, billedTotal]);
        books.paymentId = paymentId;
      }

      const commerceActor = await workspaceActor(tx, scope.organizationId, workspaceId, actor);
      await shipRetailStock(tx, this.ledger, retailScope(commerceActor, scope.organizationId, workspaceId, settings), {
        organizationId: scope.organizationId,
        workspaceId,
        warehouseId,
        salesOrderId: books.salesOrderId,
        salesOrderNumber: books.salesOrderNumber,
        actorId: actor.userId,
      });

      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'pos_order', { pos_order: 'POS' });
      const status = books.payToken && !books.paymentId ? 'awaiting_payment' : 'paid';
      await tx.query(
        `INSERT INTO pos_orders (id, organization_id, workspace_id, session_id, number, customer_name, payment_method, subtotal, discount, tax, total, note, created_by,
                                 warehouse_id, company_id, sales_order_id, invoice_id, payment_id, pay_token, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [id, scope.organizationId, workspaceId, body.sessionId, number, body.customerName ?? null, body.paymentMethod,
          priced.subtotal, priced.discount, billedTax, billedTotal, body.note ?? null, actor.userId, warehouseId, companyId,
          books.salesOrderId, books.invoiceId, books.paymentId, books.payToken, status],
      );
      for (const line of priced.lines) {
        await tx.query(
          `INSERT INTO pos_order_lines (id, order_id, product_id, item_id, name, quantity, unit_price, line_total)
           VALUES ($1,$2,NULL,$3,$4,$5,$6,$7)`,
          [randomUUID(), id, line.itemId, line.name, line.quantity, line.unitPrice, line.lineTotal],
        );
      }
      return {
        id, number, subtotal: priced.subtotal, discount: priced.discount, tax: billedTax, total: billedTotal,
        paymentMethod: body.paymentMethod, status, invoiceId: books.invoiceId, salesOrderId: books.salesOrderId,
        payToken: books.payToken, payPath: books.payToken ? `/pay/${books.payToken}` : null, settled,
      };
    });
  }

  async voidOrder(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof voidBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      this.access.require(scope, S.orders, AccessLevel.WRITE);
      const rows = await tx.query<{
        status: string; sessionStatus: string; note: string | null; warehouseId: string | null; invoiceId: string | null; salesOrderId: string | null;
      }>(
        `SELECT o.status, o.note, o.warehouse_id AS "warehouseId", o.invoice_id AS "invoiceId", o.sales_order_id AS "salesOrderId",
                s.status AS "sessionStatus"
           FROM pos_orders o JOIN pos_sessions s ON s.id = o.session_id
          WHERE o.id = $1 AND o.workspace_id = $2 FOR UPDATE OF o`,
        [id, workspaceId],
      );
      const order = rows[0];
      if (!order) throw new NotFoundError('Receipt');
      if (order.status === 'void') throw new ConflictError('POS_ORDER_VOID', 'This receipt is already void');
      if (order.sessionStatus !== 'open') throw new ConflictError('POS_SESSION_CLOSED', 'Close the till after voiding, or void the receipt while the session is open');
      const settings = await retailSettings(tx, scope.organizationId, workspaceId);
      const lines = await tx.query<{ itemId: string | null; quantity: number; itemType: string | null }>(
        `SELECT l.item_id AS "itemId", l.quantity::float AS quantity, i.item_type AS "itemType"
           FROM pos_order_lines l LEFT JOIN scm_items i ON i.id = l.item_id WHERE l.order_id = $1`,
        [id],
      );
      if (order.warehouseId) {
        await restockRetail(
          tx, this.ledger, retailScope(actor, scope.organizationId, workspaceId, settings),
          order.warehouseId, id, 'POS void',
          lines.filter((line) => line.itemId).map((line) => ({ itemId: line.itemId!, quantity: line.quantity, itemType: line.itemType ?? 'stock' })),
        );
      }
      await voidRetailBooks(tx, order.invoiceId);
      if (order.salesOrderId) {
        await tx.query(`UPDATE sls_orders SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [order.salesOrderId]);
      }
      const note = body.reason ? [order.note, `Void: ${body.reason}`].filter(Boolean).join('\n') : order.note;
      await tx.query(
        `UPDATE pos_orders SET status = 'void', voided_at = now(), voided_by = $2, note = $3 WHERE id = $1`,
        [id, actor.userId, note],
      );
      return { id, status: 'void' };
    });
  }

  private async expectedCash(tx: SqlExecutor, sessionId: string, openingCash: number) {
    const [row] = await tx.query<{ cash: number }>(
      `SELECT coalesce(sum(total),0)::float AS cash FROM pos_orders
        WHERE session_id = $1 AND status = 'paid' AND payment_method = 'cash'`,
      [sessionId],
    );
    return money(openingCash + Number(row?.cash ?? 0));
  }

  private async ensureCustomItem(tx: SqlExecutor, organizationId: string, workspaceId: string, name: string, unitPrice: number) {
    const sku = `POS-${name.replace(/[^A-Za-z0-9]+/g, '').slice(0, 12).toUpperCase() || 'CUSTOM'}`;
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM scm_items WHERE workspace_id = $1 AND lower(sku) = lower($2) AND deleted_at IS NULL`,
      [workspaceId, sku],
    );
    if (existing[0]) return existing[0].id;
    const created = randomUUID();
    await retailSettings(tx, organizationId, workspaceId);
    const uoms = await tx.query<{ id: string }>(`SELECT id FROM scm_uoms WHERE workspace_id = $1 LIMIT 1`, [workspaceId]);
    if (!uoms[0]) throw new ValidationError({ lines: 'Create a unit of measure in Supply before selling custom lines' });
    await tx.query(
      `INSERT INTO scm_items (id, organization_id, workspace_id, sku, qr_token, name, item_type, stock_uom_id, standard_cost, tax_rate, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,'service',$7,$8,0,true)`,
      [created, organizationId, workspaceId, `${sku}-${created.slice(0, 4)}`, randomUUID(), name, uoms[0].id, unitPrice],
    );
    return created;
  }
}
