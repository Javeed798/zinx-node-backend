import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { audit, type AuditActor, contains, money, nextNumber, pageFrom, paged, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import type { ReceivingService } from './receiving.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

const OPEN_PO = ['approved', 'sent', 'confirmed', 'partially_received'];
/** Shipments still expected to deliver; their quantities count against what a PO line can still ship. */
const LIVE_SHIPMENT = ['draft', 'shipped', 'in_transit', 'arrived'];
const MODES = ['road', 'air', 'sea', 'rail', 'courier', 'other'] as const;

export const shipmentBody = z.object({
  poId: uuid,
  mode: z.enum(MODES).default('road'),
  carrier: optText(120),
  trackingNo: optText(120),
  trackingUrl: z.string().trim().url().max(500).nullable().optional(),
  vendorRef: optText(120),
  packages: z.number().int().min(0).max(100_000).nullable().optional(),
  grossWeight: z.coerce.number().min(0).max(1e9).nullable().optional(),
  weightUom: z.enum(['kg', 'lb', 't']).default('kg'),
  shippedAt: z.string().datetime().nullable().optional(),
  eta: isoDate.nullable().optional(),
  notes: optText(5000),
  ship: z.boolean().default(true),
  lines: z
    .array(
      z.object({
        poLineId: uuid,
        quantity: z.coerce.number().positive().max(1e9),
        batchNo: optText(120),
        manufacturedOn: isoDate.nullable().optional(),
        expiryDate: isoDate.nullable().optional(),
        serialNos: z.array(z.string().trim().min(1).max(120)).max(10_000).optional(),
      }),
    )
    .min(1)
    .max(500),
});

export const shipmentEventBody = z.object({
  status: z.enum(['shipped', 'in_transit', 'arrived', 'update']),
  location: optText(200),
  note: optText(2000),
  eta: isoDate.nullable().optional(),
  occurredAt: z.string().datetime().optional(),
});

export const shipmentQuery = z.object({
  status: z.string().trim().max(60).optional(),
  vendorId: uuid.optional(),
  poId: uuid.optional(),
  late: z.enum(['true', 'false']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

export const receiveShipmentBody = z.object({
  warehouseId: optUuid,
  receivingLocationId: optUuid,
  requireInspection: z.boolean().optional(),
  notes: optText(5000),
  post: z.boolean().default(true),
  lines: z
    .array(z.object({ shipmentLineId: uuid, receivedQty: z.coerce.number().min(0), damagedQty: z.coerce.number().min(0).default(0), locationId: optUuid }))
    .max(500)
    .optional(),
});

const charge = z.object({
  chargeType: z.enum(['freight', 'duty', 'customs', 'insurance', 'handling', 'brokerage', 'other']),
  description: optText(300),
  amount: z.coerce.number().positive().max(1e12),
});

export const landedCostBody = z.object({
  description: z.string().trim().min(3).max(300),
  allocationMethod: z.enum(['value', 'quantity', 'equal']).default('value'),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  vendorId: optUuid,
  reference: optText(120),
  grnIds: z.array(uuid).min(1).max(50),
  charges: z.array(charge).min(1).max(50),
  post: z.boolean().default(false),
});
export const landedCostPatch = landedCostBody.omit({ post: true }).partial();
export const landedCostQuery = z.object({
  status: z.string().trim().max(40).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

/** Who is acting on a shipment: staff (with a scope) or a vendor portal user restricted to their own vendor. */
export type ShipmentActor = {
  organizationId: string;
  workspaceId: string;
  audit: AuditActor;
  userId: string | null;
  vendorUserId: string | null;
  /** Set for portal users: every shipment and PO must belong to this vendor. */
  vendorId: string | null;
  source: 'manual' | 'portal';
  qtyTolerancePct: number;
  prefixes: Record<string, string>;
};

const STATUS_ORDER: Record<string, number> = { draft: 0, shipped: 1, in_transit: 2, arrived: 3, received: 4 };

/**
 * Splits `total` cents across `weights` so the parts always add back up exactly
 * (largest-remainder method; ties go to the earlier index). Zero total weight splits evenly.
 */
export function apportion(total: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const cents = Math.round(total * 100);
  const sum = weights.reduce((s, w) => s + Math.max(w, 0), 0);
  const w = sum > 0 ? weights.map((x) => Math.max(x, 0)) : weights.map(() => 1);
  const base = sum > 0 ? sum : weights.length;
  const raw = w.map((x) => (cents * x) / base);
  const floor = raw.map((x) => Math.floor(x));
  let left = cents - floor.reduce((s, x) => s + x, 0);
  const order = raw.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floor[i]! += 1;
    left--;
  }
  return floor.map((c) => c / 100);
}

type AllocationLine = {
  grnLineId: string; grnId: string; grnNumber: string; itemId: string; sku: string; itemName: string; warehouseId: string; method: string;
  stockedQty: number; unitCost: number; remainingQty: number; basis: number; amount: number; capitalized: number; expensed: number;
  unitCostBefore: number; unitCostAfter: number; ledgerIds: string[];
};

export class LogisticsService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly receiving: ReceivingService,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = S.shipments) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  staffActor(scope: SupplyScope): ShipmentActor {
    return {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, audit: scope.auditActor, userId: scope.userId, vendorUserId: null,
      vendorId: null, source: 'manual', qtyTolerancePct: scope.settings.qtyTolerancePct, prefixes: scope.settings.prefixes,
    };
  }

  // --- Advance shipping notices ---------------------------------------------------------
  async shipments(actor: Actor, workspaceId: string, query: z.infer<typeof shipmentQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.shipments, S.receiving, S.purchaseOrders]);
      return this.listTx(tx, workspaceId, null, query);
    });
  }

  async listTx(tx: SqlExecutor, workspaceId: string, vendorId: string | null, query: z.infer<typeof shipmentQuery>) {
    const page = pageFrom(query);
    const p = new Params([workspaceId]);
    const where = ['s.workspace_id = $1'];
    if (vendorId) where.push(`s.vendor_id = ${p.add(vendorId)}`);
    if (query.status) where.push(`s.status = ANY(${p.add(query.status.split(',').map((x) => x.trim()))}::text[])`);
    if (query.vendorId) where.push(`s.vendor_id = ${p.add(query.vendorId)}`);
    if (query.poId) where.push(`s.po_id = ${p.add(query.poId)}`);
    if (query.late === 'true') where.push(`s.status IN ('shipped','in_transit') AND s.eta < CURRENT_DATE`);
    if (query.q) {
      where.push(`(s.number ILIKE ${p.add(contains(query.q))} OR s.tracking_no ILIKE $${p.values.length} OR po.number ILIKE $${p.values.length} OR v.name ILIKE $${p.values.length} OR s.vendor_ref ILIKE $${p.values.length})`);
    }
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT s.id, s.number, s.status, s.source, s.mode, s.carrier, s.tracking_no AS "trackingNo", s.tracking_url AS "trackingUrl", s.vendor_ref AS "vendorRef",
              s.po_id AS "poId", po.number AS "poNumber", s.vendor_id AS "vendorId", v.name AS "vendorName", s.packages, s.shipped_at AS "shippedAt",
              s.eta::text AS eta, s.arrived_at AS "arrivedAt", s.received_at AS "receivedAt", s.grn_id AS "grnId", g.number AS "grnNumber",
              (s.status IN ('shipped','in_transit') AND s.eta < CURRENT_DATE) AS late,
              CASE WHEN s.status IN ('shipped','in_transit') AND s.eta IS NOT NULL THEN (s.eta - CURRENT_DATE) END AS "daysToEta",
              (SELECT count(*)::int FROM scm_shipment_lines l WHERE l.shipment_id = s.id) AS "lineCount",
              (SELECT coalesce(sum(l.quantity), 0)::float FROM scm_shipment_lines l WHERE l.shipment_id = s.id) AS "totalQty",
              (SELECT e.location FROM scm_shipment_events e WHERE e.shipment_id = s.id AND e.location IS NOT NULL ORDER BY e.occurred_at DESC LIMIT 1) AS "lastLocation",
              s.created_at AS "createdAt", count(*) OVER()::int AS "totalCount"
         FROM scm_shipments s JOIN scm_purchase_orders po ON po.id = s.po_id JOIN scm_vendors v ON v.id = s.vendor_id
         LEFT JOIN scm_goods_receipts g ON g.id = s.grn_id
        WHERE ${where.join(' AND ')}
        ORDER BY (s.status IN ('shipped','in_transit','arrived')) DESC, s.eta NULLS LAST, s.created_at DESC
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      p.values,
    );
    return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
  }

  /** Inbound board KPIs in one pass over the workspace's shipments. */
  async shipmentSummary(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.shipments, S.receiving, S.purchaseOrders]);
      const rows = await tx.query<Record<string, number | null>>(
        `SELECT count(*) FILTER (WHERE status = 'draft')::int AS draft,
                count(*) FILTER (WHERE status IN ('shipped','in_transit'))::int AS "inTransit",
                count(*) FILTER (WHERE status = 'arrived')::int AS arrived,
                count(*) FILTER (WHERE status IN ('shipped','in_transit') AND eta < CURRENT_DATE)::int AS late,
                count(*) FILTER (WHERE status IN ('shipped','in_transit') AND eta BETWEEN CURRENT_DATE AND CURRENT_DATE + 7)::int AS "dueThisWeek",
                count(*) FILTER (WHERE status = 'received' AND received_at >= now() - interval '30 days')::int AS "receivedLast30",
                round(100.0 * count(*) FILTER (WHERE arrived_at IS NOT NULL AND eta IS NOT NULL AND arrived_at::date <= eta AND arrived_at >= now() - interval '90 days')
                      / nullif(count(*) FILTER (WHERE arrived_at IS NOT NULL AND eta IS NOT NULL AND arrived_at >= now() - interval '90 days'), 0), 1)::float AS "onTimePct",
                round(avg(extract(epoch FROM (arrived_at - shipped_at)) / 86400) FILTER (WHERE arrived_at IS NOT NULL AND shipped_at IS NOT NULL AND arrived_at >= now() - interval '90 days')::numeric, 1)::float AS "avgTransitDays"
           FROM scm_shipments WHERE workspace_id = $1`,
        [workspaceId],
      );
      const byCarrier = await tx.query(
        `SELECT coalesce(carrier, 'Unspecified') AS carrier, count(*)::int AS shipments,
                round(100.0 * count(*) FILTER (WHERE arrived_at::date <= eta) / nullif(count(*) FILTER (WHERE arrived_at IS NOT NULL AND eta IS NOT NULL), 0), 1)::float AS "onTimePct"
           FROM scm_shipments WHERE workspace_id = $1 AND created_at >= now() - interval '180 days' AND status <> 'cancelled'
          GROUP BY 1 ORDER BY shipments DESC LIMIT 8`,
        [workspaceId],
      );
      return { ...rows[0], byCarrier };
    });
  }

  async shipment(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.shipments, S.receiving, S.purchaseOrders]);
      return this.detailTx(tx, workspaceId, id, null);
    });
  }

  async detailTx(tx: SqlExecutor, workspaceId: string, id: string, vendorId: string | null) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT s.id, s.number, s.status, s.source, s.mode, s.carrier, s.tracking_no AS "trackingNo", s.tracking_url AS "trackingUrl", s.vendor_ref AS "vendorRef",
              s.po_id AS "poId", po.number AS "poNumber", po.delivery_warehouse_id AS "warehouseId", w.name AS "warehouseName",
              s.vendor_id AS "vendorId", v.name AS "vendorName", s.packages, s.gross_weight::float AS "grossWeight", s.weight_uom AS "weightUom",
              s.shipped_at AS "shippedAt", s.eta::text AS eta, s.arrived_at AS "arrivedAt", s.received_at AS "receivedAt", s.grn_id AS "grnId",
              g.number AS "grnNumber", s.notes, s.cancel_reason AS "cancelReason", s.created_at AS "createdAt",
              (s.status IN ('shipped','in_transit') AND s.eta < CURRENT_DATE) AS late
         FROM scm_shipments s JOIN scm_purchase_orders po ON po.id = s.po_id JOIN scm_vendors v ON v.id = s.vendor_id
         LEFT JOIN scm_warehouses w ON w.id = po.delivery_warehouse_id LEFT JOIN scm_goods_receipts g ON g.id = s.grn_id
        WHERE s.id = $1 AND s.workspace_id = $2 AND ($3::uuid IS NULL OR s.vendor_id = $3)`,
      [id, workspaceId, vendorId],
    );
    const head = rows[0];
    if (!head) throw new NotFoundError('Shipment', id);
    const lines = await tx.query(
      `SELECT l.id, l.po_line_id AS "poLineId", pl.line_no AS "lineNo", l.item_id AS "itemId", i.sku, coalesce(i.name, pl.description) AS "itemName",
              pl.description, u.code AS uom, pl.quantity::float AS "orderedQty", pl.received_qty::float AS "poReceivedQty", l.quantity::float AS quantity,
              l.received_qty::float AS "receivedQty", l.batch_no AS "batchNo", l.manufactured_on::text AS "manufacturedOn", l.expiry_date::text AS "expiryDate",
              l.serial_nos AS "serialNos", coalesce(i.track_serial, false) AS "trackSerial", coalesce(i.track_batch, false) AS "trackBatch"
         FROM scm_shipment_lines l JOIN scm_po_lines pl ON pl.id = l.po_line_id LEFT JOIN scm_items i ON i.id = l.item_id
         LEFT JOIN scm_uoms u ON u.id = pl.uom_id
        WHERE l.shipment_id = $1 ORDER BY pl.line_no`,
      [id],
    );
    const events = await tx.query(
      `SELECT e.id, e.status, e.location, e.note, e.occurred_at AS "occurredAt", e.actor_type AS "actorType",
              CASE WHEN e.actor_type = 'vendor' THEN coalesce(vu.name, 'Supplier') WHEN e.actor_type = 'system' THEN 'System'
                   ELSE trim(concat_ws(' ', u.first_name, u.last_name)) END AS "actorName"
         FROM scm_shipment_events e LEFT JOIN core_users u ON e.actor_type = 'user' AND u.id = e.actor_id
         LEFT JOIN scm_vendor_users vu ON e.actor_type = 'vendor' AND vu.id = e.actor_id
        WHERE e.shipment_id = $1 ORDER BY e.occurred_at, e.created_at`,
      [id],
    );
    return { ...head, lines, events };
  }

  /** What a PO can still ship: ordered − received − quantities on other live shipments. */
  async shippableTx(tx: SqlExecutor, workspaceId: string, poId: string, vendorId: string | null) {
    const po = await tx.query<{ status: string; vendorId: string; number: string }>(
      `SELECT status, vendor_id AS "vendorId", number FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR vendor_id = $3)`,
      [poId, workspaceId, vendorId],
    );
    if (!po[0]) throw new NotFoundError('Purchase order', poId);
    const lines = await tx.query(
      `SELECT pl.id AS "poLineId", pl.line_no AS "lineNo", pl.item_id AS "itemId", i.sku, coalesce(i.name, pl.description) AS "itemName", u.code AS uom,
              pl.quantity::float AS "orderedQty", pl.received_qty::float AS "receivedQty", coalesce(sh.q, 0)::float AS "inTransitQty",
              greatest(pl.quantity - pl.received_qty - coalesce(sh.q, 0), 0)::float AS "shippableQty",
              coalesce(i.track_batch, false) AS "trackBatch", coalesce(i.track_expiry, false) AS "trackExpiry", coalesce(i.track_serial, false) AS "trackSerial"
         FROM scm_po_lines pl LEFT JOIN scm_items i ON i.id = pl.item_id LEFT JOIN scm_uoms u ON u.id = pl.uom_id
         LEFT JOIN LATERAL (SELECT sum(l.quantity - l.received_qty) AS q FROM scm_shipment_lines l JOIN scm_shipments s ON s.id = l.shipment_id
                             WHERE l.po_line_id = pl.id AND s.status = ANY($2::text[])) sh ON true
        WHERE pl.po_id = $1 AND pl.status NOT IN ('cancelled','closed') ORDER BY pl.line_no`,
      [poId, LIVE_SHIPMENT],
    );
    return { poId, poNumber: po[0].number, poStatus: po[0].status, lines };
  }

  async shippable(actor: Actor, workspaceId: string, poId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.shipments, S.receiving]);
      return this.shippableTx(tx, workspaceId, poId, null);
    });
  }

  async createShipment(actor: Actor, workspaceId: string, input: z.infer<typeof shipmentBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.shipments, AccessLevel.WRITE);
      return this.createTx(tx, this.staffActor(scope), input);
    });
  }

  /**
   * Locks the PO and its lines (id order), then checks each shipped quantity against what is
   * still open: ordered − received − other live ASNs, plus the receiving over-delivery tolerance.
   */
  async createTx(tx: SqlExecutor, who: ShipmentActor, input: z.infer<typeof shipmentBody>) {
    const po = await tx.query<{ id: string; number: string; status: string; vendorId: string; createdBy: string }>(
      `SELECT id, number, status, vendor_id AS "vendorId", created_by AS "createdBy" FROM scm_purchase_orders
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [input.poId, who.workspaceId],
    );
    const order = po[0];
    if (!order || (who.vendorId && order.vendorId !== who.vendorId)) throw new NotFoundError('Purchase order', input.poId);
    if (!OPEN_PO.includes(order.status)) throw new ConflictError('PO_NOT_SHIPPABLE', `PO ${order.number} is ${order.status.replace(/_/g, ' ')} and cannot be shipped against`);
    const ids = input.lines.map((l) => l.poLineId);
    if (new Set(ids).size !== ids.length) throw new ValidationError({ lines: 'Each PO line can appear once per shipment' });
    const poLines = await tx.query<{ id: string; itemId: string | null; description: string; quantity: number; receivedQty: number; status: string; trackSerial: boolean; trackBatch: boolean; inTransit: number }>(
      `SELECT pl.id, pl.item_id AS "itemId", pl.description, pl.quantity::float AS quantity, pl.received_qty::float AS "receivedQty", pl.status,
              coalesce(i.track_serial, false) AS "trackSerial", coalesce(i.track_batch, false) AS "trackBatch",
              coalesce((SELECT sum(l.quantity - l.received_qty) FROM scm_shipment_lines l JOIN scm_shipments s ON s.id = l.shipment_id
                         WHERE l.po_line_id = pl.id AND s.status = ANY($3::text[])), 0)::float AS "inTransit"
         FROM scm_po_lines pl LEFT JOIN scm_items i ON i.id = pl.item_id
        WHERE pl.po_id = $1 AND pl.id = ANY($2::uuid[]) ORDER BY pl.id FOR UPDATE OF pl`,
      [order.id, ids, LIVE_SHIPMENT],
    );
    const byId = new Map(poLines.map((l) => [l.id, l]));
    input.lines.forEach((line, index) => {
      const pl = byId.get(line.poLineId);
      if (!pl) throw new ValidationError({ [`lines.${index}.poLineId`]: 'That line is not on this purchase order' });
      if (['cancelled', 'closed'].includes(pl.status)) throw new ConflictError('PO_LINE_CLOSED', `Line "${pl.description}" is ${pl.status}`);
      const open = qty(Math.max(pl.quantity - pl.receivedQty - pl.inTransit, 0));
      const tolerance = qty((pl.quantity * who.qtyTolerancePct) / 100);
      if (line.quantity > open + tolerance + 1e-9) {
        throw new ConflictError('OVER_SHIPMENT', `Line ${index + 1} ("${pl.description}"): only ${open} can still ship`, { poLineId: pl.id, shippable: open });
      }
      if (pl.trackSerial && line.serialNos?.length && line.serialNos.length !== line.quantity) {
        throw new ValidationError({ [`lines.${index}.serialNos`]: `List ${line.quantity} serial number(s) or leave them for receiving` });
      }
    });
    const id = randomUUID();
    const number = await nextNumber(tx, who.organizationId, 'shipment', who.prefixes);
    const status = input.ship ? 'shipped' : 'draft';
    await tx.query(
      `INSERT INTO scm_shipments (id, organization_id, workspace_id, number, vendor_id, po_id, status, source, mode, carrier, tracking_no, tracking_url,
                                  vendor_ref, packages, gross_weight, weight_uom, shipped_at, eta, notes, created_by, vendor_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,CASE WHEN $7 = 'shipped' THEN coalesce($17::timestamptz, now()) END,$18,$19,$20,$21)`,
      [id, who.organizationId, who.workspaceId, number, order.vendorId, order.id, status, who.source, input.mode, input.carrier ?? null, input.trackingNo ?? null,
        input.trackingUrl ?? null, input.vendorRef ?? null, input.packages ?? null, input.grossWeight ?? null, input.weightUom, input.shippedAt ?? null,
        input.eta ?? null, input.notes ?? null, who.userId, who.vendorUserId],
    );
    await bulkInsert(
      tx,
      'scm_shipment_lines',
      ['id', 'shipment_id', 'workspace_id', 'po_line_id', 'item_id', 'quantity', 'batch_no', 'manufactured_on', 'expiry_date', 'serial_nos'],
      input.lines.map((l) => [randomUUID(), id, who.workspaceId, l.poLineId, byId.get(l.poLineId)!.itemId, l.quantity, l.batchNo ?? null,
        l.manufacturedOn ?? null, l.expiryDate ?? null, l.serialNos ?? []]),
    );
    await this.event(tx, who, id, 'created', null, input.notes ?? null);
    if (status === 'shipped') await this.event(tx, who, id, 'shipped', null, input.carrier ? `Handed to ${input.carrier}` : null);
    await audit(tx, { organizationId: who.organizationId, workspaceId: who.workspaceId, actor: who.audit, entity: 'shipment', entityId: id, entityRef: number, action: 'created', data: { poId: order.id, lines: input.lines.length, status } });
    if (who.source === 'portal') {
      const receivers = await holdersOf(tx, who.workspaceId, S.receiving, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, [...new Set([...receivers, order.createdBy])], {
        workspaceId: who.workspaceId, kind: 'supply.shipment.announced', title: `${number}: ${order.number} is on its way`,
        body: [input.carrier, input.trackingNo, input.eta ? `ETA ${input.eta}` : null].filter(Boolean).join(' · '),
        actionUrl: pageLink(who.organizationId, who.workspaceId, `shipments?open=${id}`), metadata: { shipmentId: id, poId: order.id },
      });
    }
    this.ctx.emit(who.workspaceId, 'scm.shipment.created', { shipmentId: id, number, poId: order.id, status });
    return { id, number, status };
  }

  private async event(tx: SqlExecutor, who: Pick<ShipmentActor, 'workspaceId' | 'audit'>, shipmentId: string, status: string, location: string | null, note: string | null, occurredAt: string | null = null) {
    await tx.query(
      `INSERT INTO scm_shipment_events (id, shipment_id, workspace_id, status, location, note, occurred_at, actor_type, actor_id)
       VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::timestamptz, now()),$8,$9)`,
      [randomUUID(), shipmentId, who.workspaceId, status, location, note, occurredAt, who.audit.type, who.audit.id],
    );
  }

  private async lockShipment(tx: SqlExecutor, workspaceId: string, id: string, vendorId: string | null) {
    const rows = await tx.query<{ id: string; number: string; status: string; poId: string; vendorId: string; eta: string | null }>(
      `SELECT id, number, status, po_id AS "poId", vendor_id AS "vendorId", eta::text AS eta FROM scm_shipments
        WHERE id = $1 AND workspace_id = $2 AND ($3::uuid IS NULL OR vendor_id = $3) FOR UPDATE`,
      [id, workspaceId, vendorId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Shipment', id);
    return row;
  }

  async addEvent(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof shipmentEventBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.shipments, S.receiving], AccessLevel.WRITE, 'You cannot update shipments');
      return this.eventTx(tx, this.staffActor(scope), id, input);
    });
  }

  /** Tracking milestones only move forward (draft → shipped → in transit → arrived); `update` adds a note or new ETA. */
  async eventTx(tx: SqlExecutor, who: ShipmentActor, id: string, input: z.infer<typeof shipmentEventBody>) {
    const s = await this.lockShipment(tx, who.workspaceId, id, who.vendorId);
    if (['received', 'cancelled'].includes(s.status)) throw new ConflictError('SHIPMENT_STATE', `${s.number} is ${s.status}`);
    if (input.status !== 'update') {
      if (STATUS_ORDER[input.status]! <= STATUS_ORDER[s.status]!) {
        throw new ConflictError('SHIPMENT_STATE', `${s.number} is already ${s.status.replace(/_/g, ' ')}`);
      }
      if (who.vendorId && input.status === 'arrived') throw new ConflictError('SHIPMENT_STATE', 'Arrival is confirmed by the receiving site');
    }
    const next = input.status === 'update' ? s.status : input.status;
    await tx.query(
      `UPDATE scm_shipments SET status = $2, eta = CASE WHEN $3::boolean THEN $4::date ELSE eta END,
              shipped_at = CASE WHEN $2 = 'shipped' AND shipped_at IS NULL THEN coalesce($5::timestamptz, now()) ELSE shipped_at END,
              arrived_at = CASE WHEN $2 = 'arrived' AND arrived_at IS NULL THEN coalesce($5::timestamptz, now()) ELSE arrived_at END,
              updated_at = now()
        WHERE id = $1`,
      [id, next, input.eta !== undefined, input.eta ?? null, input.occurredAt ?? null],
    );
    const note = [input.note, input.eta !== undefined && input.eta !== s.eta ? `ETA ${input.eta ?? 'cleared'}` : null].filter(Boolean).join(' · ') || null;
    await this.event(tx, who, id, input.status, input.location ?? null, note, input.occurredAt ?? null);
    await audit(tx, { organizationId: who.organizationId, workspaceId: who.workspaceId, actor: who.audit, entity: 'shipment', entityId: id, entityRef: s.number, action: `event_${input.status}`, data: input });
    if (input.status === 'arrived') this.ctx.emit(who.workspaceId, 'scm.shipment.arrived', { shipmentId: id, number: s.number, poId: s.poId });
    return { id, status: next };
  }

  async cancel(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.shipments, AccessLevel.UPDATE);
      return this.cancelTx(tx, this.staffActor(scope), id, reason);
    });
  }

  async cancelTx(tx: SqlExecutor, who: ShipmentActor, id: string, reason: string) {
    const s = await this.lockShipment(tx, who.workspaceId, id, who.vendorId);
    if (['received', 'cancelled'].includes(s.status)) throw new ConflictError('SHIPMENT_STATE', `${s.number} is ${s.status}`);
    if (who.vendorId && s.status === 'arrived') throw new ConflictError('SHIPMENT_STATE', 'This shipment has already arrived');
    await tx.query(`UPDATE scm_shipments SET status = 'cancelled', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
    await this.event(tx, who, id, 'cancelled', null, reason);
    await audit(tx, { organizationId: who.organizationId, workspaceId: who.workspaceId, actor: who.audit, entity: 'shipment', entityId: id, entityRef: s.number, action: 'cancelled', data: { reason } });
    return { id, status: 'cancelled' };
  }

  /**
   * Receives an ASN into a goods receipt in one transaction: the GRN is built from the
   * shipped lines (batch, expiry and serials carried over), received quantities may be
   * adjusted per line, and the shipment is closed against the GRN so it can't be received twice.
   */
  async receive(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof receiveShipmentBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.receiving);
      this.ctx.access.require(scope, S.receiving, AccessLevel.WRITE, 'Receiving a shipment posts a goods receipt; you need receiving access');
      const s = await this.lockShipment(tx, workspaceId, id, null);
      if (s.status === 'received') throw new ConflictError('SHIPMENT_RECEIVED', `${s.number} has already been received`);
      if (s.status === 'cancelled' || s.status === 'draft') throw new ConflictError('SHIPMENT_STATE', `${s.number} is ${s.status} and cannot be received`);
      const lines = await tx.query<{ id: string; poLineId: string; quantity: number; batchNo: string | null; manufacturedOn: string | null; expiryDate: string | null; serialNos: string[] }>(
        `SELECT id, po_line_id AS "poLineId", quantity::float AS quantity, batch_no AS "batchNo", manufactured_on::text AS "manufacturedOn",
                expiry_date::text AS "expiryDate", serial_nos AS "serialNos"
           FROM scm_shipment_lines WHERE shipment_id = $1 ORDER BY id FOR UPDATE`,
        [id],
      );
      const overrides = new Map((input.lines ?? []).map((l) => [l.shipmentLineId, l]));
      for (const key of overrides.keys()) if (!lines.some((l) => l.id === key)) throw new ValidationError({ lines: 'A line does not belong to this shipment' });
      const shipment = await tx.query<{ carrier: string | null; vendorRef: string | null; trackingNo: string | null; number: string }>(
        `SELECT carrier, vendor_ref AS "vendorRef", tracking_no AS "trackingNo", number FROM scm_shipments WHERE id = $1`,
        [id],
      );
      const grnLines = lines.map((l) => {
        const o = overrides.get(l.id);
        const receivedQty = o ? o.receivedQty : l.quantity;
        return {
          poLineId: l.poLineId, receivedQty, damagedQty: o?.damagedQty ?? 0, batchNo: l.batchNo, manufacturedOn: l.manufacturedOn, expiryDate: l.expiryDate,
          serialNos: l.serialNos.length && receivedQty === l.quantity && !(o?.damagedQty) ? l.serialNos : undefined, locationId: o?.locationId ?? null,
        };
      });
      const grn = await this.receiving.createTx(tx, scope, {
        poId: s.poId, warehouseId: input.warehouseId ?? null, receivingLocationId: input.receivingLocationId ?? null, carrier: shipment[0]?.carrier ?? null,
        deliveryNoteNo: shipment[0]?.vendorRef ?? shipment[0]?.number ?? null, vehicleNo: null, vendorInvoiceRef: null,
        requireInspection: input.requireInspection, notes: [`Received from ASN ${s.number}${shipment[0]?.trackingNo ? ` (tracking ${shipment[0].trackingNo})` : ''}`, input.notes].filter(Boolean).join('\n'),
        post: input.post, lines: grnLines,
      });
      await tx.query(
        `UPDATE scm_shipment_lines l SET received_qty = u.q FROM unnest($1::uuid[], $2::numeric[]) AS u(id, q) WHERE l.id = u.id`,
        [lines.map((l) => l.id), grnLines.map((l) => l.receivedQty)],
      );
      await tx.query(
        `UPDATE scm_shipments SET status = 'received', grn_id = $2, received_at = now(), arrived_at = coalesce(arrived_at, now()), updated_at = now() WHERE id = $1`,
        [id, grn.id],
      );
      const who = this.staffActor(scope);
      await this.event(tx, who, id, 'received', null, `Goods receipt ${grn.number}`);
      await auditOf(tx, scope, 'shipment', id, 'received', { grnId: grn.id }, s.number);
      this.ctx.emit(workspaceId, 'scm.shipment.received', { shipmentId: id, grnId: grn.id, poId: s.poId });
      return { id, status: 'received', grnId: grn.id, grnNumber: grn.number };
    });
  }

  /** Notifies buyers about shipments past their ETA, once per shipment per ETA. */
  async lateShipmentTick(workspaceId: string): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string; number: string; poNumber: string; createdBy: string; organizationId: string; eta: string }>(
        `SELECT s.id, s.number, po.number AS "poNumber", po.created_by AS "createdBy", s.organization_id AS "organizationId", s.eta::text AS eta
           FROM scm_shipments s JOIN scm_purchase_orders po ON po.id = s.po_id
          WHERE s.workspace_id = $1 AND s.status IN ('shipped','in_transit') AND s.eta < CURRENT_DATE
            AND NOT EXISTS (SELECT 1 FROM scm_reminder_log r WHERE r.rule_key = 'shipment_late' AND r.entity_id = s.id AND r.bucket = 'eta:' || s.eta::text)
          LIMIT 500`,
        [workspaceId],
      );
      if (rows.length === 0) return 0;
      const receivers = await holdersOf(tx, workspaceId, S.shipments, AccessLevel.UPDATE);
      for (const r of rows) {
        await this.ctx.notifier.notifyMany(tx, [...new Set([...receivers, r.createdBy])], {
          workspaceId, kind: 'supply.shipment.late', title: `${r.number} (${r.poNumber}) is past its ETA of ${r.eta}`,
          actionUrl: pageLink(r.organizationId, workspaceId, `shipments?open=${r.id}`), metadata: { shipmentId: r.id },
        });
      }
      await bulkInsert(
        tx,
        'scm_reminder_log',
        ['id', 'workspace_id', 'rule_key', 'entity_id', 'bucket'],
        rows.map((r) => [randomUUID(), workspaceId, 'shipment_late', r.id, `eta:${r.eta}`]),
        'ON CONFLICT DO NOTHING',
      );
      return rows.length;
    });
  }

  // --- Landed costs ----------------------------------------------------------------------
  async landedCosts(actor: Actor, workspaceId: string, query: z.infer<typeof landedCostQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.requireAny(scope, [S.landedCosts]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['c.workspace_id = $1'];
      if (query.status) where.push(`c.status = ${p.add(query.status)}`);
      if (query.q) where.push(`(c.number ILIKE ${p.add(contains(query.q))} OR c.description ILIKE $${p.values.length} OR c.reference ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT c.id, c.number, c.status, c.allocation_method AS "allocationMethod", c.currency, c.description, c.reference, c.vendor_id AS "vendorId",
                v.name AS "vendorName", c.total_amount::float AS "totalAmount", c.capitalized_amount::float AS "capitalizedAmount",
                c.expensed_amount::float AS "expensedAmount", c.posted_at AS "postedAt", c.created_at AS "createdAt",
                coalesce((SELECT sum(amount) FROM scm_landed_cost_charges x WHERE x.landed_cost_id = c.id), 0)::float AS "chargeTotal",
                (SELECT string_agg(g.number, ', ' ORDER BY g.number) FROM scm_landed_cost_receipts r JOIN scm_goods_receipts g ON g.id = r.grn_id WHERE r.landed_cost_id = c.id) AS receipts,
                count(*) OVER()::int AS "totalCount"
           FROM scm_landed_costs c LEFT JOIN scm_vendors v ON v.id = c.vendor_id
          WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<{ posted: number; total: number; capitalized: number; drafts: number }>(
        `SELECT count(*) FILTER (WHERE status = 'posted')::int AS posted,
                coalesce(sum(total_amount) FILTER (WHERE status = 'posted'), 0)::float AS total,
                coalesce(sum(capitalized_amount) FILTER (WHERE status = 'posted'), 0)::float AS capitalized,
                count(*) FILTER (WHERE status = 'draft')::int AS drafts
           FROM scm_landed_costs WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page), summary: summary ?? { posted: 0, total: 0, capitalized: 0, drafts: 0 } };
    });
  }

  /** Posted receipts that landed costs can be applied to. */
  async landedCostCandidates(actor: Actor, workspaceId: string, q: string | undefined) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.requireAny(scope, [S.landedCosts]);
      return tx.query(
        `SELECT g.id, g.number, g.received_at AS "receivedAt", po.number AS "poNumber", v.name AS "vendorName", w.name AS "warehouseName", po.currency,
                (SELECT coalesce(sum(l.received_qty * coalesce(l.unit_cost, 0)), 0)::float FROM scm_grn_lines l WHERE l.grn_id = g.id) AS value,
                (SELECT count(*)::int FROM scm_landed_cost_receipts r JOIN scm_landed_costs c ON c.id = r.landed_cost_id AND c.status = 'posted' WHERE r.grn_id = g.id) AS "landedCount"
           FROM scm_goods_receipts g JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_vendors v ON v.id = g.vendor_id JOIN scm_warehouses w ON w.id = g.warehouse_id
          WHERE g.workspace_id = $1 AND g.status IN ('completed','pending_inspection') AND g.posted_at > now() - interval '365 days'
            AND ($2::text IS NULL OR g.number ILIKE $2 OR po.number ILIKE $2 OR v.name ILIKE $2)
          ORDER BY g.posted_at DESC LIMIT 50`,
        [workspaceId, q ? contains(q) : null],
      );
    });
  }

  async landedCost(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.requireAny(scope, [S.landedCosts]);
      return this.landedDetail(tx, scope, id);
    });
  }

  private async landedDetail(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown> & { status: string; allocationMethod: 'value' | 'quantity' | 'equal' }>(
      `SELECT c.id, c.number, c.status, c.allocation_method AS "allocationMethod", c.currency, c.description, c.reference, c.vendor_id AS "vendorId",
              v.name AS "vendorName", c.total_amount::float AS "totalAmount", c.capitalized_amount::float AS "capitalizedAmount",
              c.expensed_amount::float AS "expensedAmount", c.posted_at AS "postedAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "postedByName",
              c.created_at AS "createdAt"
         FROM scm_landed_costs c LEFT JOIN scm_vendors v ON v.id = c.vendor_id LEFT JOIN core_users u ON u.id = c.posted_by
        WHERE c.id = $1 AND c.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    const head = rows[0];
    if (!head) throw new NotFoundError('Landed cost', id);
    const charges = await tx.query(
      `SELECT id, charge_type AS "chargeType", description, amount::float AS amount FROM scm_landed_cost_charges WHERE landed_cost_id = $1 ORDER BY charge_type, id`,
      [id],
    );
    const receipts = await tx.query(
      `SELECT g.id, g.number, po.number AS "poNumber", w.name AS "warehouseName" FROM scm_landed_cost_receipts r
         JOIN scm_goods_receipts g ON g.id = r.grn_id JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_warehouses w ON w.id = g.warehouse_id
        WHERE r.landed_cost_id = $1 ORDER BY g.number`,
      [id],
    );
    let allocations: unknown[];
    if (head.status === 'posted') {
      allocations = await tx.query(
        `SELECT a.grn_line_id AS "grnLineId", g.number AS "grnNumber", a.item_id AS "itemId", i.sku, i.name AS "itemName", a.stocked_qty::float AS "stockedQty",
                a.remaining_qty::float AS "remainingQty", a.basis::float AS basis, a.amount::float AS amount, a.capitalized::float AS capitalized,
                a.expensed::float AS expensed, a.unit_cost_before::float AS "unitCostBefore", a.unit_cost_after::float AS "unitCostAfter"
           FROM scm_landed_cost_allocations a JOIN scm_items i ON i.id = a.item_id JOIN scm_grn_lines gl ON gl.id = a.grn_line_id
           JOIN scm_goods_receipts g ON g.id = gl.grn_id
          WHERE a.landed_cost_id = $1 ORDER BY g.number, i.sku`,
        [id],
      );
    } else {
      const total = (charges as { amount: number }[]).reduce((s, c) => s + c.amount, 0);
      const grnIds = (receipts as { id: string }[]).map((r) => r.id);
      allocations = grnIds.length && total > 0
        ? (await this.allocate(tx, scope, grnIds, head.allocationMethod, total, false)).map(({ ledgerIds: _l, ...a }) => a)
        : [];
    }
    return { ...head, charges, receipts, allocations };
  }

  async createLandedCost(actor: Actor, workspaceId: string, input: z.infer<typeof landedCostBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.require(scope, S.landedCosts, AccessLevel.WRITE);
      await this.assertReceipts(tx, workspaceId, input.grnIds);
      if (input.vendorId) {
        const v = await tx.query(`SELECT 1 AS x FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.vendorId, workspaceId]);
        if (v.length === 0) throw new ValidationError({ vendorId: 'Unknown vendor' });
      }
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'landed_cost', scope.settings.prefixes);
      const total = money(input.charges.reduce((s, c) => s + c.amount, 0));
      await tx.query(
        `INSERT INTO scm_landed_costs (id, organization_id, workspace_id, number, allocation_method, currency, description, vendor_id, reference, total_amount, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, scope.organizationId, workspaceId, number, input.allocationMethod, input.currency ?? scope.settings.baseCurrency, input.description,
          input.vendorId ?? null, input.reference ?? null, total, scope.userId],
      );
      await this.writeLandedParts(tx, workspaceId, id, input.grnIds, input.charges);
      await auditOf(tx, scope, 'landed_cost', id, 'created', { total, receipts: input.grnIds.length }, number);
      if (input.post) return { number, ...(await this.postTx(tx, scope, id)) };
      return { id, number, status: 'draft' };
    });
  }

  private async assertReceipts(tx: SqlExecutor, workspaceId: string, grnIds: readonly string[]) {
    const unique = [...new Set(grnIds)];
    const rows = await tx.query<{ id: string; status: string; number: string }>(
      `SELECT id, status, number FROM scm_goods_receipts WHERE id = ANY($1::uuid[]) AND workspace_id = $2`,
      [unique, workspaceId],
    );
    if (rows.length !== unique.length) throw new ValidationError({ grnIds: 'One or more goods receipts are unknown' });
    const open = rows.find((r) => !['completed', 'pending_inspection'].includes(r.status));
    if (open) throw new ConflictError('GRN_NOT_POSTED', `${open.number} is ${open.status}; landed costs apply to posted receipts only`);
  }

  private async writeLandedParts(tx: SqlExecutor, workspaceId: string, id: string, grnIds: readonly string[], charges: z.infer<typeof charge>[]) {
    await tx.query(`DELETE FROM scm_landed_cost_receipts WHERE landed_cost_id = $1`, [id]);
    await tx.query(`DELETE FROM scm_landed_cost_charges WHERE landed_cost_id = $1`, [id]);
    await bulkInsert(tx, 'scm_landed_cost_receipts', ['landed_cost_id', 'grn_id', 'workspace_id'], [...new Set(grnIds)].map((g) => [id, g, workspaceId]));
    await bulkInsert(
      tx,
      'scm_landed_cost_charges',
      ['id', 'landed_cost_id', 'workspace_id', 'charge_type', 'description', 'amount'],
      charges.map((c) => [randomUUID(), id, workspaceId, c.chargeType, c.description ?? null, money(c.amount)]),
    );
  }

  private async lockLanded(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; number: string; status: string; allocationMethod: 'value' | 'quantity' | 'equal' }>(
      `SELECT id, number, status, allocation_method AS "allocationMethod" FROM scm_landed_costs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Landed cost', id);
    return row;
  }

  async updateLandedCost(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof landedCostPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.require(scope, S.landedCosts, AccessLevel.UPDATE);
      const c = await this.lockLanded(tx, workspaceId, id);
      if (c.status !== 'draft') throw new ConflictError('LANDED_COST_STATE', `${c.number} is ${c.status}`);
      if (input.grnIds) await this.assertReceipts(tx, workspaceId, input.grnIds);
      await tx.query(
        `UPDATE scm_landed_costs SET description = coalesce($3, description), allocation_method = coalesce($4, allocation_method), currency = coalesce($5, currency),
                vendor_id = CASE WHEN $6::boolean THEN $7::uuid ELSE vendor_id END, reference = CASE WHEN $8::boolean THEN $9 ELSE reference END, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, input.description ?? null, input.allocationMethod ?? null, input.currency ?? null, input.vendorId !== undefined, input.vendorId ?? null,
          input.reference !== undefined, input.reference ?? null],
      );
      if (input.grnIds || input.charges) {
        const grnIds = input.grnIds ?? (await tx.query<{ g: string }>(`SELECT grn_id AS g FROM scm_landed_cost_receipts WHERE landed_cost_id = $1`, [id])).map((r) => r.g);
        const charges = input.charges ?? (await tx.query<z.infer<typeof charge>>(
          `SELECT charge_type AS "chargeType", description, amount::float AS amount FROM scm_landed_cost_charges WHERE landed_cost_id = $1`,
          [id],
        ));
        await this.writeLandedParts(tx, workspaceId, id, grnIds, charges);
        await tx.query(`UPDATE scm_landed_costs SET total_amount = $2 WHERE id = $1`, [id, money(charges.reduce((s, x) => s + x.amount, 0))]);
      }
      await auditOf(tx, scope, 'landed_cost', id, 'updated', { fields: Object.keys(input) }, c.number);
      return { id };
    });
  }

  async post(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.require(scope, S.landedCosts, AccessLevel.UPDATE);
      return this.postTx(tx, scope, id);
    });
  }

  /**
   * Splits the charges across the receipts' stocked lines, then capitalises each line's share
   * into the stock it is still sitting in (balance values, FIFO layers of that receipt, item
   * average cost) and expenses the share for units already consumed. Standard-cost items keep
   * their standard: their whole share is a purchase price variance. Locks items, then balances,
   * then cost layers — the same order as the stock ledger — so it cannot deadlock with postings.
   */
  private async postTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const c = await this.lockLanded(tx, scope.workspaceId, id);
    if (c.status !== 'draft') throw new ConflictError('LANDED_COST_STATE', `${c.number} is already ${c.status}`);
    const grnIds = (await tx.query<{ g: string }>(`SELECT grn_id AS g FROM scm_landed_cost_receipts WHERE landed_cost_id = $1`, [id])).map((r) => r.g);
    const total = money((await tx.query<{ t: number }>(`SELECT coalesce(sum(amount), 0)::float AS t FROM scm_landed_cost_charges WHERE landed_cost_id = $1`, [id]))[0]?.t ?? 0);
    if (total <= 0) throw new ValidationError({ charges: 'Add at least one charge' });
    if (grnIds.length === 0) throw new ValidationError({ grnIds: 'Pick at least one goods receipt' });
    await this.assertReceipts(tx, scope.workspaceId, grnIds);
    const lines = await this.allocate(tx, scope, grnIds, c.allocationMethod, total, true);

    // Balance values: capitalised amounts spread over the item's positive balances in that warehouse.
    const groups = new Map<string, number>();
    for (const l of lines) if (l.capitalized > 0) groups.set(`${l.itemId}|${l.warehouseId}`, money((groups.get(`${l.itemId}|${l.warehouseId}`) ?? 0) + l.capitalized));
    if (groups.size) {
      const keys = [...groups.keys()].map((k) => k.split('|') as [string, string]);
      const balances = await tx.query<{ id: string; itemId: string; warehouseId: string; onHand: number }>(
        `SELECT b.id, b.item_id AS "itemId", b.warehouse_id AS "warehouseId", b.on_hand::float AS "onHand"
           FROM scm_stock_balances b JOIN unnest($1::uuid[], $2::uuid[]) AS k(item_id, warehouse_id) ON b.item_id = k.item_id AND b.warehouse_id = k.warehouse_id
          WHERE b.on_hand > 0 ORDER BY b.id FOR UPDATE OF b`,
        [keys.map((k) => k[0]), keys.map((k) => k[1])],
      );
      const ids: string[] = [];
      const deltas: number[] = [];
      for (const [key, amount] of groups) {
        const [itemId, warehouseId] = key.split('|');
        const rows = balances.filter((b) => b.itemId === itemId && b.warehouseId === warehouseId);
        apportion(amount, rows.map((b) => b.onHand)).forEach((delta, i) => {
          ids.push(rows[i]!.id);
          deltas.push(delta);
        });
      }
      await tx.query(
        `UPDATE scm_stock_balances b SET value = b.value + u.delta, updated_at = now() FROM unnest($1::uuid[], $2::numeric[]) AS u(id, delta) WHERE b.id = u.id`,
        [ids, deltas],
      );
    }

    // FIFO layers created by these receipt lines carry the uplift per remaining unit.
    const fifo = lines.filter((l) => l.method === 'fifo' && l.capitalized > 0 && l.ledgerIds.length);
    if (fifo.length) {
      const layers = await tx.query<{ id: string; ledgerId: string; remaining: number }>(
        `SELECT id, ledger_id AS "ledgerId", remaining_qty::float AS remaining FROM scm_cost_layers
          WHERE ledger_id = ANY($1::uuid[]) AND remaining_qty > 0 ORDER BY id FOR UPDATE`,
        [fifo.flatMap((l) => l.ledgerIds)],
      );
      const ids: string[] = [];
      const uplift: number[] = [];
      for (const l of fifo) {
        const own = layers.filter((x) => l.ledgerIds.includes(x.ledgerId));
        const remaining = own.reduce((s, x) => s + x.remaining, 0);
        if (remaining <= 0) continue;
        for (const layer of own) {
          ids.push(layer.id);
          uplift.push(Number((l.capitalized / remaining).toFixed(4)));
        }
      }
      if (ids.length) {
        await tx.query(
          `UPDATE scm_cost_layers c SET unit_cost = c.unit_cost + u.add FROM unnest($1::uuid[], $2::numeric[]) AS u(id, add) WHERE c.id = u.id`,
          [ids, uplift],
        );
      }
    }

    // Moving average follows the revalued stock: total value / total on hand per item.
    const itemIds = [...new Set(lines.filter((l) => l.capitalized > 0 && l.method !== 'standard').map((l) => l.itemId))];
    if (itemIds.length) {
      await tx.query(
        `UPDATE scm_items i SET average_cost = round((t.value / t.on_hand)::numeric, 4), updated_at = now()
           FROM (SELECT item_id, sum(value) AS value, sum(on_hand) AS on_hand FROM scm_stock_balances WHERE item_id = ANY($1::uuid[]) GROUP BY item_id) t
          WHERE i.id = t.item_id AND t.on_hand > 0`,
        [itemIds],
      );
    }

    await bulkInsert(
      tx,
      'scm_landed_cost_allocations',
      ['id', 'landed_cost_id', 'workspace_id', 'grn_line_id', 'item_id', 'warehouse_id', 'stocked_qty', 'remaining_qty', 'basis', 'amount', 'capitalized',
        'expensed', 'unit_cost_before', 'unit_cost_after'],
      lines.map((l) => [randomUUID(), id, scope.workspaceId, l.grnLineId, l.itemId, l.warehouseId, l.stockedQty, l.remainingQty, l.basis, l.amount,
        l.capitalized, l.expensed, l.unitCostBefore, l.unitCostAfter]),
    );
    const capitalized = money(lines.reduce((s, l) => s + l.capitalized, 0));
    const expensed = money(total - capitalized);
    await tx.query(
      `UPDATE scm_landed_costs SET status = 'posted', total_amount = $2, capitalized_amount = $3, expensed_amount = $4, posted_at = now(), posted_by = $5, updated_at = now()
        WHERE id = $1`,
      [id, total, capitalized, expensed, scope.userId],
    );
    await auditOf(tx, scope, 'landed_cost', id, 'posted', { total, capitalized, expensed, lines: lines.length }, c.number);
    this.ctx.emit(scope.workspaceId, 'scm.landed_cost.posted', { landedCostId: id, number: c.number, total, capitalized });
    return { id, status: 'posted', totalAmount: total, capitalizedAmount: capitalized, expensedAmount: expensed };
  }

  /**
   * Allocation for a set of receipts. Stocked quantity per GRN line comes from the ledger (receipt
   * or inspection acceptance into on-hand), so rejected units carry no landed cost. The share still
   * in stock is the FIFO layers' remaining quantity, or for average / standard items the warehouse's
   * on-hand capped at what these receipts stocked.
   */
  private async allocate(tx: SqlExecutor, scope: SupplyScope, grnIds: readonly string[], method: 'value' | 'quantity' | 'equal', total: number, lock: boolean): Promise<AllocationLine[]> {
    const rows = await tx.query<{ grnLineId: string; grnId: string; grnNumber: string; itemId: string; sku: string; itemName: string; warehouseId: string; method: string | null; unitCost: number; stockedQty: number; ledgerIds: string[] }>(
      `SELECT l.id AS "grnLineId", g.id AS "grnId", g.number AS "grnNumber", l.item_id AS "itemId", i.sku, i.name AS "itemName", g.warehouse_id AS "warehouseId",
              i.valuation_method AS method, coalesce(l.unit_cost, 0)::float AS "unitCost",
              coalesce(sum(sl.quantity), 0)::float AS "stockedQty", coalesce(array_agg(sl.id) FILTER (WHERE sl.id IS NOT NULL), '{}') AS "ledgerIds"
         FROM scm_grn_lines l JOIN scm_goods_receipts g ON g.id = l.grn_id JOIN scm_items i ON i.id = l.item_id
         LEFT JOIN scm_stock_ledger sl ON sl.source_line_id = l.id AND sl.source_type IN ('grn','inspection') AND sl.bucket = 'on_hand' AND sl.quantity > 0
                                      AND sl.workspace_id = g.workspace_id
        WHERE g.id = ANY($1::uuid[]) AND g.workspace_id = $2
        GROUP BY l.id, g.id, i.id
        ORDER BY i.id, l.id`,
      [grnIds, scope.workspaceId],
    );
    const stocked = rows.filter((r) => r.stockedQty > 0);
    if (stocked.length === 0) throw new ValidationError({ grnIds: 'None of these receipts put stock on hand (fully rejected or service lines)' });
    if (lock) {
      await tx.query(`SELECT id FROM scm_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [[...new Set(stocked.map((r) => r.itemId))]]);
    }
    const basis = stocked.map((r) => (method === 'value' ? r.stockedQty * r.unitCost : method === 'quantity' ? r.stockedQty : 1));
    const amounts = apportion(total, basis.some((b) => b > 0) ? basis : stocked.map((r) => r.stockedQty));

    const layerRemaining = new Map<string, number>();
    const fifoLedger = stocked.filter((r) => (r.method ?? scope.settings.valuationMethod) === 'fifo').flatMap((r) => r.ledgerIds);
    if (fifoLedger.length) {
      const layers = await tx.query<{ ledgerId: string; remaining: number }>(
        `SELECT ledger_id AS "ledgerId", sum(remaining_qty)::float AS remaining FROM scm_cost_layers WHERE ledger_id = ANY($1::uuid[]) GROUP BY ledger_id`,
        [fifoLedger],
      );
      for (const l of layers) layerRemaining.set(l.ledgerId, l.remaining);
    }
    const pairs = [...new Set(stocked.map((r) => `${r.itemId}|${r.warehouseId}`))].map((k) => k.split('|') as [string, string]);
    const onHand = new Map(
      (await tx.query<{ key: string; onHand: number }>(
        `SELECT b.item_id || '|' || b.warehouse_id AS key, sum(b.on_hand)::float AS "onHand"
           FROM scm_stock_balances b JOIN unnest($1::uuid[], $2::uuid[]) AS k(item_id, warehouse_id) ON b.item_id = k.item_id AND b.warehouse_id = k.warehouse_id
          GROUP BY 1`,
        [pairs.map((p) => p[0]), pairs.map((p) => p[1])],
      )).map((r) => [r.key, r.onHand]),
    );
    const stockedByPair = new Map<string, number>();
    for (const r of stocked) stockedByPair.set(`${r.itemId}|${r.warehouseId}`, (stockedByPair.get(`${r.itemId}|${r.warehouseId}`) ?? 0) + r.stockedQty);

    return stocked.map((r, i) => {
      const valuation = r.method ?? scope.settings.valuationMethod;
      const key = `${r.itemId}|${r.warehouseId}`;
      const remaining = valuation === 'fifo'
        ? r.ledgerIds.reduce((s, l) => s + (layerRemaining.get(l) ?? 0), 0)
        : r.stockedQty * Math.min(1, Math.max(onHand.get(key) ?? 0, 0) / (stockedByPair.get(key) || 1));
      const amount = amounts[i]!;
      const capitalized = valuation === 'standard' ? 0 : money(amount * Math.min(1, remaining / r.stockedQty));
      return {
        grnLineId: r.grnLineId, grnId: r.grnId, grnNumber: r.grnNumber, itemId: r.itemId, sku: r.sku, itemName: r.itemName, warehouseId: r.warehouseId,
        method: valuation, stockedQty: qty(r.stockedQty), unitCost: r.unitCost, remainingQty: qty(remaining), basis: Number(basis[i]!.toFixed(4)), amount,
        capitalized, expensed: money(amount - capitalized), unitCostBefore: r.unitCost, unitCostAfter: Number((r.unitCost + amount / r.stockedQty).toFixed(4)),
        ledgerIds: r.ledgerIds,
      };
    });
  }

  async cancelLandedCost(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.landedCosts);
      this.ctx.access.require(scope, S.landedCosts, AccessLevel.UPDATE);
      const c = await this.lockLanded(tx, workspaceId, id);
      if (c.status !== 'draft') throw new ConflictError('LANDED_COST_STATE', `${c.number} is ${c.status}; posted vouchers are permanent`);
      await tx.query(`UPDATE scm_landed_costs SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'landed_cost', id, 'cancelled', { reason }, c.number);
      return { id, status: 'cancelled' };
    });
  }
}
