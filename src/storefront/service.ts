import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import {
  ensureCompany,
  ensureWarehouse,
  listWarehouses,
  loadSellableItem,
  markCommercePaid,
  priceRetailLines,
  recordRetailBooks,
  releaseRetailReservations,
  reserveRetailStock,
  retailScope,
  retailSettings,
  shipRetailStock,
  voidRetailBooks,
  workspaceActor,
} from '../commerce/unify.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { requireProductOrOpen, workspaceById, ModuleAccess } from '../platform/module-access.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { AVAILABLE_SQL } from '../sales/common.js';
import { money, nextNumber, pageFrom, paged } from '../supply/common.js';
import type { StockLedger } from '../supply/ledger.js';
import type { Actor } from '../types/actor.js';

export const SHP_SLUGS = {
  dashboard: 'store.dashboard',
  catalog: 'store.catalog',
  orders: 'store.orders',
  settings: 'store.settings',
} as const;

export const settingsBody = z.object({
  enabled: z.boolean().optional(),
  headline: z.string().trim().min(2).max(160).optional(),
  intro: z.string().trim().max(2000).nullable().optional(),
  taxRate: z.coerce.number().min(0).max(100).optional(),
  shippingFee: z.coerce.number().min(0).optional(),
  currency: z.string().trim().length(3).optional(),
  warehouseId: z.string().uuid().nullable().optional(),
});
export const listingBody = z.object({
  productId: z.string().uuid().optional(),
  itemId: z.string().uuid().optional(),
  published: z.boolean().optional(),
  featured: z.boolean().optional(),
}).refine((body) => Boolean(body.productId || body.itemId), { message: 'Choose an item to list' });
export const publicCheckoutBody = z.object({
  guestName: z.string().trim().min(2).max(160),
  guestEmail: z.string().trim().email().max(200),
  guestPhone: z.string().trim().max(40).nullable().optional(),
  shippingAddress: z.string().trim().max(400).nullable().optional(),
  note: z.string().trim().max(400).nullable().optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: z.coerce.number().positive() })).min(1).max(40),
  redeemPoints: z.coerce.number().int().min(0).max(1_000_000).optional(),
});
export const publicTrackQuery = z.object({
  email: z.string().trim().email().max(200),
});
export const orderStatusBody = z.object({ status: z.enum(['placed', 'paid', 'fulfilled', 'cancelled']) });
export const orderListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
export const loyaltyListQuery = orderListQuery.pick({ page: true, pageSize: true });
export const catalogListQuery = orderListQuery.pick({ q: true, page: true, pageSize: true });
export const workspaceIdParam = z.string().uuid();

const S = SHP_SLUGS;
const NEXT_STATUS: Record<string, readonly string[]> = {
  placed: ['paid', 'cancelled'],
  paid: ['fulfilled', 'cancelled'],
  fulfilled: [],
  cancelled: [],
};

