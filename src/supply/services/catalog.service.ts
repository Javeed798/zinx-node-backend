import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { contains, json, paged, pageFrom, Params, qrToken, SUPPLY_SLUGS } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const money = z.coerce.number().min(0).max(1e12);
const optUuid = z.string().uuid().nullable().optional();
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export const uomBody = z.object({
  code: z.string().trim().min(1).max(12),
  name: z.string().trim().min(1).max(60),
  dimension: z.enum(['count', 'weight', 'volume', 'length', 'area', 'time', 'other']).default('count'),
  decimals: z.number().int().min(0).max(6).default(0),
});

export const conversionBody = z.object({
  itemId: optUuid,
  fromUomId: z.string().uuid(),
  toUomId: z.string().uuid(),
  factor: z.coerce.number().positive().max(1e9),
});

export const categoryBody = z.object({
  code: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(120),
  parentId: optUuid,
  kind: z.enum(['goods', 'consumable', 'asset', 'service', 'spare_part', 'raw_material', 'other']).default('goods'),
  description: optText(2000),
  isAssetClass: z.boolean().default(false),
  isConsumable: z.boolean().default(false),
  inspectionRequired: z.boolean().default(false),
  isActive: z.boolean().default(true),
});

export const itemBody = z.object({
  sku: z.string().trim().min(1).max(64),
  itemCode: optText(64),
  barcode: optText(64),
  name: z.string().trim().min(1).max(200),
  description: optText(5000),
  itemType: z.enum(['stock', 'consumable', 'asset', 'service']).default('stock'),
  categoryId: optUuid,
  subcategoryId: optUuid,
  brand: optText(120),
  manufacturer: optText(120),
  modelNumber: optText(120),
  stockUomId: z.string().uuid(),
  purchaseUomId: optUuid,
  minStock: money.default(0),
  maxStock: money.nullable().optional(),
  reorderLevel: money.default(0),
  reorderQty: money.default(0),
  standardCost: money.default(0),
  valuationMethod: z.enum(['fifo', 'weighted_average', 'standard']).nullable().optional(),
  taxCode: optText(40),
  taxRate: z.coerce.number().min(0).max(100).default(0),
  preferredVendorId: optUuid,
  images: z.array(z.string().max(500)).max(20).default([]),
  specifications: z.record(z.string(), z.unknown()).default({}),
  warrantyMonths: z.number().int().min(0).max(600).nullable().optional(),
  trackBatch: z.boolean().default(false),
  trackSerial: z.boolean().default(false),
  trackExpiry: z.boolean().default(false),
  shelfLifeDays: z.number().int().min(0).max(36500).nullable().optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  defaultWarehouseId: optUuid,
  defaultLocationId: optUuid,
  isCritical: z.boolean().default(false),
  isActive: z.boolean().default(true),
});
export const itemPatch = itemBody.partial();

export const variantBody = z.object({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  attributes: z.record(z.string(), z.string().max(120)).default({}),
  barcode: optText(64),
  isActive: z.boolean().default(true),
});

export const itemListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  categoryId: z.string().uuid().optional(),
  itemType: z.enum(['stock', 'consumable', 'asset', 'service']).optional(),
  status: z.enum(['active', 'inactive', 'all']).default('active'),
  stock: z.enum(['low', 'out', 'all']).default('all'),
  warehouseId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

const ITEM_COLUMNS: Record<string, string> = {
  sku: 'sku', itemCode: 'item_code', barcode: 'barcode', name: 'name', description: 'description', itemType: 'item_type',
  categoryId: 'category_id', subcategoryId: 'subcategory_id', brand: 'brand', manufacturer: 'manufacturer',
  modelNumber: 'model_number', stockUomId: 'stock_uom_id', purchaseUomId: 'purchase_uom_id', minStock: 'min_stock',
  maxStock: 'max_stock', reorderLevel: 'reorder_level', reorderQty: 'reorder_qty', standardCost: 'standard_cost',
  valuationMethod: 'valuation_method', taxCode: 'tax_code', taxRate: 'tax_rate', preferredVendorId: 'preferred_vendor_id',
  images: 'images', specifications: 'specifications', warrantyMonths: 'warranty_months', trackBatch: 'track_batch',
  trackSerial: 'track_serial', trackExpiry: 'track_expiry', shelfLifeDays: 'shelf_life_days', leadTimeDays: 'lead_time_days',
  defaultWarehouseId: 'default_warehouse_id', defaultLocationId: 'default_location_id', isCritical: 'is_critical', isActive: 'is_active',
};

const JSON_COLUMNS = new Set(['images', 'specifications']);

