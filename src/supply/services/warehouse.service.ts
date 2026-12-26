import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { qrToken, SUPPLY_SLUGS } from '../common.js';
import { auditOf, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export const warehouseBody = z.object({
  code: z.string().trim().min(1).max(30),
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['warehouse', 'branch', 'office', 'store', 'virtual']).default('warehouse'),
  workLocationId: z.string().uuid().nullable().optional(),
  address: optText(500),
  city: optText(120),
  state: optText(120),
  country: optText(120),
  managerEmployeeId: z.string().uuid().nullable().optional(),
  contactEmail: z.string().trim().email().max(200).nullable().optional(),
  contactPhone: optText(40),
  capacity: z.coerce.number().min(0).nullable().optional(),
  capacityUnit: optText(20),
  status: z.enum(['active', 'inactive', 'maintenance']).default('active'),
  isDefault: z.boolean().default(false),
});

export const locationBody = z.object({
  parentId: z.string().uuid().nullable().optional(),
  kind: z.enum(['zone', 'aisle', 'rack', 'shelf', 'bin', 'receiving', 'staging', 'quarantine', 'dispatch']).default('bin'),
  code: z.string().trim().min(1).max(30).regex(/^[A-Za-z0-9_.-]+$/, 'Letters, numbers, dot, dash and underscore only'),
  name: optText(120),
  capacity: z.coerce.number().min(0).nullable().optional(),
  isPickable: z.boolean().default(true),
  isActive: z.boolean().default(true),
});

export const bulkLocationsBody = z.object({
  parentId: z.string().uuid().nullable().optional(),
  kind: z.enum(['zone', 'aisle', 'rack', 'shelf', 'bin']).default('bin'),
  prefix: z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9_.-]+$/),
  from: z.number().int().min(0).max(9999),
  to: z.number().int().min(0).max(9999),
  pad: z.number().int().min(1).max(4).default(2),
  capacity: z.coerce.number().min(0).nullable().optional(),
});

