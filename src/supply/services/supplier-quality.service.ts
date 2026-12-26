import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { MFG_PREFIXES, mfgLink } from '../../manufacturing/common.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { addDaysIso, contains, nextNumber, paged, pageFrom, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = (max: number) => z.string().trim().max(max).nullable().optional();
const SEVERITY = ['minor', 'major', 'critical'] as const;
const CAR_STATUS = ['open', 'responded', 'verifying', 'closed', 'cancelled'] as const;
/** Days a supplier gets to answer, by severity. */
const RESPONSE_DAYS: Record<(typeof SEVERITY)[number], number> = { critical: 7, major: 14, minor: 30 };

export const dashboardQuery = z.object({ days: z.coerce.number().int().min(30).max(730).default(180) });

export const raiseNcrBody = z.object({
  grnLineIds: z.array(uuid).max(200).optional(),
  severity: z.enum(SEVERITY).default('major'),
  ownerUserId: uuid.nullable().optional(),
  dueDate: isoDate.nullable().optional(),
  description: text(4000),
  requestCorrectiveAction: z.boolean().default(false),
});

export const carListQuery = z.object({
  status: z.enum([...CAR_STATUS, 'active', 'overdue']).optional(),
  vendorId: uuid.optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export const carBody = z.object({
  vendorId: uuid.optional(),
  ncrId: uuid.nullable().optional(),
  title: z.string().trim().min(3).max(200).optional(),
  description: text(4000),
  severity: z.enum(SEVERITY).optional(),
  responseDue: isoDate.optional(),
  ownerUserId: uuid.nullable().optional(),
}).refine((b) => b.vendorId || b.ncrId, { message: 'Pick a supplier or a non-conformance report', path: ['vendorId'] });

export const carResponseBody = z.object({
  rootCause: z.string().trim().min(10).max(4000),
  containment: z.string().trim().min(3).max(4000),
  correctiveAction: z.string().trim().min(10).max(4000),
  preventiveAction: text(4000),
});

export const carReviewBody = z.object({
  accept: z.boolean(),
  note: text(2000),
  verifyBy: isoDate.optional(),
  responseDue: isoDate.optional(),
}).refine((b) => b.accept || (b.note && b.note.length >= 3), { message: 'Tell the supplier what is missing', path: ['note'] });

export const carVerifyBody = z.object({
  effective: z.boolean(),
  note: z.string().trim().min(3).max(2000),
});

export const carCancelBody = z.object({ reason: z.string().trim().min(3).max(1000) });

type CarRow = {
  id: string; organizationId: string; workspaceId: string; number: string; vendorId: string; vendorName: string; ncrId: string | null;
  title: string; severity: string; status: string; responseDue: string; rejections: number; ownerUserId: string | null;
};

const userName = (a: string) => `nullif(trim(concat_ws(' ', ${a}.first_name, ${a}.last_name)), '')`;
const CAR_COLS = `c.id, c.organization_id AS "organizationId", c.workspace_id AS "workspaceId", c.number, c.vendor_id AS "vendorId", v.name AS "vendorName",
  c.ncr_id AS "ncrId", c.title, c.severity, c.status, c.response_due::text AS "responseDue", c.rejections, c.owner_user_id AS "ownerUserId"`;
const CAR_DETAIL = `${CAR_COLS}, c.description, c.root_cause AS "rootCause", c.containment, c.corrective_action AS "correctiveAction",
  c.preventive_action AS "preventiveAction", c.responded_at AS "respondedAt", c.responded_via AS "respondedVia", ${userName('ru')} AS "respondedByName",
  c.review_note AS "reviewNote", c.reviewed_at AS "reviewedAt", ${userName('rv')} AS "reviewedByName", c.verify_by::text AS "verifyBy",
  c.effective, c.verification_note AS "verificationNote", c.verified_at AS "verifiedAt", ${userName('vu')} AS "verifiedByName",
  ${userName('ou')} AS "ownerName", c.created_at AS "createdAt", c.closed_at AS "closedAt",
  n.number AS "ncrNumber", n.status AS "ncrStatus", n.quantity::float AS "ncrQuantity", i.name AS "itemName", i.sku AS "itemSku",
  g.number AS "grnNumber", po.number AS "poNumber"`;
const CAR_JOINS = `JOIN scm_vendors v ON v.id = c.vendor_id
  LEFT JOIN mfg_ncrs n ON n.id = c.ncr_id
  LEFT JOIN scm_items i ON i.id = n.item_id
  LEFT JOIN scm_goods_receipts g ON g.id = n.grn_id
  LEFT JOIN scm_purchase_orders po ON po.id = n.po_id
  LEFT JOIN core_users ru ON ru.id = c.responded_by
  LEFT JOIN core_users rv ON rv.id = c.reviewed_by
  LEFT JOIN core_users vu ON vu.id = c.verified_by
  LEFT JOIN core_users ou ON ou.id = c.owner_user_id`;
/** Columns a supplier may see: internal owner names and review authorship stay private. */
const PORTAL_COLS = `c.id, c.number, c.title, c.description, c.severity, c.status, c.response_due::text AS "responseDue", c.rejections,
  c.root_cause AS "rootCause", c.containment, c.corrective_action AS "correctiveAction", c.preventive_action AS "preventiveAction",
  c.responded_at AS "respondedAt", c.review_note AS "reviewNote", c.reviewed_at AS "reviewedAt", c.verify_by::text AS "verifyBy",
  c.effective, c.verification_note AS "verificationNote", c.created_at AS "createdAt", c.closed_at AS "closedAt",
  n.number AS "ncrNumber", n.quantity::float AS "ncrQuantity", i.name AS "itemName", i.sku AS "itemSku", g.number AS "grnNumber",
  g.delivery_note_no AS "deliveryNoteNo", po.number AS "poNumber"`;

/**
 * Supplier quality: rejected receipts become non-conformance reports tied to the supplier,
 * receipt and purchase order; supplier corrective action requests (SCARs) collect the
 * supplier's root cause and fix, are reviewed, then verified as effective before closing;
 * and a per-supplier scorecard reports rejection rates in parts per million.
 */
export class SupplierQualityService {
  constructor(private readonly ctx: SupplyContext) {}

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, level: number = AccessLevel.READ) {
    const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.supplierQuality);
    this.ctx.access.require(scope, S.supplierQuality, level);
    return scope;
  }

  // =============================== Scorecard ===============================

  async dashboard(actor: Actor, workspaceId: string, query: z.infer<typeof dashboardQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const since = addDaysIso(todayIso(), -query.days);
      const suppliers = await tx.query<Record<string, unknown> & { inspectedQty: number; rejectedQty: number }>(
        `WITH insp AS (
           SELECT g.vendor_id, count(DISTINCT s.id)::int AS lots,
                  count(DISTINCT s.id) FILTER (WHERE l.rejected_qty > 0)::int AS "failedLots",
                  coalesce(sum(l.inspected_qty), 0)::float AS "inspectedQty", coalesce(sum(l.rejected_qty), 0)::float AS "rejectedQty",
                  max(s.inspected_at) FILTER (WHERE l.rejected_qty > 0) AS "lastRejection"
             FROM scm_inspections s
             JOIN scm_goods_receipts g ON g.id = s.grn_id
             JOIN scm_inspection_lines l ON l.inspection_id = s.id
            WHERE s.workspace_id = $1 AND s.status = 'completed' AND s.inspected_at >= $2::date
            GROUP BY g.vendor_id),
         ncr AS (
           SELECT vendor_id, count(*)::int AS ncrs, count(*) FILTER (WHERE status NOT IN ('closed','cancelled'))::int AS "openNcrs",
                  coalesce(sum(scrapped_value), 0)::float AS "scrappedValue"
             FROM mfg_ncrs WHERE workspace_id = $1 AND vendor_id IS NOT NULL AND created_at >= $2::date GROUP BY vendor_id),
         car AS (
           SELECT vendor_id, count(*) FILTER (WHERE status IN ('open','responded','verifying'))::int AS "openCars",
                  count(*) FILTER (WHERE status = 'open' AND response_due < CURRENT_DATE)::int AS "overdueCars",
                  count(*) FILTER (WHERE status = 'closed' AND effective)::int AS "closedCars",
                  avg(extract(epoch FROM responded_at - created_at) / 86400) FILTER (WHERE responded_at IS NOT NULL)::float AS "avgResponseDays",
                  count(*) FILTER (WHERE responded_at IS NOT NULL)::int AS responded,
                  count(*) FILTER (WHERE responded_at IS NOT NULL AND responded_at::date <= response_due)::int AS "respondedOnTime"
             FROM scm_supplier_cars WHERE workspace_id = $1 AND status <> 'cancelled'
              AND (created_at >= $2::date OR status IN ('open','responded','verifying')) GROUP BY vendor_id)
         SELECT v.id AS "vendorId", v.name AS "vendorName", v.code AS "vendorCode", v.score::float AS score, v.rating,
                coalesce(insp.lots, 0) AS lots, coalesce(insp."failedLots", 0) AS "failedLots",
                coalesce(insp."inspectedQty", 0) AS "inspectedQty", coalesce(insp."rejectedQty", 0) AS "rejectedQty", insp."lastRejection",
                coalesce(ncr.ncrs, 0) AS ncrs, coalesce(ncr."openNcrs", 0) AS "openNcrs", coalesce(ncr."scrappedValue", 0) AS "scrappedValue",
                coalesce(car."openCars", 0) AS "openCars", coalesce(car."overdueCars", 0) AS "overdueCars", coalesce(car."closedCars", 0) AS "closedCars",
                car."avgResponseDays", coalesce(car.responded, 0) AS responded, coalesce(car."respondedOnTime", 0) AS "respondedOnTime"
           FROM scm_vendors v
           LEFT JOIN insp ON insp.vendor_id = v.id
           LEFT JOIN ncr ON ncr.vendor_id = v.id
           LEFT JOIN car ON car.vendor_id = v.id
          WHERE v.workspace_id = $1 AND (insp.vendor_id IS NOT NULL OR ncr.vendor_id IS NOT NULL OR car.vendor_id IS NOT NULL)`,
        [workspaceId, since],
      );
      const rows = suppliers
        .map((s) => ({ ...s, ppm: s.inspectedQty > 0 ? Math.round((s.rejectedQty / s.inspectedQty) * 1e6) : null,
          acceptanceRate: s.inspectedQty > 0 ? Math.round((1 - s.rejectedQty / s.inspectedQty) * 1000) / 10 : null }))
        .sort((a, b) => (b.ppm ?? -1) - (a.ppm ?? -1) || Number((b as Record<string, unknown>).openCars) - Number((a as Record<string, unknown>).openCars));
      const inspected = rows.reduce((t, r) => t + r.inspectedQty, 0);
      const rejected = rows.reduce((t, r) => t + r.rejectedQty, 0);
      const sum = (k: string) => rows.reduce((t, r) => t + Number((r as Record<string, unknown>)[k] ?? 0), 0);
      const responded = sum('responded');

      const unreported = await tx.query(
        `SELECT s.id AS "inspectionId", s.number AS "inspectionNumber", s.inspected_at AS "inspectedAt", s.remarks,
                gl.id AS "grnLineId", l.rejected_qty::float AS "rejectedQty", l.inspected_qty::float AS "inspectedQty", l.remarks AS "lineRemarks",
                g.id AS "grnId", g.number AS "grnNumber", po.id AS "poId", po.number AS "poNumber",
                v.id AS "vendorId", v.name AS "vendorName", it.id AS "itemId", it.name AS "itemName", it.sku AS "itemSku",
                (l.rejected_qty * gl.unit_cost)::float AS value
           FROM scm_inspection_lines l
           JOIN scm_inspections s ON s.id = l.inspection_id
           JOIN scm_grn_lines gl ON gl.id = l.grn_line_id
           JOIN scm_goods_receipts g ON g.id = s.grn_id
           JOIN scm_purchase_orders po ON po.id = g.po_id
           JOIN scm_vendors v ON v.id = g.vendor_id
           LEFT JOIN scm_items it ON it.id = gl.item_id
          WHERE s.workspace_id = $1 AND s.status = 'completed' AND l.rejected_qty > 0 AND s.inspected_at >= $2::date
            AND NOT EXISTS (SELECT 1 FROM mfg_ncrs n WHERE n.grn_line_id = gl.id AND n.status <> 'cancelled')
          ORDER BY s.inspected_at DESC LIMIT 50`,
        [workspaceId, since],
      );

      return {
        days: query.days,
        since,
        canWrite: this.ctx.access.can(scope, S.supplierQuality, AccessLevel.WRITE),
        totals: {
          suppliers: rows.length,
          lots: sum('lots'),
          failedLots: sum('failedLots'),
          inspectedQty: inspected,
          rejectedQty: rejected,
          ppm: inspected > 0 ? Math.round((rejected / inspected) * 1e6) : null,
          openNcrs: sum('openNcrs'),
          openCars: sum('openCars'),
          overdueCars: sum('overdueCars'),
          onTimeResponseRate: responded > 0 ? Math.round((sum('respondedOnTime') / responded) * 1000) / 10 : null,
        },
        suppliers: rows,
        unreported,
      };
    });
  }

  // =============================== Non-conformances from receiving ===============================

  /** One non-conformance report per rejected inspection line that does not already have one. */
  async raiseFromInspection(actor: Actor, workspaceId: string, inspectionId: string, body: z.infer<typeof raiseNcrBody>) {
    const result = await this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const heads = await tx.query<{ id: string; number: string; status: string; remarks: string | null; grnId: string; grnNumber: string; poId: string; poNumber: string;
        vendorId: string; vendorName: string; warehouseId: string }>(
        `SELECT s.id, s.number, s.status, s.remarks, g.id AS "grnId", g.number AS "grnNumber", g.po_id AS "poId", po.number AS "poNumber",
                g.vendor_id AS "vendorId", v.name AS "vendorName", g.warehouse_id AS "warehouseId"
           FROM scm_inspections s JOIN scm_goods_receipts g ON g.id = s.grn_id
           JOIN scm_purchase_orders po ON po.id = g.po_id JOIN scm_vendors v ON v.id = g.vendor_id
          WHERE s.id = $1 AND s.workspace_id = $2 FOR UPDATE OF s`,
        [inspectionId, workspaceId],
      );
      const head = heads[0];
      if (!head) throw new NotFoundError('Inspection', inspectionId);
      if (head.status !== 'completed') throw new ConflictError('INSPECTION_STATE', `Inspection ${head.number} is not completed yet`);
      if (body.ownerUserId) {
        const ok = await tx.query(`SELECT 1 FROM core_members WHERE user_id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.ownerUserId, workspaceId]);
        if (!ok.length) throw new ValidationError({ ownerUserId: 'Not a member of this workspace' });
      }

      const lines = await tx.query<{ grnLineId: string; itemId: string | null; itemName: string | null; batchId: string | null; batchNo: string | null;
        rejectedQty: number; unitCost: number; remarks: string | null; reported: boolean }>(
        `SELECT gl.id AS "grnLineId", gl.item_id AS "itemId", it.name AS "itemName", gl.batch_id AS "batchId", gl.batch_no AS "batchNo",
                l.rejected_qty::float AS "rejectedQty", gl.unit_cost::float AS "unitCost", l.remarks,
                EXISTS (SELECT 1 FROM mfg_ncrs n WHERE n.grn_line_id = gl.id AND n.status <> 'cancelled') AS reported
           FROM scm_inspection_lines l JOIN scm_grn_lines gl ON gl.id = l.grn_line_id LEFT JOIN scm_items it ON it.id = gl.item_id
          WHERE l.inspection_id = $1 AND l.rejected_qty > 0
          ORDER BY it.name`,
        [inspectionId],
      );
      const wanted = body.grnLineIds ? new Set(body.grnLineIds) : null;
      if (wanted) {
        const known = new Set(lines.map((l) => l.grnLineId));
        const stray = [...wanted].find((id) => !known.has(id));
        if (stray) throw new ValidationError({ grnLineIds: 'Only lines with rejected quantity on this inspection can be reported' });
      }
      const todo = lines.filter((l) => !l.reported && (!wanted || wanted.has(l.grnLineId)));
      if (!todo.length) throw new ConflictError('NCR_EXISTS', lines.length ? 'Every rejected line on this inspection already has a non-conformance report' : 'Nothing was rejected on this inspection');

      const created: { id: string; number: string; grnLineId: string }[] = [];
      for (const line of todo) {
        const id = randomUUID();
        const number = await nextNumber(tx, scope.organizationId, 'mfg_ncr', MFG_PREFIXES);
        const description = [body.description, line.remarks, head.remarks].filter(Boolean).join('\n\n') || null;
        await tx.query(
          `INSERT INTO mfg_ncrs (id, organization_id, workspace_id, number, title, source, severity, item_id, warehouse_id, batch_id, quantity, description,
                                 owner_user_id, due_date, created_by, vendor_id, po_id, grn_id, grn_line_id, inspection_id)
           VALUES ($1,$2,$3,$4,$5,'receiving',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [id, scope.organizationId, workspaceId, number, `Rejected on receipt: ${line.itemName ?? 'item'} from ${head.vendorName}`.slice(0, 200),
            body.severity, line.itemId, head.warehouseId, line.batchId, line.rejectedQty, description, body.ownerUserId ?? null, body.dueDate ?? null,
            scope.userId, head.vendorId, head.poId, head.grnId, line.grnLineId, inspectionId],
        );
        await auditOf(tx, scope, 'mfg_ncr', id, 'created', { source: 'receiving', inspection: head.number, grn: head.grnNumber, rejectedQty: line.rejectedQty }, number);
        created.push({ id, number, grnLineId: line.grnLineId });
      }
      if (body.ownerUserId) {
        await this.ctx.notifier.notifyMany(tx, [body.ownerUserId], {
          workspaceId, kind: 'mfg.ncr.assigned', title: `${created.map((c) => c.number).join(', ')} assigned to you`,
          body: `${head.vendorName}: rejected on ${head.grnNumber}`, actionUrl: mfgLink(scope, `ncr?open=${created[0]!.id}`), metadata: { ncrIds: created.map((c) => c.id) },
        });
      }

      let car: { id: string; number: string } | null = null;
      if (body.requestCorrectiveAction) {
        const items = todo.map((l) => `${l.itemName ?? 'Item'}${l.batchNo ? ` (batch ${l.batchNo})` : ''}: ${l.rejectedQty} rejected`).join('\n');
        car = await this.insertCar(tx, scope, {
          vendorId: head.vendorId, vendorName: head.vendorName, ncrId: created[0]!.id, severity: body.severity,
          title: `Rejected material on ${head.grnNumber} (${head.poNumber})`,
          description: [`Inspection ${head.number} rejected material received on ${head.grnNumber} against ${head.poNumber}.`, items, body.description].filter(Boolean).join('\n\n'),
          responseDue: null, ownerUserId: body.ownerUserId ?? null,
        });
      }
      this.ctx.emit(workspaceId, 'scm.ncr.raised', { inspectionId, vendorId: head.vendorId, ncrIds: created.map((c) => c.id), carId: car?.id ?? null });
      return { inspection: head.number, ncrs: created, car };
    });
    return result;
  }

  // =============================== Corrective action requests ===============================

  async cars(actor: Actor, workspaceId: string, query: z.infer<typeof carListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const params: unknown[] = [workspaceId];
      const where = ['c.workspace_id = $1'];
      if (query.status === 'active') where.push(`c.status IN ('open','responded','verifying')`);
      else if (query.status === 'overdue') where.push(`c.status = 'open' AND c.response_due < CURRENT_DATE`);
      else if (query.status) { params.push(query.status); where.push(`c.status = $${params.length}`); }
      if (query.vendorId) { params.push(query.vendorId); where.push(`c.vendor_id = $${params.length}`); }
      if (query.q) { params.push(contains(query.q)); where.push(`(c.number ILIKE $${params.length} OR c.title ILIKE $${params.length} OR v.name ILIKE $${params.length})`); }
      const filter = where.join(' AND ');
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_supplier_cars c JOIN scm_vendors v ON v.id = c.vendor_id WHERE ${filter}`, params);
      const items = await tx.query(
        `SELECT ${CAR_COLS}, n.number AS "ncrNumber", c.created_at AS "createdAt", c.responded_at AS "respondedAt", c.verify_by::text AS "verifyBy",
                (c.status = 'open' AND c.response_due < CURRENT_DATE) AS overdue
           FROM scm_supplier_cars c JOIN scm_vendors v ON v.id = c.vendor_id LEFT JOIN mfg_ncrs n ON n.id = c.ncr_id
          WHERE ${filter}
          ORDER BY CASE c.status WHEN 'responded' THEN 0 WHEN 'open' THEN 1 WHEN 'verifying' THEN 2 ELSE 3 END, c.response_due, c.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        params,
      );
      const [stats] = await tx.query(
        `SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status = 'open' AND response_due < CURRENT_DATE)::int AS overdue,
                count(*) FILTER (WHERE status = 'responded')::int AS "toReview", count(*) FILTER (WHERE status = 'verifying')::int AS verifying,
                count(*) FILTER (WHERE status = 'verifying' AND verify_by <= CURRENT_DATE)::int AS "verifyDue"
           FROM scm_supplier_cars WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...paged(items, count?.n ?? 0, page), stats };
    });
  }

  async car(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const rows = await tx.query<Record<string, unknown>>(`SELECT ${CAR_DETAIL} FROM scm_supplier_cars c ${CAR_JOINS} WHERE c.id = $1 AND c.workspace_id = $2`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Corrective action request', id);
      const history = await tx.query(
        `SELECT a.action, a.data, a.created_at AS "at", ${userName('u')} AS "byName"
           FROM scm_audit_log a LEFT JOIN core_users u ON u.id = a.actor_id
          WHERE a.workspace_id = $1 AND a.entity = 'supplier_car' AND a.entity_id = $2 ORDER BY a.created_at`,
        [workspaceId, id],
      );
      return {
        ...rows[0],
        history,
        ncrLink: rows[0].ncrId ? mfgLink(scope, `ncr?open=${rows[0].ncrId}`) : null,
        canWrite: this.ctx.access.can(scope, S.supplierQuality, AccessLevel.WRITE),
        canUpdate: this.ctx.access.can(scope, S.supplierQuality, AccessLevel.UPDATE),
      };
    });
  }

  async createCar(actor: Actor, workspaceId: string, body: z.infer<typeof carBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      let ncr: { id: string; number: string; title: string; severity: (typeof SEVERITY)[number]; vendorId: string | null; status: string; description: string | null } | undefined;
      if (body.ncrId) {
        [ncr] = await tx.query<NonNullable<typeof ncr>>(
          `SELECT id, number, title, severity, vendor_id AS "vendorId", status, description FROM mfg_ncrs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
          [body.ncrId, workspaceId]);
        if (!ncr) throw new ValidationError({ ncrId: 'Not found in this workspace' });
        if (ncr.status === 'cancelled') throw new ConflictError('NCR_STATE', `${ncr.number} is cancelled`);
        if (ncr.vendorId && body.vendorId && ncr.vendorId !== body.vendorId) throw new ValidationError({ vendorId: `${ncr.number} is linked to a different supplier` });
      }
      const vendorId = body.vendorId ?? ncr?.vendorId;
      if (!vendorId) throw new ValidationError({ vendorId: `Pick the supplier responsible for ${ncr?.number ?? 'this issue'}` });
      const vendors = await tx.query<{ name: string }>(`SELECT name FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [vendorId, workspaceId]);
      if (!vendors[0]) throw new ValidationError({ vendorId: 'Not found in this workspace' });
      if (ncr && !ncr.vendorId) await tx.query(`UPDATE mfg_ncrs SET vendor_id = $2, updated_at = now() WHERE id = $1`, [ncr.id, vendorId]);
      if (body.ownerUserId) {
        const ok = await tx.query(`SELECT 1 FROM core_members WHERE user_id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.ownerUserId, workspaceId]);
        if (!ok.length) throw new ValidationError({ ownerUserId: 'Not a member of this workspace' });
      }
      const title = body.title ?? (ncr ? `${ncr.number}: ${ncr.title}` : null);
      if (!title) throw new ValidationError({ title: 'Give the request a title' });
      return this.insertCar(tx, scope, {
        vendorId, vendorName: vendors[0].name, ncrId: ncr?.id ?? null, severity: body.severity ?? ncr?.severity ?? 'major',
        title: title.slice(0, 200), description: body.description ?? ncr?.description ?? null, responseDue: body.responseDue ?? null,
        ownerUserId: body.ownerUserId ?? scope.userId,
      });
    });
  }

  private async insertCar(tx: SqlExecutor, scope: SupplyScope, c: { vendorId: string; vendorName: string; ncrId: string | null; severity: (typeof SEVERITY)[number];
    title: string; description: string | null; responseDue: string | null; ownerUserId: string | null }) {
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'supplier_car');
    const due = c.responseDue ?? addDaysIso(todayIso(), RESPONSE_DAYS[c.severity]);
    if (due < todayIso()) throw new ValidationError({ responseDue: 'The response date cannot be in the past' });
    await tx.query(
      `INSERT INTO scm_supplier_cars (id, organization_id, workspace_id, number, vendor_id, ncr_id, title, description, severity, response_due, owner_user_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, scope.organizationId, scope.workspaceId, number, c.vendorId, c.ncrId, c.title, c.description, c.severity, due, c.ownerUserId ?? scope.userId, scope.userId],
    );
    await auditOf(tx, scope, 'supplier_car', id, 'created', { vendor: c.vendorName, severity: c.severity, responseDue: due }, number);
    await this.notifyVendor(tx, scope.workspaceId, c.vendorId, id, `Corrective action requested: ${number}`, `${c.title}. Please send your root cause and corrective action by ${due}.`);
    this.ctx.emit(scope.workspaceId, 'scm.car.requested', { carId: id, number, vendorId: c.vendorId, ncrId: c.ncrId });
    return { id, number, responseDue: due };
  }

  private async lockCar(tx: SqlExecutor, workspaceId: string, id: string, vendorId?: string): Promise<CarRow> {
    const rows = await tx.query<CarRow>(
      `SELECT ${CAR_COLS} FROM scm_supplier_cars c JOIN scm_vendors v ON v.id = c.vendor_id
        WHERE c.id = $1 AND c.workspace_id = $2 ${vendorId ? 'AND c.vendor_id = $3' : ''} FOR UPDATE OF c`,
      vendorId ? [id, workspaceId, vendorId] : [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Corrective action request', id);
    return rows[0];
  }

  /** Records the supplier's answer, typed in by a buyer on the supplier's behalf. */
  async respond(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof carResponseBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.WRITE);
      const car = await this.lockCar(tx, workspaceId, id);
      await this.saveResponse(tx, car, body, scope.userId, 'internal');
      await auditOf(tx, scope, 'supplier_car', id, 'responded', { via: 'internal' }, car.number);
      return { id, status: 'responded' };
    });
  }

  private async saveResponse(tx: SqlExecutor, car: CarRow, body: z.infer<typeof carResponseBody>, userId: string, via: 'portal' | 'internal') {
    if (car.status !== 'open') throw new ConflictError('CAR_STATE', car.status === 'responded' ? `${car.number} has already been answered and is waiting for review` : `${car.number} is ${car.status}`);
    await tx.query(
      `UPDATE scm_supplier_cars SET status = 'responded', root_cause = $2, containment = $3, corrective_action = $4, preventive_action = $5,
              responded_at = now(), responded_by = $6, responded_via = $7, updated_at = now() WHERE id = $1`,
      [car.id, body.rootCause, body.containment, body.correctiveAction, body.preventiveAction ?? null, userId, via],
    );
    this.ctx.emit(car.workspaceId, 'scm.car.responded', { carId: car.id, number: car.number, vendorId: car.vendorId, via });
  }

  async review(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof carReviewBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.UPDATE);
      const car = await this.lockCar(tx, workspaceId, id);
      if (car.status !== 'responded') throw new ConflictError('CAR_STATE', `${car.number} has no supplier response to review`);
      const today = todayIso();
      if (body.accept) {
        const verifyBy = body.verifyBy ?? addDaysIso(today, 30);
        if (verifyBy < today) throw new ValidationError({ verifyBy: 'Pick a date from today onwards' });
        await tx.query(
          `UPDATE scm_supplier_cars SET status = 'verifying', review_note = $2, reviewed_by = $3, reviewed_at = now(), verify_by = $4, updated_at = now() WHERE id = $1`,
          [id, body.note ?? null, scope.userId, verifyBy]);
        await auditOf(tx, scope, 'supplier_car', id, 'accepted', { verifyBy, note: body.note ?? null }, car.number);
        await this.notifyVendor(tx, workspaceId, car.vendorId, id, `${car.number}: corrective action accepted`, `We will check its effectiveness by ${verifyBy}.`);
        return { id, status: 'verifying', verifyBy };
      }
      const due = body.responseDue ?? addDaysIso(today, 7);
      if (due < today) throw new ValidationError({ responseDue: 'Pick a date from today onwards' });
      await tx.query(
        `UPDATE scm_supplier_cars SET status = 'open', review_note = $2, reviewed_by = $3, reviewed_at = now(), response_due = $4, rejections = rejections + 1, updated_at = now() WHERE id = $1`,
        [id, body.note, scope.userId, due]);
      await auditOf(tx, scope, 'supplier_car', id, 'returned', { note: body.note, responseDue: due }, car.number);
      await this.notifyVendor(tx, workspaceId, car.vendorId, id, `${car.number}: response needs more work`, `${body.note} Please update it by ${due}.`);
      return { id, status: 'open', responseDue: due };
    });
  }

  async verify(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof carVerifyBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.UPDATE);
      const car = await this.lockCar(tx, workspaceId, id);
      if (car.status !== 'verifying') throw new ConflictError('CAR_STATE', `${car.number} is not waiting for verification`);
      if (body.effective) {
        await tx.query(
          `UPDATE scm_supplier_cars SET status = 'closed', effective = true, verification_note = $2, verified_by = $3, verified_at = now(), closed_at = now(), updated_at = now() WHERE id = $1`,
          [id, body.note, scope.userId]);
        await auditOf(tx, scope, 'supplier_car', id, 'closed', { note: body.note }, car.number);
        await this.notifyVendor(tx, workspaceId, car.vendorId, id, `${car.number} closed`, 'Your corrective action was verified as effective. Thank you.');
        return { id, status: 'closed' };
      }
      const due = addDaysIso(todayIso(), RESPONSE_DAYS[car.severity as (typeof SEVERITY)[number]] ?? 14);
      await tx.query(
        `UPDATE scm_supplier_cars SET status = 'open', effective = false, verification_note = $2, verified_by = $3, verified_at = now(),
                response_due = $4, rejections = rejections + 1, updated_at = now() WHERE id = $1`,
        [id, body.note, scope.userId, due]);
      await auditOf(tx, scope, 'supplier_car', id, 'not_effective', { note: body.note, responseDue: due }, car.number);
      await this.notifyVendor(tx, workspaceId, car.vendorId, id, `${car.number} reopened: the fix did not hold`, `${body.note} Please send a revised corrective action by ${due}.`);
      return { id, status: 'open', responseDue: due };
    });
  }

  async cancelCar(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, AccessLevel.UPDATE);
      const car = await this.lockCar(tx, workspaceId, id);
      if (['closed', 'cancelled'].includes(car.status)) throw new ConflictError('CAR_STATE', `${car.number} is already ${car.status}`);
      await tx.query(`UPDATE scm_supplier_cars SET status = 'cancelled', review_note = $2, closed_at = now(), updated_at = now() WHERE id = $1`, [id, reason]);
      await auditOf(tx, scope, 'supplier_car', id, 'cancelled', { reason }, car.number);
      await this.notifyVendor(tx, workspaceId, car.vendorId, id, `${car.number} withdrawn`, reason);
      return { id, status: 'cancelled' };
    });
  }

  /** Suppliers whose requests are past due, for a daily nudge to the buyers who own them. */
  async remindOverdue(tx: SqlExecutor, workspaceId: string) {
    const rows = await tx.query<{ id: string; number: string; organizationId: string; ownerUserId: string | null; vendorName: string }>(
      `SELECT c.id, c.number, c.organization_id AS "organizationId", c.owner_user_id AS "ownerUserId", v.name AS "vendorName"
         FROM scm_supplier_cars c JOIN scm_vendors v ON v.id = c.vendor_id
        WHERE c.workspace_id = $1 AND c.status = 'open' AND c.response_due < CURRENT_DATE`, [workspaceId]);
    if (!rows.length) return 0;
    const fallback = await holdersOf(tx, workspaceId, S.supplierQuality, AccessLevel.UPDATE);
    for (const r of rows) {
      await this.ctx.notifier.notifyMany(tx, r.ownerUserId ? [r.ownerUserId] : fallback, {
        workspaceId, kind: 'supply.car.overdue', title: `${r.number}: ${r.vendorName} has not responded`, body: 'The response date has passed.',
        actionUrl: pageLink(r.organizationId, workspaceId, `supplier-quality?open=${r.id}`), metadata: { carId: r.id },
      });
    }
    return rows.length;
  }

  // =============================== Supplier portal ===============================

  async portalCars(tx: SqlExecutor, workspaceId: string, vendorId: string) {
    return tx.query(
      `SELECT c.id, c.number, c.title, c.severity, c.status, c.response_due::text AS "responseDue", c.rejections, c.created_at AS "createdAt",
              c.responded_at AS "respondedAt", (c.status = 'open' AND c.response_due < CURRENT_DATE) AS overdue, n.number AS "ncrNumber"
         FROM scm_supplier_cars c LEFT JOIN mfg_ncrs n ON n.id = c.ncr_id
        WHERE c.workspace_id = $1 AND c.vendor_id = $2 AND c.status <> 'cancelled'
        ORDER BY CASE c.status WHEN 'open' THEN 0 WHEN 'responded' THEN 1 WHEN 'verifying' THEN 2 ELSE 3 END, c.response_due, c.created_at DESC LIMIT 200`,
      [workspaceId, vendorId],
    );
  }

  /** A supplier's own quality record: only its receipts, rejections and requests; no other supplier is visible. */
  async portalScorecard(tx: SqlExecutor, workspaceId: string, vendorId: string, days: number) {
    const since = addDaysIso(todayIso(), -days);
    const [quality] = await tx.query<{ lots: number; failedLots: number; inspectedQty: number; rejectedQty: number }>(
      `SELECT count(DISTINCT s.id)::int AS lots, count(DISTINCT s.id) FILTER (WHERE l.rejected_qty > 0)::int AS "failedLots",
              coalesce(sum(l.inspected_qty), 0)::float AS "inspectedQty", coalesce(sum(l.rejected_qty), 0)::float AS "rejectedQty"
         FROM scm_inspections s JOIN scm_goods_receipts g ON g.id = s.grn_id JOIN scm_inspection_lines l ON l.inspection_id = s.id
        WHERE s.workspace_id = $1 AND g.vendor_id = $2 AND s.status = 'completed' AND s.inspected_at >= $3::date`,
      [workspaceId, vendorId, since],
    );
    const trend = await tx.query<{ month: string; inspectedQty: number; rejectedQty: number }>(
      `SELECT to_char(date_trunc('month', s.inspected_at), 'YYYY-MM') AS month,
              coalesce(sum(l.inspected_qty), 0)::float AS "inspectedQty", coalesce(sum(l.rejected_qty), 0)::float AS "rejectedQty"
         FROM scm_inspections s JOIN scm_goods_receipts g ON g.id = s.grn_id JOIN scm_inspection_lines l ON l.inspection_id = s.id
        WHERE s.workspace_id = $1 AND g.vendor_id = $2 AND s.status = 'completed' AND s.inspected_at >= date_trunc('month', CURRENT_DATE) - interval '11 months'
        GROUP BY 1 ORDER BY 1`,
      [workspaceId, vendorId],
    );
    const [cars] = await tx.query<{ open: number; overdue: number; closed: number; responded: number; onTime: number; avgResponseDays: number | null }>(
      `SELECT count(*) FILTER (WHERE status IN ('open','responded','verifying'))::int AS open,
              count(*) FILTER (WHERE status = 'open' AND response_due < CURRENT_DATE)::int AS overdue,
              count(*) FILTER (WHERE status = 'closed' AND effective)::int AS closed,
              count(*) FILTER (WHERE responded_at IS NOT NULL)::int AS responded,
              count(*) FILTER (WHERE responded_at IS NOT NULL AND responded_at::date <= response_due)::int AS "onTime",
              avg(extract(epoch FROM responded_at - created_at) / 86400) FILTER (WHERE responded_at IS NOT NULL)::float AS "avgResponseDays"
         FROM scm_supplier_cars WHERE workspace_id = $1 AND vendor_id = $2 AND status <> 'cancelled'
          AND (created_at >= $3::date OR status IN ('open','responded','verifying'))`,
      [workspaceId, vendorId, since],
    );
    const rejections = await tx.query(
      `SELECT l.id, s.inspected_at AS "inspectedAt", g.number AS "grnNumber", g.delivery_note_no AS "deliveryNoteNo", po.number AS "poNumber",
              it.name AS "itemName", it.sku AS "itemSku", l.inspected_qty::float AS "inspectedQty", l.rejected_qty::float AS "rejectedQty", l.remarks,
              (SELECT n.number FROM mfg_ncrs n WHERE n.grn_line_id = gl.id AND n.status <> 'cancelled' LIMIT 1) AS "ncrNumber"
         FROM scm_inspection_lines l JOIN scm_inspections s ON s.id = l.inspection_id JOIN scm_grn_lines gl ON gl.id = l.grn_line_id
         JOIN scm_goods_receipts g ON g.id = s.grn_id JOIN scm_purchase_orders po ON po.id = g.po_id LEFT JOIN scm_items it ON it.id = gl.item_id
        WHERE s.workspace_id = $1 AND g.vendor_id = $2 AND s.status = 'completed' AND l.rejected_qty > 0 AND s.inspected_at >= $3::date
        ORDER BY s.inspected_at DESC LIMIT 25`,
      [workspaceId, vendorId, since],
    );
    const scores = await tx.query(
      `SELECT period_start::text AS "periodStart", period_end::text AS "periodEnd", orders, on_time_rate::float AS "onTimeRate",
              fulfillment_rate::float AS "fulfillmentRate", quality_rate::float AS "qualityRate", return_rate::float AS "returnRate", overall::float AS overall
         FROM scm_vendor_scores WHERE workspace_id = $1 AND vendor_id = $2 ORDER BY period_end DESC LIMIT 12`,
      [workspaceId, vendorId],
    );
    const ppm = (inspected: number, rejected: number) => (inspected > 0 ? Math.round((rejected / inspected) * 1e6) : null);
    const q = quality ?? { lots: 0, failedLots: 0, inspectedQty: 0, rejectedQty: 0 };
    return {
      days,
      since,
      quality: { ...q, ppm: ppm(q.inspectedQty, q.rejectedQty), acceptanceRate: q.inspectedQty > 0 ? Math.round((1 - q.rejectedQty / q.inspectedQty) * 1000) / 10 : null },
      trend: trend.map((t) => ({ ...t, ppm: ppm(t.inspectedQty, t.rejectedQty) })),
      correctiveActions: {
        open: cars?.open ?? 0, overdue: cars?.overdue ?? 0, closed: cars?.closed ?? 0,
        avgResponseDays: cars?.avgResponseDays === null || cars?.avgResponseDays === undefined ? null : Math.round(cars.avgResponseDays * 10) / 10,
        onTimeResponseRate: cars?.responded ? Math.round((cars.onTime / cars.responded) * 1000) / 10 : null,
      },
      rejections,
      score: scores[0] ?? null,
      scoreHistory: [...scores].reverse(),
    };
  }

  async portalCar(tx: SqlExecutor, workspaceId: string, vendorId: string, id: string) {
    const rows = await tx.query(
      `SELECT ${PORTAL_COLS} FROM scm_supplier_cars c
         LEFT JOIN mfg_ncrs n ON n.id = c.ncr_id LEFT JOIN scm_items i ON i.id = n.item_id
         LEFT JOIN scm_goods_receipts g ON g.id = n.grn_id LEFT JOIN scm_purchase_orders po ON po.id = n.po_id
        WHERE c.id = $1 AND c.workspace_id = $2 AND c.vendor_id = $3 AND c.status <> 'cancelled'`,
      [id, workspaceId, vendorId]);
    if (!rows[0]) throw new NotFoundError('Corrective action request', id);
    return rows[0];
  }

  async portalRespond(tx: SqlExecutor, v: { workspaceId: string; vendorId: string; vendorName: string; userId: string; audit: SupplyScope['auditActor'] },
    id: string, body: z.infer<typeof carResponseBody>) {
    const car = await this.lockCar(tx, v.workspaceId, id, v.vendorId);
    await this.saveResponse(tx, car, body, v.userId, 'portal');
    await auditOf(tx, { organizationId: car.organizationId, workspaceId: v.workspaceId, auditActor: v.audit } as SupplyScope, 'supplier_car', id, 'responded', { via: 'portal' }, car.number);
    const reviewers = [...new Set([...(car.ownerUserId ? [car.ownerUserId] : []), ...(await holdersOf(tx, v.workspaceId, S.supplierQuality, AccessLevel.UPDATE))])];
    await this.ctx.notifier.notifyMany(tx, reviewers, {
      workspaceId: v.workspaceId, kind: 'supply.car.responded', title: `${car.number}: ${v.vendorName} responded`, body: car.title,
      actionUrl: pageLink(car.organizationId, v.workspaceId, `supplier-quality?open=${id}`), metadata: { carId: id },
    });
    return { id, status: 'responded' };
  }

  private async notifyVendor(tx: SqlExecutor, workspaceId: string, vendorId: string, carId: string, title: string, body: string) {
    const users = await tx.query<{ userId: string }>(
      `SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active' AND user_id IS NOT NULL`, [vendorId]);
    if (!users.length) return;
    await this.ctx.notifier.notifyMany(tx, users.map((u) => u.userId), {
      workspaceId, kind: 'vendor.car.update', title, body, actionUrl: `/vendor/${vendorId}/quality?open=${carId}`, metadata: { carId },
    });
  }
}