export const ITEM_SELECT = `
  i.id, i.sku, i.item_code AS "itemCode", i.barcode, i.qr_token AS "qrToken", i.name, i.description, i.item_type AS "itemType",
  i.category_id AS "categoryId", c.name AS "categoryName", i.subcategory_id AS "subcategoryId", i.brand, i.manufacturer,
  i.model_number AS "modelNumber", i.stock_uom_id AS "stockUomId", u.code AS "stockUom", i.purchase_uom_id AS "purchaseUomId",
  i.min_stock::float AS "minStock", i.max_stock::float AS "maxStock", i.reorder_level::float AS "reorderLevel",
  i.reorder_qty::float AS "reorderQty", i.standard_cost::float AS "standardCost", i.average_cost::float AS "averageCost",
  i.last_purchase_price::float AS "lastPurchasePrice", i.valuation_method AS "valuationMethod", i.tax_code AS "taxCode",
  i.tax_rate::float AS "taxRate", i.preferred_vendor_id AS "preferredVendorId", v.name AS "preferredVendorName", i.images,
  i.specifications, i.warranty_months AS "warrantyMonths", i.track_batch AS "trackBatch", i.track_serial AS "trackSerial",
  i.track_expiry AS "trackExpiry", i.shelf_life_days AS "shelfLifeDays", i.lead_time_days AS "leadTimeDays",
  i.default_warehouse_id AS "defaultWarehouseId", i.default_location_id AS "defaultLocationId", i.is_critical AS "isCritical",
  i.is_active AS "isActive", i.created_at AS "createdAt", i.updated_at AS "updatedAt"`;

export const ITEM_FROM = `
  FROM scm_items i
  LEFT JOIN scm_categories c ON c.id = i.category_id
  LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
  LEFT JOIN scm_vendors v ON v.id = i.preferred_vendor_id`;

