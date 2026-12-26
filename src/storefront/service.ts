import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import { requireProductOrOpen, workspaceById, ModuleAccess } from '../platform/module-access.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { nextNumber, pageFrom, paged } from '../supply/common.js';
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
});
export const listingBody = z.object({
  productId: z.string().uuid(),
  published: z.boolean().optional(),
  featured: z.boolean().optional(),
});
export const publicCheckoutBody = z.object({
  guestName: z.string().trim().min(2).max(160),
  guestEmail: z.string().trim().email().max(200),
  guestPhone: z.string().trim().max(40).nullable().optional(),
  shippingAddress: z.string().trim().max(400).nullable().optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: z.coerce.number().positive() })).min(1).max(40),
});
export const orderStatusBody = z.object({ status: z.enum(['placed', 'paid', 'fulfilled', 'cancelled']) });
export const orderListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
export const loyaltyListQuery = orderListQuery.pick({ page: true, pageSize: true });
export const workspaceIdParam = z.string().uuid();

const S = SHP_SLUGS;

export class StorefrontService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ModuleAccess,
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
        `SELECT enabled, headline, intro, currency FROM shp_settings WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...row, publicPath: `/shop/${workspaceId}` };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof settingsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.settings);
      this.access.require(scope, S.settings, AccessLevel.UPDATE);
      await this.ensureSettings(tx, scope.organizationId, workspaceId);
      await tx.query(
        `UPDATE shp_settings SET
           enabled = coalesce($2, enabled),
           headline = coalesce($3, headline),
           intro = CASE WHEN $4::boolean THEN $5 ELSE intro END,
           updated_at = now()
         WHERE workspace_id = $1`,
        [workspaceId, body.enabled ?? null, body.headline ?? null, body.intro !== undefined, body.intro ?? null],
      );
      const [row] = await tx.query(`SELECT enabled, headline, intro, currency FROM shp_settings WHERE workspace_id = $1`, [workspaceId]);
      return { ...row, publicPath: `/shop/${workspaceId}` };
    });
  }

  async catalog(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.catalog);
      const products = await tx.query(
        `SELECT p.id, p.name, p.sku, p.unit_price AS "unitPrice", p.currency, p.description,
                coalesce(l.published, false) AS published, coalesce(l.featured, false) AS featured, l.id AS "listingId"
           FROM crm_products p
           LEFT JOIN shp_listings l ON l.product_id = p.id AND l.workspace_id = p.workspace_id
          WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
          ORDER BY p.name`,
        [workspaceId],
      );
      return { items: products };
    });
  }

  async upsertListing(actor: Actor, workspaceId: string, body: z.infer<typeof listingBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.catalog);
      this.access.require(scope, S.catalog, AccessLevel.WRITE);
      const products = await tx.query(`SELECT id FROM crm_products WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.productId, workspaceId]);
      if (!products.length) throw new NotFoundError('Product');
      const existing = await tx.query<{ id: string }>(`SELECT id FROM shp_listings WHERE workspace_id = $1 AND product_id = $2`, [workspaceId, body.productId]);
      const listing = existing[0];
      if (listing) {
        await tx.query(
          `UPDATE shp_listings SET published = coalesce($2, published), featured = coalesce($3, featured) WHERE id = $1`,
          [listing.id, body.published ?? null, body.featured ?? null],
        );
        return { id: listing.id };
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO shp_listings (id, workspace_id, product_id, published, featured) VALUES ($1,$2,$3,$4,$5)`,
        [id, workspaceId, body.productId, body.published ?? true, body.featured ?? false],
      );
      return { id };
    });
  }

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof orderListQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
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
        `SELECT id, number, guest_name AS "guestName", guest_email AS "guestEmail", total, currency, status, created_at AS "createdAt"
           FROM shp_orders WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return paged(items, count, page);
    });
  }

  async setOrderStatus(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof orderStatusBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      this.access.require(scope, S.orders, AccessLevel.WRITE);
      const rows = await tx.query(`SELECT id FROM shp_orders WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      if (!rows.length) throw new NotFoundError('Order');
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
    return this.sql.read(async (tx) => {
      const shop = await this.publicShop(tx, workspaceId);
      const products = await tx.query(
        `SELECT p.id, p.name, p.description, p.unit_price AS "unitPrice", p.currency, l.featured
           FROM shp_listings l JOIN crm_products p ON p.id = l.product_id
          WHERE l.workspace_id = $1 AND l.published AND p.deleted_at IS NULL AND p.active
          ORDER BY l.featured DESC, p.name`,
        [workspaceId],
      );
      return { workspace: { name: shop.name }, headline: shop.headline, intro: shop.intro, currency: shop.currency, products };
    });
  }

  async publicCheckout(workspaceId: string, body: z.infer<typeof publicCheckoutBody>) {
    return this.sql.run(async (tx) => {
      const shop = await this.publicShop(tx, workspaceId);
      let subtotal = 0;
      const lines: { productId: string; name: string; quantity: number; unitPrice: number; lineTotal: number }[] = [];
      for (const line of body.lines) {
        const rows = await tx.query<{ id: string; name: string; unitPrice: number }>(
          `SELECT p.id, p.name, p.unit_price::float AS "unitPrice"
             FROM shp_listings l JOIN crm_products p ON p.id = l.product_id
            WHERE l.workspace_id = $1 AND l.published AND p.id = $2 AND p.deleted_at IS NULL AND p.active`,
          [workspaceId, line.productId],
        );
        const product = rows[0];
        if (!product) throw new NotFoundError('Product');
        const lineTotal = product.unitPrice * line.quantity;
        subtotal += lineTotal;
        lines.push({ productId: product.id, name: product.name, quantity: line.quantity, unitPrice: product.unitPrice, lineTotal });
      }
      const id = randomUUID();
      const number = await nextNumber(tx, shop.organizationId, 'shp_order', { shp_order: 'WEB' });
      await tx.query(
        `INSERT INTO shp_orders (id, organization_id, workspace_id, number, guest_name, guest_email, guest_phone, shipping_address, subtotal, total, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)`,
        [id, shop.organizationId, workspaceId, number, body.guestName, body.guestEmail, body.guestPhone ?? null, body.shippingAddress ?? null, subtotal, shop.currency],
      );
      for (const line of lines) {
        await tx.query(
          `INSERT INTO shp_order_lines (id, order_id, product_id, name, quantity, unit_price, line_total) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [randomUUID(), id, line.productId, line.name, line.quantity, line.unitPrice, line.lineTotal],
        );
      }
      const points = Math.floor(subtotal);
      await tx.query(
        `INSERT INTO shp_loyalty (id, workspace_id, email, name, points)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (workspace_id, email) DO UPDATE SET points = shp_loyalty.points + EXCLUDED.points, name = coalesce(EXCLUDED.name, shp_loyalty.name), updated_at = now()`,
        [randomUUID(), workspaceId, body.guestEmail.toLowerCase(), body.guestName, points],
      );
      return { id, number, total: subtotal, currency: shop.currency };
    });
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
    const rows = await tx.query<{ enabled: boolean; headline: string; intro: string | null; currency: string }>(
      `SELECT enabled, headline, intro, currency FROM shp_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    if (!rows[0]?.enabled) throw new NotFoundError('Store');
    return { ...workspace, ...rows[0] };
  }
}
