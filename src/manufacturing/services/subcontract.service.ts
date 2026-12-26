import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { contains, money, nextNumber, pageFrom, paged, Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, MFG_PREFIXES, MFG_SLUGS as M, mfgAudit, mfgScope, recostOrderOperations } from '../common.js';
import type { ProductionService } from './production.service.js';

export const subcontractBody = z.object({
  operationId: z.string().uuid(),
  vendorId: z.string().uuid(),
  quantity: z.number().positive().optional(),
  unitPrice: z.number().min(0),
  dueDate: z.string().regex(ISO_DATE).nullable().optional(),
  notes: z.string().trim().max(5000).nullable().optional(),
  materials: z.array(z.object({ materialId: z.string().uuid(), quantity: z.number().min(0) })).max(200).default([]),
});
export const subcontractQuery = z.object({
  status: z.enum(['draft', 'sent', 'partially_received', 'received', 'cancelled', 'open']).optional(),
  vendorId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const receiveBody = z.object({
  receivedQty: z.number().min(0),
  rejectedQty: z.number().min(0).default(0),
  note: z.string().trim().max(2000).nullable().optional(),
}).refine((b) => b.receivedQty + b.rejectedQty > 0, { message: 'Enter a received or rejected quantity', path: ['receivedQty'] });

type ScoRow = {
  id: string;
  number: string;
  status: string;
  orderId: string;
  operationId: string;
  quantity: number;
  receivedQty: number;
  rejectedQty: number;
  unitPrice: number;
};

/**
 * Operations performed by an outside vendor: components are issued from stock when shipped, and the
 * vendor's charge on accepted quantity becomes part of the production order's operation cost.
 */
export class SubcontractService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly production: ProductionService,
  ) {}

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof subcontractQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.subcontracting);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['s.workspace_id = $1'];
      if (query.status === 'open') where.push(`s.status IN ('draft','sent','partially_received')`);
      else if (query.status) where.push(`s.status = ${p.add(query.status)}`);
      if (query.vendorId) where.push(`s.vendor_id = ${p.add(query.vendorId)}`);
      if (query.orderId) where.push(`s.order_id = ${p.add(query.orderId)}`);
      if (query.q) where.push(`(s.number ILIKE ${p.add(contains(query.q))} OR o.number ILIKE ${p.add(contains(query.q))} OR v.name ILIKE ${p.add(contains(query.q))})`);
      const from = `mfg_subcontract_orders s JOIN mfg_production_orders o ON o.id = s.order_id JOIN scm_vendors v ON v.id = s.vendor_id`;
      const clause = where.join(' AND ');
      const [stats] = await tx.query<{ total: number; open: number; overdue: number; committed: number }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE s.status IN ('sent','partially_received'))::int AS open,
                count(*) FILTER (WHERE s.status IN ('sent','partially_received') AND s.due_date < current_date)::int AS overdue,
                coalesce(sum((s.quantity - s.received_qty - s.rejected_qty) * s.unit_price) FILTER (WHERE s.status IN ('sent','partially_received')), 0)::float AS committed
           FROM ${from} WHERE ${clause}`,
        p.values,
      );
      const items = await tx.query(
        `SELECT s.id, s.number, s.status, s.order_id AS "orderId", o.number AS "orderNumber", s.operation_id AS "operationId", op.name AS "operationName",
                s.vendor_id AS "vendorId", v.name AS "vendorName", i.sku AS "itemSku", i.name AS "itemName",
                s.quantity::float AS quantity, s.received_qty::float AS "receivedQty", s.rejected_qty::float AS "rejectedQty",
                s.unit_price::float AS "unitPrice", s.currency, s.charge_total::float AS "chargeTotal", s.due_date::text AS "dueDate",
                (s.status IN ('sent','partially_received') AND s.due_date < current_date) AS overdue, s.sent_at AS "sentAt", s.created_at AS "createdAt"
           FROM ${from} JOIN mfg_order_operations op ON op.id = s.operation_id JOIN scm_items i ON i.id = o.item_id
          WHERE ${clause}
          ORDER BY (s.status IN ('received','cancelled')), s.due_date NULLS LAST, s.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return {
        stats: { open: stats?.open ?? 0, overdue: stats?.overdue ?? 0, committed: money(stats?.committed ?? 0) },
        currency: scope.settings.baseCurrency,
        ...paged(items, stats?.total ?? 0, page),
      };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.subcontracting);
      return this.load(tx, scope, id);
    });
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [head] = await tx.query(
      `SELECT s.id, s.number, s.status, s.order_id AS "orderId", o.number AS "orderNumber", o.status AS "orderStatus", o.quantity::float AS "orderQty",
              s.operation_id AS "operationId", op.seq AS "operationSeq", op.name AS "operationName", op.status AS "operationStatus",
              w.code AS "workCenterCode", w.name AS "workCenterName", s.vendor_id AS "vendorId", v.code AS "vendorCode", v.name AS "vendorName",
              i.id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
              s.quantity::float AS quantity, s.received_qty::float AS "receivedQty", s.rejected_qty::float AS "rejectedQty",
              s.unit_price::float AS "unitPrice", s.currency, s.charge_total::float AS "chargeTotal", s.due_date::text AS "dueDate", s.notes,
              s.sent_at AS "sentAt", s.received_at AS "receivedAt", s.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
         FROM mfg_subcontract_orders s JOIN mfg_production_orders o ON o.id = s.order_id JOIN mfg_order_operations op ON op.id = s.operation_id
         JOIN mfg_work_centers w ON w.id = op.work_center_id JOIN scm_vendors v ON v.id = s.vendor_id JOIN scm_items i ON i.id = o.item_id
         LEFT JOIN core_users u ON u.id = s.created_by
        WHERE s.id = $1 AND s.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!head) throw new NotFoundError('Subcontract order', id);
    const materials = await tx.query(
      `SELECT sm.id, sm.material_id AS "materialId", sm.item_id AS "itemId", i.sku, i.name, sm.quantity::float AS quantity,
              sm.sent_qty::float AS "sentQty", ${this.access.canSeeCost(scope) ? 'sm.sent_value::float' : 'NULL::float'} AS "sentValue"
         FROM mfg_subcontract_materials sm JOIN scm_items i ON i.id = sm.item_id WHERE sm.subcontract_id = $1 ORDER BY i.sku`,
      [id],
    );
    return { ...head, materials };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof subcontractBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.subcontracting);
      const [op] = await tx.query<{ orderId: string; orderStatus: string; orderQty: number; producedQty: number; status: string; kind: string; code: string }>(
        `SELECT op.order_id AS "orderId", o.status AS "orderStatus", o.quantity::float AS "orderQty", o.produced_qty::float AS "producedQty",
                op.status, w.kind, w.code
           FROM mfg_order_operations op JOIN mfg_production_orders o ON o.id = op.order_id JOIN mfg_work_centers w ON w.id = op.work_center_id
          WHERE op.id = $1 AND op.workspace_id = $2 FOR UPDATE OF o`,
        [body.operationId, workspaceId],
      );
      if (!op) throw new ValidationError({ operationId: 'Unknown operation' });
      if (op.kind !== 'subcontract') throw new ValidationError({ operationId: `Work center ${op.code} is not a subcontract work center` });
      if (!['released', 'in_progress'].includes(op.orderStatus)) throw new ConflictError('MFG_ORDER_STATE', 'Release the production order before subcontracting');
      if (op.status === 'done') throw new ConflictError('MFG_OP_DONE', 'This operation is already complete');
      const [vendor] = await tx.query<{ status: string; currency: string; name: string }>(
        `SELECT status, currency, name FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.vendorId, workspaceId],
      );
      if (!vendor) throw new ValidationError({ vendorId: 'Unknown vendor' });
      if (vendor.status !== 'active') throw new ValidationError({ vendorId: `${vendor.name} is ${vendor.status.replace(/_/g, ' ')}` });
      const [outstanding] = await tx.query<{ qty: number }>(
        `SELECT coalesce(sum(quantity - rejected_qty), 0)::float AS qty FROM mfg_subcontract_orders WHERE operation_id = $1 AND status <> 'cancelled'`,
        [body.operationId],
      );
      const remaining = qty(op.orderQty - (outstanding?.qty ?? 0));
      const quantity = body.quantity ?? remaining;
      if (quantity <= 0 || quantity > remaining + 1e-9) throw new ValidationError({ quantity: `Up to ${remaining} can still be subcontracted for this operation` });

      const materials = await tx.query<{ id: string; itemId: string; requiredQty: number; issuedQty: number }>(
        `SELECT id, item_id AS "itemId", required_qty::float AS "requiredQty", issued_qty::float AS "issuedQty" FROM mfg_order_materials WHERE order_id = $1`,
        [op.orderId],
      );
      const byId = new Map(materials.map((m) => [m.id, m]));
      for (const [i, m] of body.materials.entries()) {
        if (!byId.has(m.materialId)) throw new ValidationError({ [`materials.${i}.materialId`]: 'Not a material of this production order' });
      }
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'mfg_sco', MFG_PREFIXES);
      await tx.query(
        `INSERT INTO mfg_subcontract_orders (id, organization_id, workspace_id, number, order_id, operation_id, vendor_id, quantity, unit_price, currency, due_date, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, scope.organizationId, workspaceId, number, op.orderId, body.operationId, body.vendorId, quantity, body.unitPrice,
          vendor.currency || scope.settings.baseCurrency, body.dueDate ?? null, body.notes ?? null, scope.userId],
      );
      for (const m of body.materials.filter((x) => x.quantity > 0)) {
        await tx.query(
          `INSERT INTO mfg_subcontract_materials (id, subcontract_id, material_id, item_id, quantity) VALUES ($1,$2,$3,$4,$5)`,
          [randomUUID(), id, m.materialId, byId.get(m.materialId)!.itemId, m.quantity],
        );
      }
      await mfgAudit(tx, scope, 'mfg_subcontract_order', id, 'created', { operationId: body.operationId, vendorId: body.vendorId, quantity }, number);
      return this.load(tx, scope, id);
    });
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<ScoRow> {
    const rows = await tx.query<ScoRow>(
      `SELECT id, number, status, order_id AS "orderId", operation_id AS "operationId", quantity::float AS quantity,
              received_qty::float AS "receivedQty", rejected_qty::float AS "rejectedQty", unit_price::float AS "unitPrice"
         FROM mfg_subcontract_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Subcontract order', id);
    return rows[0];
  }

  /** Ships to the vendor: components listed on the order leave stock through the production order. */
  async send(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.subcontracting);
      const sco = await this.lock(tx, workspaceId, id);
      if (sco.status !== 'draft') throw new ConflictError('MFG_SCO_STATE', `${sco.number} has already been ${sco.status.replace(/_/g, ' ')}`);
      const lines = await tx.query<{ id: string; materialId: string; quantity: number }>(
        `SELECT id, material_id AS "materialId", quantity::float AS quantity FROM mfg_subcontract_materials WHERE subcontract_id = $1`,
        [id],
      );
      const issued = lines.length
        ? await this.production.issueMaterialsTx(tx, scope, sco.orderId, lines.map((l) => ({ materialId: l.materialId, quantity: l.quantity })), `Sent to subcontractor on ${sco.number}`)
        : new Map<string, number>();
      for (const l of lines) {
        await tx.query(`UPDATE mfg_subcontract_materials SET sent_qty = quantity, sent_value = $2 WHERE id = $1`, [l.id, issued.get(l.materialId) ?? 0]);
      }
      await tx.query(`UPDATE mfg_subcontract_orders SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await tx.query(
        `UPDATE mfg_order_operations SET status = 'in_progress', started_at = coalesce(started_at, now()) WHERE id = $1 AND status = 'pending'`,
        [sco.operationId],
      );
      await tx.query(
        `UPDATE mfg_production_orders SET status = 'in_progress', started_at = coalesce(started_at, now()), updated_at = now() WHERE id = $1 AND status = 'released'`,
        [sco.orderId],
      );
      await mfgAudit(tx, scope, 'mfg_subcontract_order', id, 'sent', { materials: lines.length }, sco.number);
      return this.load(tx, scope, id);
    });
  }

  /** Records accepted and rejected quantity back from the vendor; accepted quantity is charged. */
  async receive(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof receiveBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.subcontracting);
      const sco = await this.lock(tx, workspaceId, id);
      if (!['sent', 'partially_received'].includes(sco.status)) throw new ConflictError('MFG_SCO_STATE', `${sco.number} is ${sco.status.replace(/_/g, ' ')}`);
      const open = qty(sco.quantity - sco.receivedQty - sco.rejectedQty);
      if (body.receivedQty + body.rejectedQty > open + 1e-9) throw new ValidationError({ receivedQty: `Only ${open} is still with the vendor` });
      const done = body.receivedQty + body.rejectedQty >= open - 1e-9;
      const charge = money(body.receivedQty * sco.unitPrice);
      await tx.query(
        `UPDATE mfg_subcontract_orders
            SET received_qty = received_qty + $2, rejected_qty = rejected_qty + $3, charge_total = charge_total + $4,
                status = $5, received_at = CASE WHEN $5 = 'received' THEN now() ELSE received_at END,
                notes = CASE WHEN $6::text IS NULL THEN notes ELSE concat_ws(E'\n', notes, $6::text) END, updated_at = now()
          WHERE id = $1`,
        [id, body.receivedQty, body.rejectedQty, charge, done ? 'received' : 'partially_received', body.note ?? null],
      );
      if (done) {
        const [pending] = await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM mfg_subcontract_orders WHERE operation_id = $1 AND id <> $2 AND status IN ('draft','sent','partially_received')`,
          [sco.operationId, id],
        );
        if (!pending?.n) {
          await tx.query(`UPDATE mfg_order_operations SET status = 'done', finished_at = now() WHERE id = $1 AND status <> 'done'`, [sco.operationId]);
        }
      }
      await tx.query(
        `UPDATE mfg_order_operations SET good_qty = good_qty + $2, scrap_qty = scrap_qty + $3 WHERE id = $1`,
        [sco.operationId, body.receivedQty, body.rejectedQty],
      );
      await recostOrderOperations(tx, sco.orderId);
      await mfgAudit(tx, scope, 'mfg_subcontract_order', id, 'received', { receivedQty: body.receivedQty, rejectedQty: body.rejectedQty, charge }, sco.number);
      return this.load(tx, scope, id);
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.subcontracting);
      const sco = await this.lock(tx, workspaceId, id);
      if (sco.status !== 'draft') {
        throw new ConflictError('MFG_SCO_STATE', 'Only unsent subcontract orders can be cancelled; receive the rest as rejected instead');
      }
      await tx.query(`UPDATE mfg_subcontract_orders SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await mfgAudit(tx, scope, 'mfg_subcontract_order', id, 'cancelled', {}, sco.number);
      return this.load(tx, scope, id);
    });
  }
}