export class WarehouseService {
  constructor(private readonly ctx: SupplyContext) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, S.warehouses);
  }

  async list(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.warehouses, S.stock, S.receiving, S.transfers, S.items, S.requisitions, S.myResources, S.assets]);
      const cost = this.ctx.access.canSeeCost(scope);
      const items = await tx.query(
        `SELECT w.id, w.code, w.name, w.kind, w.work_location_id AS "workLocationId", pl.name AS "workLocationName",
                w.address, w.city, w.state, w.country, w.manager_employee_id AS "managerEmployeeId",
                trim(concat_ws(' ', e.first_name, e.last_name)) AS "managerName", w.contact_email AS "contactEmail",
                w.contact_phone AS "contactPhone", w.capacity::float AS capacity, w.capacity_unit AS "capacityUnit", w.status,
                w.is_default AS "isDefault", w.qr_token AS "qrToken",
                (SELECT count(*)::int FROM scm_locations l WHERE l.warehouse_id = w.id AND l.deleted_at IS NULL) AS "locationCount",
                (SELECT count(DISTINCT b.item_id)::int FROM scm_stock_balances b WHERE b.warehouse_id = w.id AND b.on_hand <> 0) AS "skuCount",
                ${cost ? `(SELECT coalesce(sum(b.value), 0)::float FROM scm_stock_balances b WHERE b.warehouse_id = w.id)` : 'NULL::float'} AS "stockValue"
           FROM scm_warehouses w
           LEFT JOIN peo_locations pl ON pl.id = w.work_location_id
           LEFT JOIN peo_employees e ON e.id = w.manager_employee_id
          WHERE w.workspace_id = $1 AND w.deleted_at IS NULL
          ORDER BY w.is_default DESC, w.name`,
        [workspaceId],
      );
      return { items };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    const list = await this.list(actor, workspaceId);
    const warehouse = list.items.find((w) => (w as { id: string }).id === id);
    if (!warehouse) throw new NotFoundError('Warehouse', id);
    const locations = await this.locations(actor, workspaceId, id);
    return { ...warehouse, locations: locations.items };
  }

  /** Flow, stock buckets, movers, idle stock, low stock, expiring batches and open work for one warehouse. */
  async insight(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.warehouses, S.stock]);
      const cost = this.ctx.access.canSeeCost(scope);
      const found = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
      if (found.length === 0) throw new NotFoundError('Warehouse', id);
      const value = (expr: string) => (cost ? `${expr}::float` : 'NULL::float');
      const [flow, buckets, movers, idle, low, expiring, work] = await Promise.all([
        tx.query<{ day: string; in: number; out: number }>(
          `WITH f AS (
             SELECT occurred_at::date AS day, sum(quantity) FILTER (WHERE quantity > 0) AS qin, -sum(quantity) FILTER (WHERE quantity < 0) AS qout
               FROM scm_stock_ledger
              WHERE warehouse_id = $1 AND workspace_id = $2 AND bucket = 'on_hand' AND occurred_at >= CURRENT_DATE - 29
                AND movement_type NOT IN ('inspection_accept', 'bin_move')
              GROUP BY 1)
           SELECT d::date::text AS day, coalesce(f.qin, 0)::float AS "in", coalesce(f.qout, 0)::float AS "out"
             FROM generate_series(CURRENT_DATE - 29, CURRENT_DATE, interval '1 day') d LEFT JOIN f ON f.day = d::date
            ORDER BY d`,
          [id, workspaceId],
        ),
        tx.query<Record<string, number>>(
          `SELECT coalesce(sum(on_hand), 0)::float AS "onHand", coalesce(sum(reserved), 0)::float AS reserved,
                  coalesce(sum(quarantined), 0)::float AS quarantined, coalesce(sum(damaged), 0)::float AS damaged,
                  coalesce(sum(in_transit), 0)::float AS "inTransit", ${value('coalesce(sum(value), 0)')} AS value
             FROM scm_stock_balances WHERE warehouse_id = $1 AND workspace_id = $2`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT i.id, i.sku, i.name, u.code AS uom, -sum(g.quantity)::float AS "out", count(*)::int AS moves
             FROM scm_stock_ledger g JOIN scm_items i ON i.id = g.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
            WHERE g.warehouse_id = $1 AND g.workspace_id = $2 AND g.bucket = 'on_hand' AND g.quantity < 0
              AND g.occurred_at >= CURRENT_DATE - 29 AND g.movement_type <> 'bin_move'
            GROUP BY i.id, i.sku, i.name, u.code ORDER BY "out" DESC LIMIT 5`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT i.id, i.sku, i.name, u.code AS uom, sum(b.on_hand)::float AS "onHand", ${value('sum(b.value)')} AS value,
                  max(b.last_movement_at) AS "lastMovementAt"
             FROM scm_stock_balances b JOIN scm_items i ON i.id = b.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
            WHERE b.warehouse_id = $1 AND b.workspace_id = $2 AND b.on_hand > 0
            GROUP BY i.id, i.sku, i.name, u.code
           HAVING max(b.last_movement_at) IS NULL OR max(b.last_movement_at) < now() - interval '90 days'
            ORDER BY ${cost ? 'sum(b.value) DESC NULLS LAST' : 'sum(b.on_hand) DESC'} LIMIT 8`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT s.id, i.id AS "itemId", i.sku, i.name, u.code AS uom, s.available_qty::float AS available,
                  s.reorder_level::float AS "reorderLevel", s.suggested_qty::float AS "suggestedQty", i.is_critical AS "isCritical"
             FROM scm_reorder_suggestions s JOIN scm_items i ON i.id = s.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
            WHERE s.warehouse_id = $1 AND s.workspace_id = $2 AND s.status = 'open'
            ORDER BY i.is_critical DESC, s.available_qty LIMIT 10`,
          [id, workspaceId],
        ),
        tx.query(
          `SELECT bt.id, bt.batch_no AS "batchNo", bt.expiry_date::text AS "expiryDate", i.sku, i.name, u.code AS uom, sum(b.on_hand)::float AS "onHand"
             FROM scm_stock_balances b JOIN scm_batches bt ON bt.id = b.batch_id JOIN scm_items i ON i.id = b.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
            WHERE b.warehouse_id = $1 AND b.workspace_id = $2 AND b.on_hand > 0 AND bt.expiry_date <= CURRENT_DATE + 30
            GROUP BY bt.id, bt.batch_no, bt.expiry_date, i.sku, i.name, u.code ORDER BY bt.expiry_date LIMIT 10`,
          [id, workspaceId],
        ),
        tx.query<Record<string, unknown>>(
          `SELECT (SELECT count(*)::int FROM scm_stock_transfers WHERE from_warehouse_id = $1 AND workspace_id = $2
                     AND status IN ('approved', 'pending_approval')) AS "toDispatch",
                  (SELECT count(*)::int FROM scm_stock_transfers WHERE to_warehouse_id = $1 AND workspace_id = $2
                     AND status IN ('in_transit', 'partially_received')) AS "toReceive",
                  (SELECT count(*)::int FROM scm_stock_counts WHERE warehouse_id = $1 AND workspace_id = $2
                     AND status IN ('draft', 'in_progress', 'submitted')) AS "openCounts",
                  (SELECT max(posted_at) FROM scm_stock_counts WHERE warehouse_id = $1 AND workspace_id = $2 AND status = 'posted') AS "lastCountedAt"`,
          [id, workspaceId],
        ),
      ]);
      return { canSeeCost: cost, flow, buckets: buckets[0], movers, idle, low, expiring, work: work[0] };
    });
  }

  async save(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof warehouseBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.warehouses, id ? AccessLevel.UPDATE : AccessLevel.WRITE);
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_warehouses WHERE workspace_id = $1 AND lower(code) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
        [workspaceId, input.code, id],
      );
      if (dup.length > 0) throw new ConflictError('WAREHOUSE_EXISTS', `Warehouse code ${input.code} is already used`);
      if (input.workLocationId) {
        const loc = await tx.query(`SELECT 1 AS x FROM peo_locations WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.workLocationId, workspaceId]);
        if (loc.length === 0) throw new ValidationError({ workLocationId: 'Unknown office location' });
      }
      if (input.managerEmployeeId) {
        const emp = await tx.query(`SELECT 1 AS x FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.managerEmployeeId, workspaceId]);
        if (emp.length === 0) throw new ValidationError({ managerEmployeeId: 'Unknown employee' });
      }
      if (id && input.status === 'inactive') await this.assertEmpty(tx, id, 'warehouse');
      const anyDefault = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE workspace_id = $1 AND is_default AND deleted_at IS NULL AND ($2::uuid IS NULL OR id <> $2)`, [workspaceId, id]);
      const makeDefault = input.isDefault || anyDefault.length === 0;
      if (makeDefault) {
        await tx.query(`UPDATE scm_warehouses SET is_default = false WHERE workspace_id = $1 AND is_default AND ($2::uuid IS NULL OR id <> $2)`, [workspaceId, id]);
      }
      const values = [
        input.code, input.name, input.kind, input.workLocationId ?? null, input.address ?? null, input.city ?? null,
        input.state ?? null, input.country ?? null, input.managerEmployeeId ?? null, input.contactEmail ?? null,
        input.contactPhone ?? null, input.capacity ?? null, input.capacityUnit ?? null, input.status, makeDefault,
      ];
      if (id) {
        const rows = await tx.query(
          `UPDATE scm_warehouses SET code = $3, name = $4, kind = $5, work_location_id = $6, address = $7, city = $8, state = $9,
                  country = $10, manager_employee_id = $11, contact_email = $12, contact_phone = $13, capacity = $14,
                  capacity_unit = $15, status = $16, is_default = $17, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
          [id, workspaceId, ...values],
        );
        if (rows.length === 0) throw new NotFoundError('Warehouse', id);
        await auditOf(tx, scope, 'warehouse', id, 'updated', input, input.code);
        return { id };
      }
      const newId = randomUUID();
      await tx.query(
        `INSERT INTO scm_warehouses (id, organization_id, workspace_id, code, name, kind, work_location_id, address, city, state,
                                     country, manager_employee_id, contact_email, contact_phone, capacity, capacity_unit, status,
                                     is_default, qr_token, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [newId, scope.organizationId, workspaceId, ...values, qrToken(), actor.userId],
      );
      // Every warehouse gets the operational areas receiving needs.
      for (const [code, kind, name] of [['RCV', 'receiving', 'Receiving dock'], ['QC', 'quarantine', 'Quality hold'], ['DSP', 'dispatch', 'Dispatch']] as const) {
        await tx.query(
          `INSERT INTO scm_locations (id, workspace_id, warehouse_id, kind, code, full_code, name, is_pickable, qr_token)
           VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
          [randomUUID(), workspaceId, newId, kind, code, name, kind !== 'quarantine', qrToken()],
        );
      }
      await auditOf(tx, scope, 'warehouse', newId, 'created', input, input.code);
      return { id: newId };
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.warehouses, AccessLevel.DELETE);
      await this.assertEmpty(tx, id, 'warehouse');
      const rows = await tx.query<{ code: string }>(
        `UPDATE scm_warehouses SET deleted_at = now(), is_default = false, status = 'inactive' WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING code`,
        [id, workspaceId],
      );
      if (rows.length === 0) throw new NotFoundError('Warehouse', id);
      await auditOf(tx, scope, 'warehouse', id, 'deleted', {}, rows[0]!.code);
    });
  }

  private async assertEmpty(tx: SqlExecutor, id: string, kind: 'warehouse' | 'location') {
    const column = kind === 'warehouse' ? 'warehouse_id' : 'location_id';
    const rows = await tx.query<{ n: number }>(
      `SELECT coalesce(sum(abs(on_hand) + reserved + quarantined + damaged + in_transit), 0)::float AS n FROM scm_stock_balances WHERE ${column} = $1`,
      [id],
    );
    if ((rows[0]?.n ?? 0) > 0) throw new ConflictError('LOCATION_HAS_STOCK', `This ${kind} still holds stock; move it first`);
  }

  // --- Locations (zone → aisle → rack → shelf → bin) ---------------------------
  async locations(actor: Actor, workspaceId: string, warehouseId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.warehouses, S.stock, S.receiving, S.transfers, S.items, S.requisitions, S.myResources, S.assets]);
      const items = await tx.query(
        `SELECT l.id, l.parent_id AS "parentId", l.kind, l.code, l.full_code AS "fullCode", l.name, l.capacity::float AS capacity,
                l.is_pickable AS "isPickable", l.is_active AS "isActive", l.qr_token AS "qrToken",
                coalesce((SELECT sum(b.on_hand)::float FROM scm_stock_balances b WHERE b.location_id = l.id), 0) AS "onHand",
                (SELECT count(DISTINCT b.item_id)::int FROM scm_stock_balances b WHERE b.location_id = l.id AND b.on_hand <> 0) AS "skuCount"
           FROM scm_locations l
          WHERE l.warehouse_id = $1 AND l.workspace_id = $2 AND l.deleted_at IS NULL
          ORDER BY l.full_code`,
        [warehouseId, workspaceId],
      );
      return { items };
    });
  }

  async saveLocation(actor: Actor, workspaceId: string, warehouseId: string, id: string | null, input: z.infer<typeof locationBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.warehouses, AccessLevel.UPDATE);
      const wh = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [warehouseId, workspaceId]);
      if (wh.length === 0) throw new NotFoundError('Warehouse', warehouseId);
      const result = await this.insertOrUpdateLocation(tx, workspaceId, warehouseId, id, input);
      if (id && !input.isActive) await this.assertEmpty(tx, id, 'location');
      await auditOf(tx, scope, 'location', result.id, id ? 'updated' : 'created', { warehouseId, ...input }, result.fullCode);
      return result;
    });
  }

  async bulkLocations(actor: Actor, workspaceId: string, warehouseId: string, input: z.infer<typeof bulkLocationsBody>) {
    if (input.to < input.from) throw new ValidationError({ to: 'End must be after start' });
    if (input.to - input.from > 499) throw new ValidationError({ to: 'Create at most 500 locations at a time' });
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.warehouses, AccessLevel.UPDATE);
      const created: string[] = [];
      for (let n = input.from; n <= input.to; n++) {
        const code = `${input.prefix}${String(n).padStart(input.pad, '0')}`;
        const r = await this.insertOrUpdateLocation(tx, workspaceId, warehouseId, null, {
          parentId: input.parentId ?? null, kind: input.kind, code, name: null, capacity: input.capacity ?? null, isPickable: true, isActive: true,
        });
        created.push(r.id);
      }
      await auditOf(tx, scope, 'location', null, 'bulk_created', { warehouseId, count: created.length, prefix: input.prefix });
      return { created: created.length };
    });
  }

  async removeLocation(actor: Actor, workspaceId: string, warehouseId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.warehouses, AccessLevel.DELETE);
      await this.assertEmpty(tx, id, 'location');
      const kids = await tx.query(`SELECT 1 AS x FROM scm_locations WHERE parent_id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
      if (kids.length > 0) throw new ConflictError('LOCATION_HAS_CHILDREN', 'Remove the nested locations first');
      const rows = await tx.query<{ fullCode: string }>(
        `UPDATE scm_locations SET deleted_at = now(), is_active = false WHERE id = $1 AND warehouse_id = $2 AND workspace_id = $3 AND deleted_at IS NULL
         RETURNING full_code AS "fullCode"`,
        [id, warehouseId, workspaceId],
      );
      if (rows.length === 0) throw new NotFoundError('Location', id);
      await auditOf(tx, scope, 'location', id, 'deleted', { warehouseId }, rows[0]!.fullCode);
    });
  }

  private async insertOrUpdateLocation(
    tx: SqlExecutor,
    workspaceId: string,
    warehouseId: string,
    id: string | null,
    input: z.infer<typeof locationBody>,
  ): Promise<{ id: string; fullCode: string }> {
    let fullCode = input.code.toUpperCase();
    if (input.parentId) {
      if (input.parentId === id) throw new ValidationError({ parentId: 'A location cannot contain itself' });
      const parent = await tx.query<{ fullCode: string }>(
        `SELECT full_code AS "fullCode" FROM scm_locations WHERE id = $1 AND warehouse_id = $2 AND deleted_at IS NULL`,
        [input.parentId, warehouseId],
      );
      if (!parent[0]) throw new ValidationError({ parentId: 'Unknown parent location in this warehouse' });
      if (id) {
        const loop = await tx.query(
          `WITH RECURSIVE up AS (SELECT id, parent_id FROM scm_locations WHERE id = $1
             UNION ALL SELECT l.id, l.parent_id FROM scm_locations l JOIN up ON l.id = up.parent_id)
           SELECT 1 AS x FROM up WHERE id = $2`,
          [input.parentId, id],
        );
        if (loop.length > 0) throw new ValidationError({ parentId: 'That would create a loop' });
      }
      fullCode = `${parent[0].fullCode}-${fullCode}`;
    }
    const dup = await tx.query(
      `SELECT 1 AS x FROM scm_locations WHERE warehouse_id = $1 AND lower(full_code) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
      [warehouseId, fullCode, id],
    );
    if (dup.length > 0) throw new ConflictError('LOCATION_EXISTS', `Location ${fullCode} already exists`);
    if (id) {
      const rows = await tx.query(
        `UPDATE scm_locations SET parent_id = $3, kind = $4, code = $5, full_code = $6, name = $7, capacity = $8, is_pickable = $9,
                is_active = $10, updated_at = now()
          WHERE id = $1 AND warehouse_id = $2 AND deleted_at IS NULL RETURNING id`,
        [id, warehouseId, input.parentId ?? null, input.kind, input.code.toUpperCase(), fullCode, input.name ?? null, input.capacity ?? null, input.isPickable, input.isActive],
      );
      if (rows.length === 0) throw new NotFoundError('Location', id);
      // Keep descendants' full codes in step with the renamed parent.
      await tx.query(
        `WITH RECURSIVE tree AS (
           SELECT id, $2::text AS path FROM scm_locations WHERE id = $1
           UNION ALL SELECT l.id, tree.path || '-' || l.code FROM scm_locations l JOIN tree ON l.parent_id = tree.id WHERE l.deleted_at IS NULL)
         UPDATE scm_locations l SET full_code = tree.path FROM tree WHERE l.id = tree.id AND l.id <> $1`,
        [id, fullCode],
      );
      return { id, fullCode };
    }
    const newId = randomUUID();
    await tx.query(
      `INSERT INTO scm_locations (id, workspace_id, warehouse_id, parent_id, kind, code, full_code, name, capacity, is_pickable, is_active, qr_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [newId, workspaceId, warehouseId, input.parentId ?? null, input.kind, input.code.toUpperCase(), fullCode, input.name ?? null, input.capacity ?? null, input.isPickable, input.isActive, qrToken()],
    );
    return { id: newId, fullCode };
  }

  /** Suggests a putaway bin: the item's default bin, a bin already holding it, else any pickable empty bin. */
  async suggestPutaway(tx: SqlExecutor, warehouseId: string, itemId: string): Promise<string | null> {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM (
         SELECT i.default_location_id AS id, 0 AS rank FROM scm_items i
           JOIN scm_locations l ON l.id = i.default_location_id AND l.warehouse_id = $1 AND l.is_active AND l.deleted_at IS NULL
          WHERE i.id = $2
         UNION ALL
         SELECT b.location_id, 1 FROM scm_stock_balances b JOIN scm_locations l ON l.id = b.location_id AND l.is_active AND l.is_pickable
          WHERE b.warehouse_id = $1 AND b.item_id = $2 AND b.on_hand > 0
         UNION ALL
         SELECT l.id, 2 FROM scm_locations l
          WHERE l.warehouse_id = $1 AND l.kind = 'bin' AND l.is_active AND l.is_pickable AND l.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM scm_stock_balances b WHERE b.location_id = l.id AND b.on_hand > 0)
       ) s WHERE id IS NOT NULL ORDER BY rank LIMIT 1`,
      [warehouseId, itemId],
    );
    return rows[0]?.id ?? null;
  }
}