export class CatalogService {
  constructor(private readonly ctx: SupplyContext) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = S.items) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  // --- UOMs -------------------------------------------------------------------
  async uoms(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.items, S.stock, S.requisitions, S.myResources, S.purchaseOrders, S.receiving, S.rfqs]);
      const items = await tx.query(
        `SELECT id, code, name, dimension, decimals, is_active AS "isActive" FROM scm_uoms WHERE workspace_id = $1 ORDER BY dimension, code`,
        [workspaceId],
      );
      const conversions = await tx.query(
        `SELECT c.id, c.item_id AS "itemId", c.from_uom_id AS "fromUomId", c.to_uom_id AS "toUomId", c.factor::float AS factor,
                f.code AS "fromCode", t.code AS "toCode"
           FROM scm_uom_conversions c JOIN scm_uoms f ON f.id = c.from_uom_id JOIN scm_uoms t ON t.id = c.to_uom_id
          WHERE c.workspace_id = $1 ORDER BY f.code`,
        [workspaceId],
      );
      return { items, conversions };
    });
  }

  async createUom(actor: Actor, workspaceId: string, input: z.infer<typeof uomBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      const dup = await tx.query(`SELECT 1 AS x FROM scm_uoms WHERE workspace_id = $1 AND lower(code) = lower($2)`, [workspaceId, input.code]);
      if (dup.length > 0) throw new ConflictError('UOM_EXISTS', `Unit ${input.code} already exists`);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_uoms (id, workspace_id, code, name, dimension, decimals) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, workspaceId, input.code.toUpperCase(), input.name, input.dimension, input.decimals],
      );
      await auditOf(tx, scope, 'uom', id, 'created', input);
      return { id };
    });
  }

  async updateUom(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof uomBody> & { isActive?: boolean }) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_uoms WHERE workspace_id = $1 AND lower(code) = lower($2) AND id <> $3`,
        [workspaceId, input.code, id],
      );
      if (dup.length > 0) throw new ConflictError('UOM_EXISTS', `Unit ${input.code} already exists`);
      const rows = await tx.query(
        `UPDATE scm_uoms SET code = $3, name = $4, dimension = $5, decimals = $6, is_active = $7
          WHERE id = $1 AND workspace_id = $2 RETURNING id`,
        [id, workspaceId, input.code.toUpperCase(), input.name, input.dimension, input.decimals, input.isActive ?? true],
      );
      if (rows.length === 0) throw new NotFoundError('Unit', id);
      await auditOf(tx, scope, 'uom', id, 'updated', input);
      return { id };
    });
  }

  async createConversion(actor: Actor, workspaceId: string, input: z.infer<typeof conversionBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      if (input.fromUomId === input.toUomId) throw new ValidationError({ toUomId: 'Choose a different unit' });
      const found = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM scm_uoms WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
        [workspaceId, [input.fromUomId, input.toUomId]],
      );
      if ((found[0]?.n ?? 0) !== 2) throw new ValidationError({ fromUomId: 'Unknown unit' });
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_uom_conversions (id, workspace_id, item_id, from_uom_id, to_uom_id, factor)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (workspace_id, COALESCE(item_id, '00000000-0000-0000-0000-000000000000'::uuid), from_uom_id, to_uom_id)
         DO UPDATE SET factor = EXCLUDED.factor`,
        [id, workspaceId, input.itemId ?? null, input.fromUomId, input.toUomId, input.factor],
      );
      await auditOf(tx, scope, 'uom_conversion', id, 'saved', input);
      return { id };
    });
  }

  // --- Categories ---------------------------------------------------------------
  async categories(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.items, S.stock, S.requisitions, S.myResources, S.purchaseOrders, S.receiving, S.rfqs]);
      const items = await tx.query(
        `SELECT c.id, c.code, c.name, c.parent_id AS "parentId", c.kind, c.description, c.is_asset_class AS "isAssetClass",
                c.is_consumable AS "isConsumable", c.inspection_required AS "inspectionRequired", c.is_active AS "isActive",
                (SELECT count(*)::int FROM scm_items i WHERE i.category_id = c.id AND i.deleted_at IS NULL) AS "itemCount"
           FROM scm_categories c WHERE c.workspace_id = $1 AND c.deleted_at IS NULL ORDER BY c.name`,
        [workspaceId],
      );
      return { items };
    });
  }

  async saveCategory(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof categoryBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_categories WHERE workspace_id = $1 AND lower(code) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
        [workspaceId, input.code, id],
      );
      if (dup.length > 0) throw new ConflictError('CATEGORY_EXISTS', `Category code ${input.code} is already used`);
      if (input.parentId) {
        if (input.parentId === id) throw new ValidationError({ parentId: 'A category cannot be its own parent' });
        const parent = await tx.query<{ id: string }>(
          `WITH RECURSIVE up AS (
             SELECT id, parent_id FROM scm_categories WHERE id = $1 AND workspace_id = $2
             UNION ALL SELECT c.id, c.parent_id FROM scm_categories c JOIN up ON c.id = up.parent_id)
           SELECT id FROM up`,
          [input.parentId, workspaceId],
        );
        if (parent.length === 0) throw new ValidationError({ parentId: 'Unknown parent category' });
        if (id && parent.some((p) => p.id === id)) throw new ValidationError({ parentId: 'That would create a loop' });
      }
      const values = [
        workspaceId, input.code, input.name, input.parentId ?? null, input.kind, input.description ?? null,
        input.isAssetClass, input.isConsumable, input.inspectionRequired, input.isActive,
      ];
      if (id) {
        const rows = await tx.query(
          `UPDATE scm_categories SET code = $3, name = $4, parent_id = $5, kind = $6, description = $7, is_asset_class = $8,
                  is_consumable = $9, inspection_required = $10, is_active = $11, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
          [id, ...values],
        );
        if (rows.length === 0) throw new NotFoundError('Category', id);
        await auditOf(tx, scope, 'category', id, 'updated', input);
        return { id };
      }
      const newId = randomUUID();
      await tx.query(
        `INSERT INTO scm_categories (id, workspace_id, code, name, parent_id, kind, description, is_asset_class, is_consumable,
                                     inspection_required, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [newId, ...values, actor.userId],
      );
      await auditOf(tx, scope, 'category', newId, 'created', input);
      return { id: newId };
    });
  }

  async removeCategory(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.DELETE);
      const used = await tx.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM scm_items WHERE (category_id = $1 OR subcategory_id = $1) AND deleted_at IS NULL)
              + (SELECT count(*) FROM scm_categories WHERE parent_id = $1 AND deleted_at IS NULL) AS n`,
        [id],
      );
      if (Number(used[0]?.n ?? 0) > 0) throw new ConflictError('CATEGORY_IN_USE', 'Move its items and sub-categories first, or deactivate it');
      const rows = await tx.query(`UPDATE scm_categories SET deleted_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`, [id, workspaceId]);
      if (rows.length === 0) throw new NotFoundError('Category', id);
      await auditOf(tx, scope, 'category', id, 'deleted');
    });
  }

  // --- Items ----------------------------------------------------------------------
  async list(actor: Actor, workspaceId: string, query: z.infer<typeof itemListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.items, S.stock, S.requisitions, S.myResources, S.purchaseOrders, S.receiving, S.rfqs]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['i.workspace_id = $1', 'i.deleted_at IS NULL'];
      if (query.status !== 'all') where.push(`i.is_active = ${query.status === 'active'}`);
      if (query.categoryId) where.push(`(i.category_id = ${p.add(query.categoryId)} OR i.subcategory_id = $${p.values.length})`);
      if (query.itemType) where.push(`i.item_type = ${p.add(query.itemType)}`);
      if (query.q) {
        const like = p.add(contains(query.q));
        where.push(`(i.name ILIKE ${like} OR i.sku ILIKE ${like} OR i.item_code ILIKE ${like} OR i.barcode = ${p.add(query.q)} OR i.brand ILIKE ${like})`);
      }
      const wh = query.warehouseId ? p.add(query.warehouseId) : null;
      const stockJoin = `LEFT JOIN LATERAL (
          SELECT coalesce(sum(b.on_hand), 0)::float AS on_hand, coalesce(sum(b.reserved), 0)::float AS reserved,
                 coalesce(sum(b.quarantined), 0)::float AS quarantined, coalesce(sum(b.value), 0)::float AS value
            FROM scm_stock_balances b WHERE b.item_id = i.id ${wh ? `AND b.warehouse_id = ${wh}` : ''}) s ON true`;
      if (query.stock === 'low') where.push(`i.item_type <> 'service' AND (s.on_hand - s.reserved) <= greatest(i.reorder_level, i.min_stock) AND (i.reorder_level > 0 OR i.min_stock > 0)`);
      if (query.stock === 'out') where.push(`i.item_type <> 'service' AND (s.on_hand - s.reserved) <= 0`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${ITEM_SELECT}, s.on_hand AS "onHand", s.reserved, s.quarantined, (s.on_hand - s.reserved) AS available,
                ${this.ctx.access.canSeeCost(scope) ? 's.value' : 'NULL::float'} AS "stockValue",
                count(*) OVER()::int AS "totalCount"
           ${ITEM_FROM} ${stockJoin}
          WHERE ${where.join(' AND ')}
          ORDER BY i.name LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const total = Number(rows[0]?.totalCount ?? 0);
      return paged(rows.map(({ totalCount: _t, ...r }) => this.maskCost(scope, r)), total, page);
    });
  }

  private maskCost(scope: SupplyScope, row: Record<string, unknown>) {
    if (this.ctx.access.canSeeCost(scope)) return row;
    return { ...row, averageCost: null, standardCost: null, lastPurchasePrice: null };
  }

  /** Usage, cover, inbound orders, holds, supplier prices and recent movements for one item. */
  async insight(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.items, S.stock]);
      const cost = this.ctx.access.canSeeCost(scope);
      const found = await tx.query<{ id: string }>(`SELECT id FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
      if (!found[0]) throw new NotFoundError('Item', id);
      const [weekly, totals, inbound, holds, suppliers, recent] = await Promise.all([
        tx.query<{ week: string; used: number; received: number }>(
          `SELECT to_char(w, 'YYYY-MM-DD') AS week,
                  coalesce(-sum(l.quantity) FILTER (WHERE l.quantity < 0 AND l.movement_type IN ('issue','consumption','maintenance_issue','asset_capitalization')), 0)::float AS used,
                  coalesce(sum(l.quantity) FILTER (WHERE l.quantity > 0 AND l.movement_type IN ('receipt','opening')), 0)::float AS received
             FROM generate_series(date_trunc('week', CURRENT_DATE) - interval '11 weeks', date_trunc('week', CURRENT_DATE), interval '1 week') w
             LEFT JOIN scm_stock_ledger l ON l.item_id = $1 AND l.workspace_id = $2 AND l.bucket = 'on_hand' AND l.occurred_at >= w AND l.occurred_at < w + interval '1 week'
            GROUP BY w ORDER BY w`,
          [id, workspaceId],
        ),
        tx.query<{ used90: number; firstMove: string | null; onHand: number; available: number }>(
          `SELECT (SELECT coalesce(-sum(quantity), 0) FROM scm_stock_ledger WHERE item_id = $1 AND workspace_id = $2 AND bucket = 'on_hand' AND quantity < 0
                     AND movement_type IN ('issue','consumption','maintenance_issue','asset_capitalization') AND occurred_at >= now() - interval '90 days')::float AS used90,
                  (SELECT min(occurred_at)::text FROM scm_stock_ledger WHERE item_id = $1 AND workspace_id = $2) AS "firstMove",
                  (SELECT coalesce(sum(on_hand), 0) FROM scm_stock_balances WHERE item_id = $1 AND workspace_id = $2)::float AS "onHand",
                  (SELECT coalesce(sum(on_hand - reserved), 0) FROM scm_stock_balances WHERE item_id = $1 AND workspace_id = $2)::float AS available`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT po.id, po.number, v.name AS "vendorName", po.status, coalesce(l.expected_date, po.expected_delivery_date)::text AS "expectedOn",
                  greatest(l.quantity - l.received_qty, 0)::float AS outstanding, w.name AS "warehouseName"
             FROM scm_po_lines l JOIN scm_purchase_orders po ON po.id = l.po_id JOIN scm_vendors v ON v.id = po.vendor_id LEFT JOIN scm_warehouses w ON w.id = po.delivery_warehouse_id
            WHERE l.item_id = $1 AND l.workspace_id = $2 AND l.status <> 'cancelled' AND l.received_qty < l.quantity
              AND po.deleted_at IS NULL AND po.status IN ('approved','sent','confirmed','partially_received')
            ORDER BY coalesce(l.expected_date, po.expected_delivery_date) NULLS LAST LIMIT 8`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT r.id, r.number, greatest(r.quantity - r.fulfilled_qty - r.released_qty, 0)::float AS quantity, r.source_type AS "sourceType",
                  coalesce(trim(concat_ws(' ', e.first_name, e.last_name)), '') AS "employeeName", r.source_ref AS "sourceRef", r.expires_at AS "expiresAt", w.name AS "warehouseName"
             FROM scm_reservations r JOIN scm_warehouses w ON w.id = r.warehouse_id LEFT JOIN peo_employees e ON e.id = r.employee_id
            WHERE r.item_id = $1 AND r.workspace_id = $2 AND r.status IN ('active','partially_fulfilled') ORDER BY r.expires_at NULLS LAST LIMIT 8`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT v.id AS "vendorId", v.name AS "vendorName", count(DISTINCT po.id)::int AS orders, sum(l.quantity)::float AS quantity,
                  ${cost ? `(array_agg(l.unit_price ORDER BY po.order_date DESC))[1]::float` : 'NULL::float'} AS "lastPrice",
                  ${cost ? `min(l.unit_price)::float` : 'NULL::float'} AS "bestPrice", max(po.currency) AS currency, max(po.order_date)::text AS "lastOrdered"
             FROM scm_po_lines l JOIN scm_purchase_orders po ON po.id = l.po_id JOIN scm_vendors v ON v.id = po.vendor_id
            WHERE l.item_id = $1 AND l.workspace_id = $2 AND po.deleted_at IS NULL AND po.status NOT IN ('draft','rejected','cancelled')
            GROUP BY v.id, v.name ORDER BY max(po.order_date) DESC LIMIT 5`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT l.id, l.movement_type AS "movementType", l.quantity::float AS quantity, l.occurred_at AS "occurredAt", w.name AS "warehouseName", l.source_ref AS "sourceRef"
             FROM scm_stock_ledger l JOIN scm_warehouses w ON w.id = l.warehouse_id
            WHERE l.item_id = $1 AND l.workspace_id = $2 AND l.bucket = 'on_hand' AND l.movement_type NOT IN ('reservation','reservation_release')
            ORDER BY l.seq DESC LIMIT 8`,
          [id, workspaceId],
        ),
      ]);
      const t = totals[0] ?? { used90: 0, firstMove: null, onHand: 0, available: 0 };
      const days = t.firstMove ? Math.min(90, Math.max(1, (Date.now() - new Date(t.firstMove).getTime()) / 86_400_000)) : 0;
      const perDay = days >= 14 && t.used90 > 0 ? t.used90 / days : null;
      return {
        weekly, inbound, holds, suppliers, recent,
        usage: { used90: t.used90, perDay, historyDays: Math.round(days), daysOfCover: perDay ? Math.floor(t.available / perDay) : null },
      };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.items, S.stock, S.requisitions, S.myResources, S.purchaseOrders, S.receiving, S.rfqs]);
      const rows = await tx.query<Record<string, unknown>>(`SELECT ${ITEM_SELECT} ${ITEM_FROM} WHERE i.id = $1 AND i.workspace_id = $2 AND i.deleted_at IS NULL`, [id, workspaceId]);
      const item = rows[0];
      if (!item) throw new NotFoundError('Item', id);
      const balances = await tx.query(
        `SELECT b.id, b.warehouse_id AS "warehouseId", w.name AS "warehouseName", w.code AS "warehouseCode",
                b.location_id AS "locationId", l.full_code AS "locationCode", b.batch_id AS "batchId", bt.batch_no AS "batchNo",
                bt.expiry_date::text AS "expiryDate", b.on_hand::float AS "onHand", b.reserved::float AS reserved,
                b.quarantined::float AS quarantined, b.damaged::float AS damaged, b.in_transit::float AS "inTransit",
                (b.on_hand - b.reserved)::float AS available,
                ${this.ctx.access.canSeeCost(scope) ? 'b.value::float' : 'NULL::float'} AS value, b.last_movement_at AS "lastMovementAt"
           FROM scm_stock_balances b
           JOIN scm_warehouses w ON w.id = b.warehouse_id
           LEFT JOIN scm_locations l ON l.id = b.location_id
           LEFT JOIN scm_batches bt ON bt.id = b.batch_id
          WHERE b.item_id = $1 AND (b.on_hand <> 0 OR b.reserved <> 0 OR b.quarantined <> 0 OR b.damaged <> 0 OR b.in_transit <> 0)
          ORDER BY w.name, l.full_code NULLS FIRST`,
        [id],
      );
      const variants = await tx.query(
        `SELECT id, sku, name, attributes, barcode, is_active AS "isActive" FROM scm_item_variants WHERE item_id = $1 ORDER BY sku`,
        [id],
      );
      const serials = await tx.query(
        `SELECT s.id, s.serial_no AS "serialNo", s.status, s.warehouse_id AS "warehouseId", w.name AS "warehouseName", s.asset_id AS "assetId"
           FROM scm_serials s LEFT JOIN scm_warehouses w ON w.id = s.warehouse_id WHERE s.item_id = $1 ORDER BY s.serial_no LIMIT 500`,
        [id],
      );
      const vendors = await tx.query(
        `SELECT v.id, v.name, max(po.order_date)::text AS "lastOrdered", min(l.unit_price)::float AS "bestPrice", count(DISTINCT po.id)::int AS orders
           FROM scm_po_lines l JOIN scm_purchase_orders po ON po.id = l.po_id JOIN scm_vendors v ON v.id = po.vendor_id
          WHERE l.item_id = $1 AND po.status NOT IN ('draft','cancelled','rejected') GROUP BY v.id, v.name ORDER BY orders DESC LIMIT 10`,
        [id],
      );
      return { ...this.maskCost(scope, item), balances, variants, serials, vendors: this.ctx.access.canSeeCost(scope) ? vendors : [] };
    });
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof itemBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.WRITE);
      await this.validateItem(tx, workspaceId, null, input);
      const id = randomUUID();
      const cols = Object.keys(ITEM_COLUMNS).filter((k) => (input as Record<string, unknown>)[k] !== undefined);
      const p = new Params([id, scope.organizationId, workspaceId, qrToken(), actor.userId]);
      const placeholders = cols.map((k) => {
        const value = (input as Record<string, unknown>)[k];
        return p.add(JSON_COLUMNS.has(ITEM_COLUMNS[k]!) ? json(value) : value);
      });
      await tx.query(
        `INSERT INTO scm_items (id, organization_id, workspace_id, qr_token, created_by, ${cols.map((k) => ITEM_COLUMNS[k]).join(', ')}, average_cost)
         VALUES ($1,$2,$3,$4,$5, ${placeholders.join(', ')}, ${p.add(input.standardCost ?? 0)})`,
        p.values,
      );
      await auditOf(tx, scope, 'item', id, 'created', { sku: input.sku, name: input.name }, input.sku);
      return { id };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof itemPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      const existing = await tx.query<{ id: string; sku: string; trackSerial: boolean; trackBatch: boolean; itemType: string }>(
        `SELECT id, sku, track_serial AS "trackSerial", track_batch AS "trackBatch", item_type AS "itemType"
           FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, workspaceId],
      );
      const before = existing[0];
      if (!before) throw new NotFoundError('Item', id);
      await this.validateItem(tx, workspaceId, id, input);
      const moved = await tx.query(`SELECT 1 AS x FROM scm_stock_ledger WHERE item_id = $1 LIMIT 1`, [id]);
      if (moved.length > 0) {
        if (input.stockUomId !== undefined) {
          const uom = await tx.query<{ stockUomId: string }>(`SELECT stock_uom_id AS "stockUomId" FROM scm_items WHERE id = $1`, [id]);
          if (uom[0]?.stockUomId !== input.stockUomId) throw new ConflictError('ITEM_HAS_MOVEMENTS', 'The stock unit cannot change after stock has moved');
        }
        if ((input.trackSerial !== undefined && input.trackSerial !== before.trackSerial) || (input.trackBatch !== undefined && input.trackBatch !== before.trackBatch)) {
          throw new ConflictError('ITEM_HAS_MOVEMENTS', 'Batch / serial tracking cannot change after stock has moved');
        }
        if (input.itemType === 'service' && before.itemType !== 'service') throw new ConflictError('ITEM_HAS_MOVEMENTS', 'An item with stock history cannot become a service');
      }
      const sets: string[] = [];
      const p = new Params([id]);
      for (const [key, column] of Object.entries(ITEM_COLUMNS)) {
        const value = (input as Record<string, unknown>)[key];
        if (value === undefined) continue;
        sets.push(`${column} = ${p.add(JSON_COLUMNS.has(column) ? json(value) : value)}`);
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_items SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await auditOf(tx, scope, 'item', id, 'updated', input, before.sku);
      return { id };
    });
  }

  async archive(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.DELETE);
      const stock = await tx.query<{ n: number }>(
        `SELECT coalesce(sum(abs(on_hand) + reserved + quarantined + damaged + in_transit), 0)::float AS n FROM scm_stock_balances WHERE item_id = $1`,
        [id],
      );
      if ((stock[0]?.n ?? 0) > 0) throw new ConflictError('ITEM_HAS_STOCK', 'Clear or transfer remaining stock before archiving; you can deactivate it instead');
      const open = await tx.query(
        `SELECT 1 AS x FROM scm_po_lines l JOIN scm_purchase_orders po ON po.id = l.po_id
          WHERE l.item_id = $1 AND po.status IN ('draft','pending_approval','approved','sent','confirmed','partially_received') LIMIT 1`,
        [id],
      );
      if (open.length > 0) throw new ConflictError('ITEM_ON_OPEN_PO', 'This item is on an open purchase order');
      const rows = await tx.query<{ sku: string }>(
        `UPDATE scm_items SET deleted_at = now(), is_active = false, updated_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING sku`,
        [id, workspaceId],
      );
      if (rows.length === 0) throw new NotFoundError('Item', id);
      await auditOf(tx, scope, 'item', id, 'archived', {}, rows[0]!.sku);
    });
  }

  async addVariant(actor: Actor, workspaceId: string, itemId: string, input: z.infer<typeof variantBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.items, AccessLevel.UPDATE);
      const item = await tx.query(`SELECT 1 AS x FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [itemId, workspaceId]);
      if (item.length === 0) throw new NotFoundError('Item', itemId);
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_item_variants WHERE workspace_id = $1 AND lower(sku) = lower($2)
         UNION ALL SELECT 1 FROM scm_items WHERE workspace_id = $1 AND lower(sku) = lower($2) AND deleted_at IS NULL`,
        [workspaceId, input.sku],
      );
      if (dup.length > 0) throw new ConflictError('SKU_EXISTS', `SKU ${input.sku} is already used`);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_item_variants (id, workspace_id, item_id, sku, name, attributes, barcode, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, itemId, input.sku, input.name, json(input.attributes), input.barcode ?? null, input.isActive],
      );
      await auditOf(tx, scope, 'item_variant', id, 'created', { itemId, ...input }, input.sku);
      return { id };
    });
  }

  private async validateItem(tx: SqlExecutor, workspaceId: string, id: string | null, input: z.infer<typeof itemPatch>) {
    if (input.sku !== undefined) {
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_items WHERE workspace_id = $1 AND lower(sku) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)
         UNION ALL SELECT 1 FROM scm_item_variants WHERE workspace_id = $1 AND lower(sku) = lower($2)`,
        [workspaceId, input.sku, id],
      );
      if (dup.length > 0) throw new ConflictError('SKU_EXISTS', `SKU ${input.sku} is already used`);
    }
    if (input.barcode) {
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_items WHERE workspace_id = $1 AND barcode = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
        [workspaceId, input.barcode, id],
      );
      if (dup.length > 0) throw new ConflictError('BARCODE_EXISTS', `Barcode ${input.barcode} is already used`);
    }
    if (input.itemCode) {
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_items WHERE workspace_id = $1 AND lower(item_code) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
        [workspaceId, input.itemCode, id],
      );
      if (dup.length > 0) throw new ConflictError('ITEM_CODE_EXISTS', `Item code ${input.itemCode} is already used`);
    }
    const refs: [string, string | null | undefined, string][] = [
      ['stockUomId', input.stockUomId, 'scm_uoms'],
      ['purchaseUomId', input.purchaseUomId, 'scm_uoms'],
      ['categoryId', input.categoryId, 'scm_categories'],
      ['subcategoryId', input.subcategoryId, 'scm_categories'],
      ['preferredVendorId', input.preferredVendorId, 'scm_vendors'],
      ['defaultWarehouseId', input.defaultWarehouseId, 'scm_warehouses'],
    ];
    for (const [field, value, table] of refs) {
      if (!value) continue;
      const rows = await tx.query(`SELECT 1 AS x FROM ${table} WHERE id = $1 AND workspace_id = $2`, [value, workspaceId]);
      if (rows.length === 0) throw new ValidationError({ [field]: 'Not found in this workspace' });
    }
    if (input.defaultLocationId) {
      const rows = await tx.query(
        `SELECT 1 AS x FROM scm_locations WHERE id = $1 AND workspace_id = $2 AND ($3::uuid IS NULL OR warehouse_id = $3)`,
        [input.defaultLocationId, workspaceId, input.defaultWarehouseId ?? null],
      );
      if (rows.length === 0) throw new ValidationError({ defaultLocationId: 'That bin is not in the default warehouse' });
    }
    if (input.maxStock !== undefined && input.maxStock !== null && input.minStock !== undefined && input.maxStock < input.minStock) {
      throw new ValidationError({ maxStock: 'Maximum must be at least the minimum' });
    }
  }

  // --- Scan lookup (barcode / QR / SKU / serial / tag) -----------------------------
  async lookup(actor: Actor, workspaceId: string, rawCode: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.scanner);
      this.ctx.access.requireAny(scope, [S.scanner]);
      const code = this.ctx.integrations.barcode.normalise(decodeScan(rawCode));
      const item = await tx.query<{ id: string; sku: string; name: string }>(
        `SELECT id, sku, name FROM scm_items
          WHERE workspace_id = $1 AND deleted_at IS NULL AND (qr_token = $2 OR barcode = $2 OR lower(sku) = lower($2) OR lower(item_code) = lower($2)) LIMIT 1`,
        [workspaceId, code],
      );
      if (item[0]) return { type: 'item' as const, id: item[0].id, label: `${item[0].sku} · ${item[0].name}` };
      const variant = await tx.query<{ itemId: string; sku: string; name: string }>(
        `SELECT item_id AS "itemId", sku, name FROM scm_item_variants WHERE workspace_id = $1 AND (barcode = $2 OR lower(sku) = lower($2)) LIMIT 1`,
        [workspaceId, code],
      );
      if (variant[0]) return { type: 'item' as const, id: variant[0].itemId, label: `${variant[0].sku} · ${variant[0].name}` };
      const asset = await tx.query<{ id: string; tag: string; name: string }>(
        `SELECT id, asset_tag AS tag, name FROM peo_assets
          WHERE workspace_id = $1 AND deleted_at IS NULL AND (qr_token = $2 OR lower(asset_tag) = lower($2) OR lower(serial_number) = lower($2)) LIMIT 1`,
        [workspaceId, code],
      );
      if (asset[0]) return { type: 'asset' as const, id: asset[0].id, label: `${asset[0].tag} · ${asset[0].name}` };
      const location = await tx.query<{ id: string; warehouseId: string; code: string }>(
        `SELECT id, warehouse_id AS "warehouseId", full_code AS code FROM scm_locations WHERE workspace_id = $1 AND qr_token = $2 AND deleted_at IS NULL LIMIT 1`,
        [workspaceId, code],
      );
      if (location[0]) return { type: 'location' as const, id: location[0].id, warehouseId: location[0].warehouseId, label: location[0].code };
      const warehouse = await tx.query<{ id: string; name: string }>(
        `SELECT id, name FROM scm_warehouses WHERE workspace_id = $1 AND (qr_token = $2 OR lower(code) = lower($2)) AND deleted_at IS NULL LIMIT 1`,
        [workspaceId, code],
      );
      if (warehouse[0]) return { type: 'warehouse' as const, id: warehouse[0].id, label: warehouse[0].name };
      const transfer = await tx.query<{ id: string; number: string }>(
        `SELECT id, number FROM scm_stock_transfers WHERE workspace_id = $1 AND (qr_token = $2 OR number = $2) LIMIT 1`,
        [workspaceId, code],
      );
      if (transfer[0]) return { type: 'transfer' as const, id: transfer[0].id, label: transfer[0].number };
      const serial = await tx.query<{ itemId: string; serialNo: string; assetId: string | null }>(
        `SELECT item_id AS "itemId", serial_no AS "serialNo", asset_id AS "assetId" FROM scm_serials WHERE workspace_id = $1 AND lower(serial_no) = lower($2) LIMIT 1`,
        [workspaceId, code],
      );
      if (serial[0]) {
        return serial[0].assetId
          ? { type: 'asset' as const, id: serial[0].assetId, label: serial[0].serialNo }
          : { type: 'item' as const, id: serial[0].itemId, label: `Serial ${serial[0].serialNo}` };
      }
      const po = await tx.query<{ id: string; number: string }>(
        `SELECT id, number FROM scm_purchase_orders WHERE workspace_id = $1 AND number = $2 LIMIT 1`,
        [workspaceId, code],
      );
      if (po[0]) return { type: 'purchase_order' as const, id: po[0].id, label: po[0].number };
      void scope;
      throw new NotFoundError('Scanned code');
    });
  }
}

/** QR labels encode `zinx:<kind>:<token>` or a URL ending with the token. */
export function decodeScan(raw: string): string {
  const value = raw.trim();
  const prefixed = /^zinx:[a-z_]+:(.+)$/i.exec(value);
  if (prefixed) return prefixed[1]!;
  const url = /\/s\/([A-Za-z0-9_-]{8,})\/?$/.exec(value);
  if (url) return url[1]!;
  return value;
}