export class StorefrontService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ModuleAccess,
    private readonly ledger: StockLedger,
  ) {}

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.dashboard);
      const [kpis] = await tx.query(
        `SELECT
           (SELECT count(*) FROM shp_listings WHERE workspace_id = $1 AND published)::int AS listings,
           (SELECT count(*) FROM shp_orders WHERE workspace_id = $1 AND status IN ('placed','paid'))::int AS open,
           (SELECT coalesce(sum(total),0) FROM shp_orders WHERE workspace_id = $1 AND status IN ('paid','fulfilled'))::float AS revenue,
           (SELECT count(*) FROM shp_loyalty WHERE workspace_id = $1)::int AS members`,
        [workspaceId],
      );
      return { kpis, publicPath: `/shop/${workspaceId}` };
    });
  }

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.settings);
      await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const [row] = await tx.query(
        `SELECT enabled, headline, intro, currency, tax_rate::float AS "taxRate", shipping_fee::float AS "shippingFee", warehouse_id AS "warehouseId"
           FROM shp_settings WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...row, warehouses: await listWarehouses(tx, workspaceId), publicPath: `/shop/${workspaceId}` };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof settingsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.settings);
      this.access.require(scope, S.settings, AccessLevel.UPDATE);
      await this.ensureSettings(tx, scope.organizationId, workspaceId);
      const warehouseId = body.warehouseId === undefined ? undefined : await ensureWarehouse(tx, scope.organizationId, workspaceId, body.warehouseId);
      await tx.query(
        `UPDATE shp_settings SET
           enabled = coalesce($2, enabled),
           headline = coalesce($3, headline),
           intro = CASE WHEN $4::boolean THEN $5 ELSE intro END,
           tax_rate = coalesce($6, tax_rate),
           shipping_fee = coalesce($7, shipping_fee),
           currency = coalesce($8, currency),
           warehouse_id = coalesce($9, warehouse_id),
           updated_at = now()
         WHERE workspace_id = $1`,
        [workspaceId, body.enabled ?? null, body.headline ?? null, body.intro !== undefined, body.intro ?? null, body.taxRate ?? null, body.shippingFee ?? null, body.currency?.toUpperCase() ?? null, warehouseId ?? null],
      );
      const [row] = await tx.query(
        `SELECT enabled, headline, intro, currency, tax_rate::float AS "taxRate", shipping_fee::float AS "shippingFee", warehouse_id AS "warehouseId"
           FROM shp_settings WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...row, warehouses: await listWarehouses(tx, workspaceId), publicPath: `/shop/${workspaceId}` };
    });
  }

  async catalog(actor: Actor, workspaceId: string, query: z.infer<typeof catalogListQuery> = {}) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.catalog);
      await retailSettings(tx, scope.organizationId, workspaceId);
      const warehouseId = await ensureWarehouse(tx, scope.organizationId, workspaceId);
      const params: unknown[] = [workspaceId, warehouseId];
      let itemWhere = `i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type IN ('stock','consumable','service')`;
      let crmWhere = `p.workspace_id = $1 AND p.deleted_at IS NULL AND p.active
        AND NOT EXISTS (
          SELECT 1 FROM scm_items i
           WHERE i.workspace_id = p.workspace_id AND i.deleted_at IS NULL
             AND lower(i.sku) = lower(coalesce(nullif(p.sku, ''), 'CRM-' || left(p.id::text, 8)))
        )`;
      if (query.q) {
        params.push(`%${query.q}%`);
        itemWhere += ` AND (i.name ILIKE $3 OR i.sku ILIKE $3)`;
        crmWhere += ` AND (p.name ILIKE $3 OR coalesce(p.sku, '') ILIKE $3)`;
      }
      const union = `
        SELECT DISTINCT ON (i.id) i.id, i.name, i.sku, i.description, i.item_type AS "itemType",
               CASE WHEN i.item_type = 'service' THEN NULL ELSE ${AVAILABLE_SQL('i.id', '$2')} END::float AS available,
               i.standard_cost::float AS "unitPrice",
               coalesce(l.published, false) AS published, coalesce(l.featured, false) AS featured, l.id AS "listingId"
          FROM scm_items i
          LEFT JOIN shp_listings l ON l.workspace_id = i.workspace_id AND (
            l.item_id = i.id OR l.product_id IN (
              SELECT p.id FROM crm_products p
               WHERE p.workspace_id = i.workspace_id AND p.sku IS NOT NULL AND lower(p.sku) = lower(i.sku)
            )
          )
         WHERE ${itemWhere}
         ORDER BY i.id, l.published DESC NULLS LAST
        `;
      const crmUnion = `
        SELECT p.id, p.name, p.sku, p.description, 'service' AS "itemType", NULL::float AS available,
               p.unit_price::float AS "unitPrice",
               coalesce(l.published, false) AS published, coalesce(l.featured, false) AS featured, l.id AS "listingId"
          FROM crm_products p
          LEFT JOIN shp_listings l ON l.product_id = p.id AND l.workspace_id = p.workspace_id
         WHERE ${crmWhere}`;
      const catalogSql = `(${union}) UNION ALL (${crmUnion})`;
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM (${catalogSql}) catalog`, params);
      const page = query.page ? pageFrom(query) : null;
      if (page) params.push(page.pageSize, page.offset);
      const rows = await tx.query<{ id: string; unitPrice: number }>(
        `SELECT * FROM (${catalogSql}) catalog ORDER BY name${page ? ` LIMIT $${params.length - 1} OFFSET $${params.length}` : ''}`,
        params,
      );
      const items = [];
      for (const row of rows) {
        const sellable = await loadSellableItem(tx, scope.organizationId, workspaceId, row.id, warehouseId);
        items.push({ ...row, unitPrice: sellable.unitPrice });
      }
      return page ? paged(items, counted[0]?.count ?? 0, page) : { items, total: counted[0]?.count ?? 0 };
    });
  }

  async upsertListing(actor: Actor, workspaceId: string, body: z.infer<typeof listingBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.catalog);
      this.access.require(scope, S.catalog, AccessLevel.WRITE);
      const sourceId = body.itemId ?? body.productId!;
      const item = await loadSellableItem(tx, scope.organizationId, workspaceId, sourceId, null);
      const crm = body.productId
        ? await tx.query<{ id: string }>(`SELECT id FROM crm_products WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.productId, workspaceId])
        : [];
      const productId = crm[0]?.id ?? null;
      const existing = await tx.query<{ id: string }>(
        `SELECT id FROM shp_listings WHERE workspace_id = $1 AND (item_id = $2 OR product_id = $3 OR product_id = $4)`,
        [workspaceId, item.id, productId, body.productId ?? null],
      );
      const listing = existing[0];
      if (listing) {
        await tx.query(
          `UPDATE shp_listings SET item_id = $2, product_id = coalesce(product_id, $3), published = coalesce($4, published), featured = coalesce($5, featured) WHERE id = $1`,
          [listing.id, item.id, productId, body.published ?? null, body.featured ?? null],
        );
        return { id: listing.id, itemId: item.id };
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO shp_listings (id, workspace_id, product_id, item_id, published, featured) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, workspaceId, productId, item.id, body.published ?? true, body.featured ?? false],
      );
      return { id, itemId: item.id };
    });
  }

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof orderListQuery>) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      await this.syncPaidOrders(tx, workspaceId);
      const page = pageFrom(query);
      const params: unknown[] = [workspaceId];
      let where = `workspace_id = $1`;
      if (query.q) {
        params.push(`%${query.q}%`);
        where += ` AND (number ILIKE $2 OR guest_name ILIKE $2 OR guest_email ILIKE $2)`;
      }
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM shp_orders WHERE ${where}`, params);
      const count = counted[0]?.count ?? 0;
      params.push(page.pageSize, page.offset);
      const items = await tx.query(
        `SELECT id, number, guest_name AS "guestName", guest_email AS "guestEmail",
                subtotal::float AS subtotal, tax::float AS tax, shipping::float AS shipping, total::float AS total,
                currency, status, invoice_id AS "invoiceId", sales_order_id AS "salesOrderId", pay_token AS "payToken", created_at AS "createdAt"
           FROM shp_orders WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return paged(items, count, page);
    });
  }

  async order(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      await this.syncPaidOrders(tx, workspaceId);
      const rows = await tx.query(
        `SELECT id, number, guest_name AS "guestName", guest_email AS "guestEmail", guest_phone AS "guestPhone",
                shipping_address AS "shippingAddress", note, subtotal::float AS subtotal, tax::float AS tax,
                shipping::float AS shipping, total::float AS total, currency, status, invoice_id AS "invoiceId",
                sales_order_id AS "salesOrderId", pay_token AS "payToken", created_at AS "createdAt"
           FROM shp_orders WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
      );
      const order = rows[0];
      if (!order) throw new NotFoundError('Order');
      const lines = await tx.query(
        `SELECT id, coalesce(item_id, product_id) AS "productId", item_id AS "itemId", name, quantity::float AS quantity, unit_price::float AS "unitPrice", line_total::float AS "lineTotal"
           FROM shp_order_lines WHERE order_id = $1 ORDER BY name`,
        [id],
      );
      return { ...order, lines };
    });
  }

  async setOrderStatus(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof orderStatusBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      this.access.require(scope, S.orders, AccessLevel.WRITE);
      const rows = await tx.query<{
        status: string; invoiceId: string | null; salesOrderId: string | null; warehouseId: string | null; number: string; total: number; companyId: string | null; currency: string;
      }>(
        `SELECT status, invoice_id AS "invoiceId", sales_order_id AS "salesOrderId", warehouse_id AS "warehouseId",
                number, total::float AS total, company_id AS "companyId", currency
           FROM shp_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const order = rows[0];
      if (!order) throw new NotFoundError('Order');
      if (order.status === body.status) return { id, status: body.status };
      if (!(NEXT_STATUS[order.status] ?? []).includes(body.status)) {
        throw new ConflictError('STORE_ORDER_STATUS', `A ${order.status} order cannot move to ${body.status}`);
      }
      const settings = await retailSettings(tx, scope.organizationId, workspaceId);
      const actorScope = retailScope(actor, scope.organizationId, workspaceId, settings);
      if (body.status === 'paid' && order.invoiceId) {
        const invoices = await tx.query<{ status: string; amount: number; amountPaid: number }>(
          `SELECT status, amount::float AS amount, amount_paid::float AS "amountPaid" FROM crm_invoices WHERE id = $1 FOR UPDATE`,
          [order.invoiceId],
        );
        const invoice = invoices[0];
        if (invoice && invoice.status !== 'paid') {
          const paymentId = randomUUID();
          const paymentNumber = await nextNumber(tx, scope.organizationId, 'sls_payment', { sls_payment: 'RCT' });
          const due = money(invoice.amount - invoice.amountPaid);
          await tx.query(
            `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference, received_on, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'other',$9,current_date,$10)`,
            [paymentId, scope.organizationId, workspaceId, paymentNumber, order.companyId, order.invoiceId, due, order.currency, order.number, actor.userId],
          );
          await tx.query(`UPDATE crm_invoices SET amount_paid = amount, status = 'paid', updated_at = now() WHERE id = $1`, [order.invoiceId]);
        }
        await markCommercePaid(tx, order.invoiceId);
      }
      if (body.status === 'fulfilled') {
        if (!order.salesOrderId || !order.warehouseId) throw new ConflictError('STORE_ORDER_STOCK', 'This order is missing its warehouse sales order');
        const so = await tx.query<{ number: string }>(`SELECT number FROM sls_orders WHERE id = $1`, [order.salesOrderId]);
        await shipRetailStock(tx, this.ledger, actorScope, {
          organizationId: scope.organizationId,
          workspaceId,
          warehouseId: order.warehouseId,
          salesOrderId: order.salesOrderId,
          salesOrderNumber: so[0]?.number ?? order.number,
          actorId: actor.userId,
        });
      }
      if (body.status === 'cancelled') {
        if (order.salesOrderId) await releaseRetailReservations(tx, this.ledger, actorScope, order.salesOrderId, `Cancelled ${order.number}`);
        await voidRetailBooks(tx, order.invoiceId);
      }
      await tx.query(`UPDATE shp_orders SET status = $2, updated_at = now() WHERE id = $1`, [id, body.status]);
      return { id, status: body.status };
    });
  }

  async loyalty(actor: Actor, workspaceId: string, query: z.infer<typeof loyaltyListQuery> = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      const page = pageFrom(query);
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM shp_loyalty WHERE workspace_id = $1`, [workspaceId]);
      const items = await tx.query(
        `SELECT id, email, name, points, updated_at AS "updatedAt" FROM shp_loyalty WHERE workspace_id = $1 ORDER BY points DESC LIMIT $2 OFFSET $3`,
        [workspaceId, page.pageSize, page.offset],
      );
      return paged(items, counted[0]?.count ?? 0, page);
    });
  }

  async publicHome(workspaceId: string) {
    return this.sql.run(async (tx) => {
      const shop = await this.publicShop(tx, workspaceId);
      const warehouseId = await ensureWarehouse(tx, shop.organizationId, workspaceId, shop.warehouseId);
      const listings = await tx.query<{ itemId: string | null; productId: string | null; featured: boolean }>(
        `SELECT item_id AS "itemId", product_id AS "productId", featured FROM shp_listings WHERE workspace_id = $1 AND published`,
        [workspaceId],
      );
      const products = [];
      for (const listing of listings) {
        const sourceId = listing.itemId ?? listing.productId;
        if (!sourceId) continue;
        try {
          const item = await loadSellableItem(tx, shop.organizationId, workspaceId, sourceId, warehouseId);
          if (!listing.itemId) {
            await tx.query(`UPDATE shp_listings SET item_id = $2 WHERE workspace_id = $1 AND (item_id IS NULL) AND (product_id = $3 OR item_id = $2)`, [workspaceId, item.id, listing.productId]);
          }
          products.push({
            id: item.id,
            name: item.name,
            description: item.description,
            unitPrice: item.unitPrice,
            currency: shop.currency,
            featured: listing.featured,
            available: item.itemType === 'service' ? null : item.available,
            taxRate: item.taxRate,
          });
        } catch {
          continue;
        }
      }
      products.sort((a, b) => Number(b.featured) - Number(a.featured) || a.name.localeCompare(b.name));
      return {
        workspace: { name: shop.name },
        headline: shop.headline,
        intro: shop.intro,
        currency: shop.currency,
        taxRate: shop.taxRate,
        shippingFee: shop.shippingFee,
        products,
      };
    });
  }

  async publicCheckout(workspaceId: string, body: z.infer<typeof publicCheckoutBody>) {
    return this.sql.run(async (tx) => {
      const shop = await this.publicShop(tx, workspaceId);
      const warehouseId = await ensureWarehouse(tx, shop.organizationId, workspaceId, shop.warehouseId);
      const settings = await retailSettings(tx, shop.organizationId, workspaceId);
      const sellable = [];
      const quantities: number[] = [];
      for (const line of body.lines) {
        const item = await loadSellableItem(tx, shop.organizationId, workspaceId, line.productId, warehouseId, line.quantity);
        const listed = await tx.query(
          `SELECT id FROM shp_listings
            WHERE workspace_id = $1 AND published
              AND (item_id = $2 OR product_id = $2 OR item_id = $3 OR product_id = $3)`,
          [workspaceId, line.productId, item.id],
        );
        if (!listed.length) throw new NotFoundError('Product');
        if (item.itemType !== 'service' && item.available + 1e-9 < line.quantity) {
          throw new ConflictError('INSUFFICIENT_STOCK', `${item.name} is out of stock`);
        }
        sellable.push(item);
        quantities.push(line.quantity);
      }
      const priced = priceRetailLines(sellable, quantities, 0, shop.taxRate);
      if (priced.subtotal <= 0) throw new ValidationError({ lines: 'Add at least one priced product' });
      const shipping = money(shop.shippingFee);
      const loyalty = await tx.query<{ points: number }>(
        `SELECT points FROM shp_loyalty WHERE workspace_id = $1 AND email = $2`,
        [workspaceId, body.guestEmail.toLowerCase()],
      );
      const available = loyalty[0]?.points ?? 0;
      const redeem = Math.min(body.redeemPoints ?? 0, available, Math.floor(priced.subtotal));
      if ((body.redeemPoints ?? 0) > 0 && redeem <= 0) throw new ValidationError({ redeemPoints: 'No points available to redeem' });
      const total = money(priced.total + shipping - redeem);
      const companyId = await ensureCompany(tx, workspaceId, body.guestName, body.guestEmail);
      const actor = await workspaceActor(tx, shop.organizationId, workspaceId, null);
      const books = await recordRetailBooks(tx, {
        organizationId: shop.organizationId,
        workspaceId,
        actor,
        companyId,
        warehouseId,
        currency: shop.currency,
        sourceNumber: 'WEB',
        shipTo: body.shippingAddress ?? null,
        notes: body.note ?? null,
        lines: priced.lines,
        shipping,
        settle: null,
        collectOnline: true,
      });
      if (redeem > 0) {
        await tx.query(`UPDATE sls_orders SET discount_total = $2, total = total - $2 WHERE id = $1`, [books.salesOrderId, redeem]);
        await tx.query(`UPDATE crm_invoices SET amount = amount - $2, subtotal = subtotal - $2 WHERE id = $1`, [books.invoiceId, redeem]);
      }
      const orderLines = await tx.query<{ id: string; itemId: string; quantity: number }>(
        `SELECT id, item_id AS "itemId", quantity::float AS quantity FROM sls_order_lines WHERE order_id = $1`,
        [books.salesOrderId],
      );
      await reserveRetailStock(
        tx, this.ledger, retailScope(actor, shop.organizationId, workspaceId, settings),
        { id: books.salesOrderId, number: books.salesOrderNumber, warehouseId },
        orderLines.map((line) => {
          const item = priced.lines.find((row) => row.itemId === line.itemId);
          return { lineId: line.id, itemId: line.itemId, quantity: line.quantity, itemType: item?.itemType ?? 'stock', sku: item?.sku ?? '', trackSerial: item?.trackSerial ?? false };
        }),
      );

      const id = randomUUID();
      const number = await nextNumber(tx, shop.organizationId, 'shp_order', { shp_order: 'WEB' });
      await tx.query(
        `INSERT INTO shp_orders (id, organization_id, workspace_id, number, guest_name, guest_email, guest_phone, shipping_address, subtotal, tax, shipping, total, currency, note,
                                 company_id, warehouse_id, sales_order_id, invoice_id, pay_token, loyalty_points_redeemed, loyalty_discount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
        [id, shop.organizationId, workspaceId, number, body.guestName, body.guestEmail, body.guestPhone ?? null, body.shippingAddress ?? null,
          priced.subtotal, priced.tax, shipping, total, shop.currency, body.note ?? null, companyId, warehouseId, books.salesOrderId, books.invoiceId, books.payToken, redeem, redeem],
      );
      for (const line of priced.lines) {
        await tx.query(
          `INSERT INTO shp_order_lines (id, order_id, product_id, item_id, name, quantity, unit_price, line_total) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7)`,
          [randomUUID(), id, line.itemId, line.name, line.quantity, line.unitPrice, line.lineTotal],
        );
      }
      if (redeem > 0) {
        await tx.query(`UPDATE shp_loyalty SET points = points - $3, updated_at = now() WHERE workspace_id = $1 AND email = $2`, [
          workspaceId,
          body.guestEmail.toLowerCase(),
          redeem,
        ]);
      }
      const points = Math.floor(priced.subtotal - redeem);
      await tx.query(
        `INSERT INTO shp_loyalty (id, workspace_id, email, name, points)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (workspace_id, email) DO UPDATE SET points = shp_loyalty.points + EXCLUDED.points, name = coalesce(EXCLUDED.name, shp_loyalty.name), updated_at = now()`,
        [randomUUID(), workspaceId, body.guestEmail.toLowerCase(), body.guestName, points],
      );
      return {
        id, number, subtotal: priced.subtotal, tax: priced.tax, shipping, total, currency: shop.currency, status: 'placed',
        payToken: books.payToken, payPath: books.payToken ? `/pay/${books.payToken}` : null, invoiceId: books.invoiceId,
        loyaltyRedeemed: redeem, loyaltyEarned: points,
      };
    });
  }

  async publicLoyalty(workspaceId: string, email: string) {
    return this.sql.read(async (tx) => {
      await this.publicShop(tx, workspaceId);
      const rows = await tx.query<{ points: number; name: string | null }>(
        `SELECT points, name FROM shp_loyalty WHERE workspace_id = $1 AND email = $2`,
        [workspaceId, email.trim().toLowerCase()],
      );
      return { email: email.trim().toLowerCase(), points: rows[0]?.points ?? 0, name: rows[0]?.name ?? null };
    });
  }

  async publicTrack(workspaceId: string, number: string, email: string) {
    return this.sql.run(async (tx) => {
      await this.publicShop(tx, workspaceId);
      await this.syncPaidOrders(tx, workspaceId);
      const rows = await tx.query(
        `SELECT number, status, subtotal::float AS subtotal, tax::float AS tax, shipping::float AS shipping, total::float AS total, currency,
                pay_token AS "payToken", created_at AS "createdAt"
           FROM shp_orders
          WHERE workspace_id = $1 AND number = $2 AND lower(guest_email) = lower($3)`,
        [workspaceId, number.trim().toUpperCase(), email],
      );
      const order = rows[0] as { number: string; payToken: string | null } | undefined;
      if (!order) throw new NotFoundError('Order');
      const lines = await tx.query(
        `SELECT l.name, l.quantity::float AS quantity, l.line_total::float AS "lineTotal"
           FROM shp_order_lines l JOIN shp_orders o ON o.id = l.order_id
          WHERE o.workspace_id = $1 AND o.number = $2`,
        [workspaceId, order.number],
      );
      return { ...order, lines, payPath: order.payToken ? `/pay/${order.payToken}` : null };
    });
  }

  private async syncPaidOrders(tx: SqlExecutor, workspaceId: string) {
    await tx.query(
      `UPDATE shp_orders o SET status = 'paid', updated_at = now()
         FROM crm_invoices v
        WHERE o.workspace_id = $1 AND o.invoice_id = v.id AND o.status = 'placed' AND v.status = 'paid'`,
      [workspaceId],
    );
    await tx.query(
      `UPDATE pos_orders o SET status = 'paid'
         FROM crm_invoices v
        WHERE o.workspace_id = $1 AND o.invoice_id = v.id AND o.status = 'awaiting_payment' AND v.status = 'paid'`,
      [workspaceId],
    );
  }

  private async ensureSettings(tx: SqlExecutor, organizationId: string, workspaceId: string) {
    await tx.query(
      `INSERT INTO shp_settings (workspace_id, organization_id) VALUES ($1,$2) ON CONFLICT (workspace_id) DO NOTHING`,
      [workspaceId, organizationId],
    );
  }

  private async publicShop(tx: SqlExecutor, workspaceId: string) {
    const workspace = await workspaceById(tx, workspaceId);
    await requireProductOrOpen(tx, workspaceId, 'shp', 'Store');
    const rows = await tx.query<{ enabled: boolean; headline: string; intro: string | null; currency: string; taxRate: number; shippingFee: number; warehouseId: string | null }>(
      `SELECT enabled, headline, intro, currency, tax_rate::float AS "taxRate", shipping_fee::float AS "shippingFee", warehouse_id AS "warehouseId" FROM shp_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    if (!rows[0]?.enabled) throw new NotFoundError('Store');
    return { ...workspace, ...rows[0] };
  }
}
