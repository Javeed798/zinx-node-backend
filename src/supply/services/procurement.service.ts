import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalOutcome, ApprovalRequestRow } from '../../approvals/engine.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { loadSettings, type SupplyScope } from '../access.js';
import type { BudgetLedger } from '../budget.js';
import { addDaysIso, APPROVAL_TYPES, audit, contains, json, money, nextNumber, num, paged, pageFrom, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { scopePostContext, type StockService, systemPostContext } from './stock.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export const REQUISITION_KINDS = ['goods', 'service', 'it_equipment', 'consumable', 'office_supplies', 'recurring', 'emergency', 'asset_replacement', 'accessory'] as const;

const requisitionLine = z.object({
  lineType: z.enum(['item', 'service']).default('item'),
  itemId: optUuid,
  categoryId: optUuid,
  description: z.string().trim().min(1).max(500).optional(),
  quantity: z.coerce.number().positive().max(1e9),
  uomId: optUuid,
  estimatedUnitPrice: z.coerce.number().min(0).max(1e12).optional(),
  preferredVendorId: optUuid,
  requiredBy: isoDate.nullable().optional(),
  specifications: z.record(z.string(), z.unknown()).default({}),
  notes: optText(1000),
});

export const requisitionBody = z.object({
  title: z.string().trim().min(3).max(200),
  kind: z.enum(REQUISITION_KINDS).default('goods'),
  departmentId: optUuid,
  costCenter: optText(80),
  workLocationId: optUuid,
  deliveryWarehouseId: optUuid,
  deliveryLocation: optText(300),
  requiredBy: isoDate.nullable().optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  justification: optText(5000),
  preferredVendorId: optUuid,
  budgetId: optUuid,
  projectRef: optText(120),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  fulfillment: z.enum(['auto', 'stock', 'procure']).default('auto'),
  isEmergency: z.boolean().default(false),
  recurrenceDays: z.number().int().min(1).max(366).nullable().optional(),
  onBehalfOfEmployeeId: optUuid,
  submit: z.boolean().default(false),
  lines: z.array(requisitionLine).min(1).max(200),
});
export const requisitionPatch = requisitionBody.partial();

export const requisitionListQuery = z.object({
  scope: z.enum(['mine', 'team', 'all']).default('all'),
  status: z.string().max(40).optional(),
  kind: z.string().max(40).optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

export const rfqBody = z.object({
  title: z.string().trim().min(3).max(200),
  description: optText(5000),
  requisitionId: optUuid,
  currency: z.string().trim().length(3).toUpperCase().optional(),
  deadlineAt: z.string().datetime(),
  deliveryTerms: optText(500),
  deliveryLocation: optText(300),
  deliveryRequiredBy: isoDate.nullable().optional(),
  paymentTerms: optText(300),
  criteria: z
    .object({ price: z.number().min(0).max(100), delivery: z.number().min(0).max(100), quality: z.number().min(0).max(100), warranty: z.number().min(0).max(100), terms: z.number().min(0).max(100) })
    .default({ price: 50, delivery: 20, quality: 15, warranty: 10, terms: 5 }),
  vendorIds: z.array(uuid).min(1).max(50),
  lines: z
    .array(z.object({ requisitionLineId: optUuid, itemId: optUuid, description: z.string().trim().min(1).max(500), quantity: z.coerce.number().positive(), uomId: optUuid, specifications: z.record(z.string(), z.unknown()).default({}) }))
    .max(200)
    .optional(),
  send: z.boolean().default(false),
});

export const quotationBody = z.object({
  vendorId: uuid,
  vendorRef: optText(120),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  shippingTotal: z.coerce.number().min(0).default(0),
  deliveryDays: z.number().int().min(0).max(3650).nullable().optional(),
  paymentTerms: optText(300),
  paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
  warrantyMonths: z.number().int().min(0).max(600).nullable().optional(),
  validUntil: isoDate.nullable().optional(),
  notes: optText(5000),
  lines: z
    .array(
      z.object({
        rfqLineId: uuid,
        quantity: z.coerce.number().positive(),
        unitPrice: z.coerce.number().min(0),
        discountPct: z.coerce.number().min(0).max(100).default(0),
        taxRate: z.coerce.number().min(0).max(100).default(0),
        deliveryDays: z.number().int().min(0).max(3650).nullable().optional(),
        brandModel: optText(200),
        compliance: optText(500),
        notes: optText(1000),
      }),
    )
    .min(1),
});

export const awardBody = z.object({ quotationId: uuid, recommendation: z.string().trim().min(3).max(5000), createPo: z.boolean().default(true) });

type ReqRow = {
  id: string; number: string; title: string; kind: string; status: string; requesterUserId: string; requesterEmployeeId: string | null;
  departmentId: string | null; workLocationId: string | null; deliveryWarehouseId: string | null; budgetId: string | null; currency: string | null;
  estimatedTotal: number; fulfillment: string; isEmergency: boolean; priority: string; organizationId: string; workspaceId: string;
  costCenter: string | null; recurrenceDays: number | null;
};

const REQ_ROW = `
  id, number, title, kind, status, requester_user_id AS "requesterUserId", requester_employee_id AS "requesterEmployeeId",
  department_id AS "departmentId", work_location_id AS "workLocationId", delivery_warehouse_id AS "deliveryWarehouseId",
  budget_id AS "budgetId", currency, estimated_total::float AS "estimatedTotal", fulfillment, is_emergency AS "isEmergency", priority,
  organization_id AS "organizationId", workspace_id AS "workspaceId", cost_center AS "costCenter", recurrence_days AS "recurrenceDays"`;

const DEFAULT_CRITERIA = { price: 50, delivery: 20, quality: 15, warranty: 10, terms: 5 } as const;

type RankableQuote = {
  id: string;
  vendorId: string;
  vendorName: string;
  status: string;
  total: number;
  deliveryDays: number | null;
  warrantyMonths: number | null;
  paymentTermsDays: number | null;
  lines: { rfqLineId: string; unitPrice: number }[];
};

export type RankedQuote = {
  quotationId: string;
  vendorId: string;
  vendorName: string;
  total: number;
  score: number;
  parts: Record<keyof typeof DEFAULT_CRITERIA, number>;
};

/**
 * Weighted multi-criteria ranking. Each criterion is normalised to 0–100 against the best quote
 * (lowest price, shortest lead time, longest warranty/terms) and combined by the RFQ's weights.
 * Line-level winners use a per-line running minimum, so the matrix is O(lines × quotes).
 */
export function rankQuotations(
  lines: readonly { id: string }[],
  quotes: readonly RankableQuote[],
  criteria: Record<string, number>,
  vendorQuality: ReadonlyMap<string, number>,
): { ranking: RankedQuote[]; cheapestByLine: Record<string, string> } {
  if (quotes.length === 0) return { ranking: [], cheapestByLine: {} };
  let minTotal = Infinity;
  let minDays = Infinity;
  let maxWarranty = 0;
  let maxTerms = 0;
  for (const q of quotes) {
    if (q.total > 0) minTotal = Math.min(minTotal, q.total);
    if (q.deliveryDays !== null) minDays = Math.min(minDays, Math.max(q.deliveryDays, 1));
    maxWarranty = Math.max(maxWarranty, q.warrantyMonths ?? 0);
    maxTerms = Math.max(maxTerms, q.paymentTermsDays ?? 0);
  }
  const weights = Object.keys(DEFAULT_CRITERIA).map((k) => [k, criteria[k] ?? 0] as const);
  const weightSum = weights.reduce((s, [, w]) => s + w, 0) || 1;

  const ranking = quotes
    .map((q): RankedQuote => {
      const parts = {
        price: q.total > 0 && Number.isFinite(minTotal) ? (minTotal / q.total) * 100 : 0,
        delivery: Number.isFinite(minDays) && q.deliveryDays !== null ? (minDays / Math.max(q.deliveryDays, 1)) * 100 : 50,
        quality: vendorQuality.get(q.vendorId) ?? 70,
        warranty: maxWarranty > 0 ? ((q.warrantyMonths ?? 0) / maxWarranty) * 100 : 100,
        terms: maxTerms > 0 ? ((q.paymentTermsDays ?? 0) / maxTerms) * 100 : 100,
      };
      const score = weights.reduce((s, [k, w]) => s + parts[k as keyof typeof parts] * w, 0) / weightSum;
      return { quotationId: q.id, vendorId: q.vendorId, vendorName: q.vendorName, total: q.total, score: Math.round(score * 10) / 10, parts };
    })
    .sort((a, b) => b.score - a.score || a.total - b.total);

  const best = new Map<string, { qid: string; price: number }>();
  for (const q of quotes) {
    for (const l of q.lines) {
      const cur = best.get(l.rfqLineId);
      if (!cur || l.unitPrice < cur.price) best.set(l.rfqLineId, { qid: q.id, price: l.unitPrice });
    }
  }
  const cheapestByLine: Record<string, string> = {};
  for (const line of lines) {
    const hit = best.get(line.id);
    if (hit) cheapestByLine[line.id] = hit.qid;
  }
  return { ranking, cheapestByLine };
}

export type PoFromQuotation = (tx: SqlExecutor, scope: SupplyScope, quotationId: string) => Promise<{ id: string; number: string }>;

export class ProcurementService {
  private poFromQuotation: PoFromQuotation | null = null;

  constructor(
    private readonly ctx: SupplyContext,
    private readonly budgets: BudgetLedger,
    private readonly stock: StockService,
  ) {}

  bindPurchaseOrders(fn: PoFromQuotation) {
    this.poFromQuotation = fn;
  }

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = S.requisitions) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  /** Requisitions can be raised from Supply (procurement) or from employee self-service. */
  private async requisitionScope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const scope = await this.scope(tx, actor, workspaceId);
    if (!this.ctx.access.can(scope, S.requisitions, AccessLevel.READ) && !this.ctx.access.can(scope, S.myResources, AccessLevel.READ)) {
      throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You cannot access requisitions');
    }
    return scope;
  }

  private canSeeAll(scope: SupplyScope) {
    return this.ctx.access.can(scope, S.requisitions, AccessLevel.UPDATE) || this.ctx.access.can(scope, S.purchaseOrders, AccessLevel.WRITE);
  }

  // --- Requisitions ----------------------------------------------------------------
  async listRequisitions(actor: Actor, workspaceId: string, query: z.infer<typeof requisitionListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['r.workspace_id = $1', 'r.deleted_at IS NULL'];
      const mode = query.scope === 'all' && !this.canSeeAll(scope) ? 'team' : query.scope;
      if (mode === 'mine') {
        const me = p.add(scope.userId);
        where.push(`(r.requester_user_id = ${me} OR r.created_by = ${me})`);
      }
      if (mode === 'team') {
        const me = p.add(scope.userId);
        const self = p.add(scope.selfEmployeeId);
        where.push(`(r.requester_user_id = ${me} OR r.created_by = ${me} OR (${self}::uuid IS NOT NULL AND r.requester_employee_id IN (
          WITH RECURSIVE reports AS (SELECT id FROM peo_employees WHERE manager_id = ${self} AND deleted_at IS NULL
            UNION ALL SELECT e.id FROM peo_employees e JOIN reports ON e.manager_id = reports.id WHERE e.deleted_at IS NULL)
          SELECT id FROM reports))
          OR EXISTS (SELECT 1 FROM core_approval_step_approvers a JOIN core_approval_requests q ON q.id = a.request_id
                      WHERE q.entity_type = '${APPROVAL_TYPES.requisition}' AND q.entity_id = r.id AND a.user_id = ${me}))`);
      }
      if (query.status) where.push(`r.status = ${p.add(query.status)}`);
      if (query.kind) where.push(`r.kind = ${p.add(query.kind)}`);
      if (query.q) where.push(`(r.number ILIKE ${p.add(contains(query.q))} OR r.title ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.title, r.kind, r.status, r.priority, r.is_emergency AS "isEmergency", r.required_by::text AS "requiredBy",
                r.estimated_total::float AS "estimatedTotal", r.currency, r.fulfillment, r.source, r.submitted_at AS "submittedAt",
                r.created_at AS "createdAt", r.department_id AS "departmentId", d.name AS "departmentName",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "requesterName", r.requester_user_id AS "requesterUserId",
                (SELECT count(*)::int FROM scm_requisition_lines l WHERE l.requisition_id = r.id) AS "lineCount",
                count(*) OVER()::int AS "totalCount"
           FROM scm_requisitions r JOIN core_users u ON u.id = r.requester_user_id LEFT JOIN cfg_options d ON d.id = r.department_id
          WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async getRequisition(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      const rows = await tx.query<Record<string, unknown> & { requesterUserId: string; requesterEmployeeId: string | null }>(
        `SELECT r.id, r.number, r.title, r.kind, r.status, r.priority, r.is_emergency AS "isEmergency", r.required_by::text AS "requiredBy",
                r.estimated_total::float AS "estimatedTotal", r.currency, r.fulfillment, r.source, r.justification, r.cost_center AS "costCenter",
                r.department_id AS "departmentId", d.name AS "departmentName", r.work_location_id AS "workLocationId",
                r.delivery_warehouse_id AS "deliveryWarehouseId", w.name AS "deliveryWarehouseName", r.delivery_location AS "deliveryLocation",
                r.preferred_vendor_id AS "preferredVendorId", v.name AS "preferredVendorName", r.budget_id AS "budgetId", b.code AS "budgetCode",
                r.project_ref AS "projectRef", r.recurrence_days AS "recurrenceDays", r.next_recurrence_on::text AS "nextRecurrenceOn",
                r.approval_request_id AS "approvalRequestId", r.submitted_at AS "submittedAt", r.approved_at AS "approvedAt",
                r.cancel_reason AS "cancelReason", r.created_at AS "createdAt", r.requester_user_id AS "requesterUserId",
                r.requester_employee_id AS "requesterEmployeeId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "requesterName"
           FROM scm_requisitions r JOIN core_users u ON u.id = r.requester_user_id
           LEFT JOIN cfg_options d ON d.id = r.department_id LEFT JOIN scm_warehouses w ON w.id = r.delivery_warehouse_id
           LEFT JOIN scm_vendors v ON v.id = r.preferred_vendor_id LEFT JOIN scm_budgets b ON b.id = r.budget_id
          WHERE r.id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL`,
        [id, workspaceId],
      );
      const req = rows[0];
      if (!req) throw new NotFoundError('Requisition', id);
      if (!this.canSeeAll(scope) && req.requesterUserId !== scope.userId && !(await this.isManagerOf(tx, scope, req.requesterEmployeeId)) && !(await this.isApprover(tx, scope.userId, id))) {
        throw new NotFoundError('Requisition', id);
      }
      const [lines, pos, issues, rfqs] = await Promise.all([
        tx.query(
          `SELECT l.id, l.line_no AS "lineNo", l.line_type AS "lineType", l.item_id AS "itemId", i.sku, i.name AS "itemName", l.category_id AS "categoryId",
                  l.description, l.quantity::float AS quantity, l.uom_id AS "uomId", u.code AS uom, l.estimated_unit_price::float AS "estimatedUnitPrice",
                  l.estimated_total::float AS "estimatedTotal", l.preferred_vendor_id AS "preferredVendorId", l.required_by::text AS "requiredBy",
                  l.reserved_qty::float AS "reservedQty", l.issued_qty::float AS "issuedQty", l.ordered_qty::float AS "orderedQty",
                  l.received_qty::float AS "receivedQty", l.status, l.specifications, l.notes
             FROM scm_requisition_lines l LEFT JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_uoms u ON u.id = l.uom_id
            WHERE l.requisition_id = $1 ORDER BY l.line_no`,
          [id],
        ),
        tx.query(`SELECT id, number, status, total::float AS total, currency FROM scm_purchase_orders WHERE requisition_id = $1 AND deleted_at IS NULL ORDER BY created_at`, [id]),
        tx.query(`SELECT id, number, status, issued_at AS "issuedAt" FROM scm_stock_issues WHERE source_type = 'requisition' AND source_id = $1 ORDER BY created_at`, [id]),
        tx.query(`SELECT id, number, status, deadline_at AS "deadlineAt" FROM scm_rfqs WHERE requisition_id = $1 ORDER BY created_at`, [id]),
      ]);
      return { ...req, lines, purchaseOrders: pos, issues, rfqs, canManage: this.canSeeAll(scope), isMine: req.requesterUserId === scope.userId };
    });
  }

  private async isManagerOf(tx: SqlExecutor, scope: SupplyScope, employeeId: string | null) {
    if (!employeeId || !scope.selfEmployeeId) return false;
    const rows = await tx.query(
      `WITH RECURSIVE up AS (SELECT id, manager_id FROM peo_employees WHERE id = $1
         UNION ALL SELECT e.id, e.manager_id FROM peo_employees e JOIN up ON e.id = up.manager_id)
       SELECT 1 AS x FROM up WHERE manager_id = $2 LIMIT 1`,
      [employeeId, scope.selfEmployeeId],
    );
    return rows.length > 0;
  }

  private async isApprover(tx: SqlExecutor, userId: string, requisitionId: string) {
    const rows = await tx.query(
      `SELECT 1 AS x FROM core_approval_step_approvers a JOIN core_approval_requests q ON q.id = a.request_id
        WHERE q.entity_type = $1 AND q.entity_id = $2 AND a.user_id = $3 LIMIT 1`,
      [APPROVAL_TYPES.requisition, requisitionId, userId],
    );
    return rows.length > 0;
  }

  async createRequisition(actor: Actor, workspaceId: string, input: z.infer<typeof requisitionBody>, source: 'portal' | 'procurement' = 'procurement') {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      if (!this.ctx.access.can(scope, S.requisitions, AccessLevel.WRITE) && !this.ctx.access.can(scope, S.myResources, AccessLevel.WRITE)) {
        throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You cannot raise requisitions');
      }
      const result = await this.insertRequisitionTx(tx, scope, input, source);
      if (input.submit) await this.submitTx(tx, scope, result.id);
      return result;
    });
  }

  async insertRequisitionTx(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof requisitionBody>, source: 'portal' | 'procurement' | 'reorder' | 'recurring' | 'incident') {
    let requesterEmployeeId = scope.selfEmployeeId;
    let requesterUserId = scope.userId;
    if (input.onBehalfOfEmployeeId && input.onBehalfOfEmployeeId !== scope.selfEmployeeId) {
      if (!this.canSeeAll(scope) && !(await this.isManagerOf(tx, scope, input.onBehalfOfEmployeeId))) {
        throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You can only raise requests for yourself or your team');
      }
      const emp = await tx.query<{ userId: string | null }>(`SELECT user_id AS "userId" FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.onBehalfOfEmployeeId, scope.workspaceId]);
      if (!emp[0]) throw new ValidationError({ onBehalfOfEmployeeId: 'Unknown employee' });
      requesterEmployeeId = input.onBehalfOfEmployeeId;
      requesterUserId = emp[0].userId ?? scope.userId;
    }
    let departmentId = input.departmentId ?? null;
    if (!departmentId && requesterEmployeeId) {
      const emp = await tx.query<{ departmentId: string | null }>(`SELECT department_id AS "departmentId" FROM peo_employees WHERE id = $1`, [requesterEmployeeId]);
      departmentId = emp[0]?.departmentId ?? null;
    }
    const lines = await this.normaliseLines(tx, scope.workspaceId, input.lines);
    const total = money(lines.reduce((s, l) => s + l.estimatedTotal, 0));
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'requisition', scope.settings.prefixes);
    const kind = input.isEmergency ? 'emergency' : input.recurrenceDays ? (input.kind === 'goods' ? 'recurring' : input.kind) : input.kind;
    await tx.query(
      `INSERT INTO scm_requisitions (id, organization_id, workspace_id, number, title, kind, requester_user_id, requester_employee_id, department_id,
                                     cost_center, work_location_id, delivery_warehouse_id, delivery_location, required_by, priority, justification,
                                     preferred_vendor_id, budget_id, project_ref, currency, estimated_total, fulfillment, status, is_emergency,
                                     recurrence_days, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'draft',$23,$24,$25,$26)`,
      [
        id, scope.organizationId, scope.workspaceId, number, input.title, kind, requesterUserId, requesterEmployeeId, departmentId,
        input.costCenter ?? null, input.workLocationId ?? null, input.deliveryWarehouseId ?? null, input.deliveryLocation ?? null,
        input.requiredBy ?? null, input.isEmergency ? 'urgent' : input.priority, input.justification ?? null, input.preferredVendorId ?? null,
        input.budgetId ?? null, input.projectRef ?? null, input.currency ?? scope.settings.baseCurrency, total, input.fulfillment,
        input.isEmergency, input.recurrenceDays ?? null, source, scope.userId,
      ],
    );
    await this.insertLines(tx, scope.workspaceId, id, lines);
    await auditOf(tx, scope, 'requisition', id, 'created', { title: input.title, lines: lines.length, total }, number);
    return { id, number };
  }

  private async normaliseLines(tx: SqlExecutor, workspaceId: string, lines: z.infer<typeof requisitionLine>[]) {
    const out = [];
    for (const [index, line] of lines.entries()) {
      let description = line.description ?? '';
      let price = line.estimatedUnitPrice;
      let uomId = line.uomId ?? null;
      let categoryId = line.categoryId ?? null;
      if (line.itemId) {
        const found = await tx.query<{ name: string; sku: string; price: number; uomId: string; purchaseUomId: string | null; categoryId: string | null; isActive: boolean; itemType: string }>(
          `SELECT name, sku, coalesce(nullif(last_purchase_price, 0), nullif(average_cost, 0), standard_cost)::float AS price,
                  stock_uom_id AS "uomId", purchase_uom_id AS "purchaseUomId", category_id AS "categoryId", is_active AS "isActive", item_type AS "itemType"
             FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [line.itemId, workspaceId],
        );
        const item = item_or(found[0], index);
        if (!item.isActive) throw new ValidationError({ [`lines.${index}.itemId`]: `${item.sku} is inactive` });
        description ||= `${item.sku} · ${item.name}`;
        price ??= item.price;
        uomId ??= item.uomId;
        categoryId ??= item.categoryId;
      } else if (!description) {
        throw new ValidationError({ [`lines.${index}.description`]: 'Describe what you need or pick a catalog item' });
      }
      const unit = num(price);
      out.push({ ...line, description, uomId, categoryId, estimatedUnitPrice: unit, estimatedTotal: money(unit * line.quantity), lineType: line.itemId ? line.lineType : line.lineType });
    }
    return out;
  }

  private async insertLines(tx: SqlExecutor, workspaceId: string, requisitionId: string, lines: Awaited<ReturnType<ProcurementService['normaliseLines']>>) {
    await bulkInsert(
      tx,
      'scm_requisition_lines',
      ['id', 'requisition_id', 'workspace_id', 'line_no', 'line_type', 'item_id', 'category_id', 'description', 'quantity', 'uom_id',
        'estimated_unit_price', 'estimated_total', 'preferred_vendor_id', 'required_by', 'specifications', 'notes'],
      lines.map((l, index) => [randomUUID(), requisitionId, workspaceId, index + 1, l.lineType, l.itemId ?? null, l.categoryId, l.description, l.quantity, l.uomId,
        l.estimatedUnitPrice, l.estimatedTotal, l.preferredVendorId ?? null, l.requiredBy ?? null, json(l.specifications), l.notes ?? null]),
    );
  }

  async updateRequisition(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof requisitionPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      const req = await this.lockRequisition(tx, workspaceId, id);
      if (!['draft', 'returned'].includes(req.status)) throw new ConflictError('REQUISITION_STATE', 'Only draft or returned requisitions can be edited');
      if (req.requesterUserId !== scope.userId && !this.canSeeAll(scope)) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Only the requester can edit this request');
      const map: Record<string, string> = {
        title: 'title', kind: 'kind', departmentId: 'department_id', costCenter: 'cost_center', workLocationId: 'work_location_id',
        deliveryWarehouseId: 'delivery_warehouse_id', deliveryLocation: 'delivery_location', requiredBy: 'required_by', priority: 'priority',
        justification: 'justification', preferredVendorId: 'preferred_vendor_id', budgetId: 'budget_id', projectRef: 'project_ref',
        currency: 'currency', fulfillment: 'fulfillment', isEmergency: 'is_emergency', recurrenceDays: 'recurrence_days',
      };
      const sets: string[] = [];
      const p = new Params([id]);
      for (const [k, col] of Object.entries(map)) {
        const v = (input as Record<string, unknown>)[k];
        if (v !== undefined) sets.push(`${col} = ${p.add(v)}`);
      }
      if (input.lines) {
        const lines = await this.normaliseLines(tx, workspaceId, input.lines);
        await tx.query(`DELETE FROM scm_requisition_lines WHERE requisition_id = $1`, [id]);
        await this.insertLines(tx, workspaceId, id, lines);
        sets.push(`estimated_total = ${p.add(money(lines.reduce((s, l) => s + l.estimatedTotal, 0)))}`);
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_requisitions SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await auditOf(tx, scope, 'requisition', id, 'updated', { fields: Object.keys(input) }, req.number);
      if (input.submit) await this.submitTx(tx, scope, id);
      return { id };
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      return this.submitTx(tx, scope, id);
    });
  }

  private async lockRequisition(tx: SqlExecutor, workspaceId: string, id: string): Promise<ReqRow> {
    const rows = await tx.query<ReqRow>(`SELECT ${REQ_ROW} FROM scm_requisitions WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, workspaceId]);
    const row = rows[0];
    if (!row) throw new NotFoundError('Requisition', id);
    return row;
  }

  async submitTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const req = await this.lockRequisition(tx, scope.workspaceId, id);
    if (!['draft', 'returned'].includes(req.status)) throw new ConflictError('REQUISITION_STATE', `This requisition is ${req.status.replace(/_/g, ' ')}`);
    if (req.requesterUserId !== scope.userId && req.status !== 'draft' && !this.canSeeAll(scope)) {
      throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Only the requester can resubmit');
    }
    const lineCount = await tx.query<{ n: number; categories: string[] }>(
      `SELECT count(*)::int AS n, array_remove(array_agg(DISTINCT category_id::text), NULL) AS categories FROM scm_requisition_lines WHERE requisition_id = $1`,
      [id],
    );
    if ((lineCount[0]?.n ?? 0) === 0) throw new ValidationError({ lines: 'Add at least one line' });

    let budgetId = req.budgetId;
    if (!budgetId) {
      budgetId = await this.budgets.resolve(tx, scope.workspaceId, {
        departmentId: req.departmentId, workLocationId: req.workLocationId, costCenter: req.costCenter, date: todayIso(),
        categoryId: lineCount[0]?.categories?.length === 1 ? lineCount[0].categories[0]! : null,
      });
      if (budgetId) await tx.query(`UPDATE scm_requisitions SET budget_id = $2 WHERE id = $1`, [id, budgetId]);
    }
    let overBudget = false;
    let budgetAvailable: number | null = null;
    if (budgetId && req.estimatedTotal > 0) {
      const check = await this.budgets.check(tx, scope.workspaceId, budgetId, req.estimatedTotal, scope.settings.budgetControl);
      overBudget = check.overBudget;
      budgetAvailable = check.available;
      await this.budgets.move(tx, {
        workspaceId: scope.workspaceId, budgetId, bucket: 'reserved', amount: req.estimatedTotal, kind: 'reserve', sourceType: 'requisition',
        sourceId: id, sourceRef: req.number, actorId: scope.userId,
      });
    }
    await tx.query(`UPDATE scm_requisitions SET status = 'pending_approval', submitted_at = now(), updated_at = now() WHERE id = $1`, [id]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.requisition, entityId: id,
      entityRef: req.number, title: `${req.number}: ${req.title}`, amount: req.estimatedTotal, currency: req.currency,
      context: { kind: req.kind, isEmergency: req.isEmergency, priority: req.priority, departmentId: req.departmentId, overBudget, budgetAvailable, hasBudget: Boolean(budgetId) },
      requestedBy: req.requesterUserId, requesterEmployeeId: req.requesterEmployeeId,
      actionUrl: pageLink(scope.organizationId, scope.workspaceId, `requisitions/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_requisitions SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await auditOf(tx, scope, 'requisition', id, 'submitted', { overBudget, approval: result.status }, req.number);
    this.ctx.emit(scope.workspaceId, 'scm.requisition.submitted', { requisitionId: id, number: req.number, amount: req.estimatedTotal, overBudget });
    return { id, status: result.status === 'approved' ? 'approved' : 'pending_approval', overBudget };
  }

  readonly onDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const req = await this.lockRequisition(tx, request.workspaceId, request.entityId);
    const actor = { type: actorId ? ('user' as const) : ('system' as const), id: actorId };
    if (outcome !== 'approved') {
      const status = outcome === 'returned' ? 'returned' : outcome === 'cancelled' ? 'cancelled' : 'rejected';
      await tx.query(`UPDATE scm_requisitions SET status = $2, approval_request_id = $3, cancel_reason = CASE WHEN $2 = 'rejected' THEN $4 ELSE cancel_reason END, updated_at = now() WHERE id = $1`, [req.id, status, request.id, comment]);
      if (req.budgetId) await this.budgets.releaseAll(tx, req.workspaceId, req.budgetId, 'reserved', 'requisition', req.id, req.number, actorId, 'release');
      await audit(tx, { organizationId: req.organizationId, workspaceId: req.workspaceId, actor, entity: 'requisition', entityId: req.id, entityRef: req.number, action: status, data: { comment } });
      if (outcome === 'rejected') this.ctx.emit(req.workspaceId, 'scm.requisition.rejected', { requisitionId: req.id, number: req.number, reason: comment });
      return;
    }
    await tx.query(
      `UPDATE scm_requisitions SET status = 'approved', approved_at = now(), approval_request_id = $2,
              next_recurrence_on = CASE WHEN recurrence_days IS NOT NULL THEN CURRENT_DATE + recurrence_days ELSE NULL END, updated_at = now()
        WHERE id = $1`,
      [req.id, request.id],
    );
    await audit(tx, { organizationId: req.organizationId, workspaceId: req.workspaceId, actor, entity: 'requisition', entityId: req.id, entityRef: req.number, action: 'approved', data: { comment } });
    await this.fulfil(tx, req, actorId ?? req.requesterUserId);
    this.ctx.emit(req.workspaceId, 'scm.requisition.approved', { requisitionId: req.id, number: req.number, amount: req.estimatedTotal });
  };

  /**
   * Approved requisitions are fulfilled from stock first (reserving + preparing a pick list),
   * and whatever stock cannot cover is handed to procurement for sourcing.
   */
  private async fulfil(tx: SqlExecutor, req: ReqRow, actorId: string) {
    const lines = await tx.query<{ id: string; itemId: string | null; quantity: number; lineType: string; itemType: string | null }>(
      `SELECT l.id, l.item_id AS "itemId", l.quantity::float AS quantity, l.line_type AS "lineType", i.item_type AS "itemType"
         FROM scm_requisition_lines l LEFT JOIN scm_items i ON i.id = l.item_id WHERE l.requisition_id = $1 ORDER BY l.line_no`,
      [req.id],
    );
    const ctx = await systemPostContext(tx, req.workspaceId, { type: 'user', id: actorId });
    let warehouseId = req.deliveryWarehouseId;
    if (!warehouseId) {
      const wh = await tx.query<{ id: string }>(`SELECT id FROM scm_warehouses WHERE workspace_id = $1 AND is_default AND deleted_at IS NULL LIMIT 1`, [req.workspaceId]);
      warehouseId = wh[0]?.id ?? null;
    }
    const issueLines: { itemId: string; requestedQty: number; locationId: string | null; batchId: string | null; reservationId: string }[] = [];
    const issueSourceLines: string[] = [];
    let needsSourcing = false;
    for (const line of lines) {
      const stockable = line.itemId && line.itemType && ['stock', 'consumable'].includes(line.itemType);
      if (req.fulfillment !== 'procure' && stockable && warehouseId) {
        const result = await this.stock.allocate(tx, ctx, {
          itemId: line.itemId!, warehouseId, quantity: line.quantity, sourceType: 'requisition', sourceId: req.id, sourceRef: req.number,
          departmentId: req.departmentId, employeeId: req.requesterEmployeeId, createdBy: actorId, partial: true,
        });
        if (result.reserved > 0) {
          await tx.query(`UPDATE scm_requisition_lines SET reserved_qty = $2, status = 'reserved' WHERE id = $1`, [line.id, result.reserved]);
          for (const r of result.reservations) {
            issueLines.push({ itemId: line.itemId!, requestedQty: r.quantity, locationId: r.locationId, batchId: r.batchId, reservationId: r.id });
            issueSourceLines.push(line.id);
          }
        }
        if (result.reserved < line.quantity) {
          needsSourcing = true;
          if (result.reserved === 0) await tx.query(`UPDATE scm_requisition_lines SET status = 'sourcing' WHERE id = $1`, [line.id]);
        }
      } else if (req.fulfillment === 'stock' && stockable && !warehouseId) {
        needsSourcing = true;
      } else {
        needsSourcing = true;
        await tx.query(`UPDATE scm_requisition_lines SET status = 'sourcing' WHERE id = $1`, [line.id]);
      }
    }
    const settings = await loadSettings(tx, req.workspaceId);
    if (issueLines.length > 0 && warehouseId) {
      const issue = await this.stock.createIssueTx(
        tx,
        { organizationId: req.organizationId, workspaceId: req.workspaceId, userId: actorId, prefixes: settings.prefixes },
        { warehouseId, issueType: 'requisition', sourceType: 'requisition', sourceId: req.id, sourceRef: req.number, recipientEmployeeId: req.requesterEmployeeId,
          departmentId: req.departmentId, notes: req.title, lines: issueLines },
        issueSourceLines,
      );
      const pickers = await holdersOf(tx, req.workspaceId, S.fulfillment, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, pickers, {
        workspaceId: req.workspaceId, kind: 'supply.issue.ready', title: `Pick list ${issue.number} for ${req.number}`, body: req.title,
        actionUrl: pageLink(req.organizationId, req.workspaceId, `fulfillment/${issue.id}`), metadata: { issueId: issue.id },
      });
    }
    if (needsSourcing) {
      await tx.query(`UPDATE scm_requisitions SET status = 'sourcing', updated_at = now() WHERE id = $1`, [req.id]);
      const buyers = await holdersOf(tx, req.workspaceId, S.purchaseOrders, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, buyers, {
        workspaceId: req.workspaceId, kind: 'supply.requisition.sourcing', title: `${req.number} needs sourcing`,
        body: `${req.title}${req.isEmergency ? ' · EMERGENCY' : ''}`, actionUrl: pageLink(req.organizationId, req.workspaceId, `requisitions/${req.id}`),
        metadata: { requisitionId: req.id },
      });
    }
  }

  async cancel(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      const req = await this.lockRequisition(tx, workspaceId, id);
      if (req.requesterUserId !== scope.userId && !this.ctx.access.can(scope, S.requisitions, AccessLevel.UPDATE)) {
        throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Only the requester or procurement can cancel this request');
      }
      if (['cancelled', 'closed', 'fulfilled', 'rejected'].includes(req.status)) throw new ConflictError('REQUISITION_STATE', `This requisition is already ${req.status}`);
      const openPo = await tx.query(`SELECT number FROM scm_purchase_orders WHERE requisition_id = $1 AND status NOT IN ('draft','cancelled','rejected','closed') LIMIT 1`, [id]);
      if (openPo.length > 0) throw new ConflictError('REQUISITION_HAS_PO', 'Cancel the purchase order raised from this requisition first');
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.requisition, id, actor.userId, reason);
      const ctx = scopePostContext(scope);
      const reservations = await tx.query<{ id: string }>(`SELECT id FROM scm_reservations WHERE source_type = 'requisition' AND source_id = $1 AND status IN ('active','partially_fulfilled')`, [id]);
      await this.stock.releaseReservationsTx(tx, ctx, reservations.map((r) => r.id), 'cancelled', `Requisition ${req.number} cancelled`);
      await tx.query(`UPDATE scm_stock_issues SET status = 'cancelled', updated_at = now() WHERE source_type = 'requisition' AND source_id = $1 AND status IN ('draft','picking','packed')`, [id]);
      if (req.budgetId) await this.budgets.releaseAll(tx, workspaceId, req.budgetId, 'reserved', 'requisition', id, req.number, actor.userId, 'release');
      await tx.query(`UPDATE scm_requisitions SET status = 'cancelled', cancel_reason = $2, closed_at = now(), recurrence_days = NULL, next_recurrence_on = NULL, updated_at = now() WHERE id = $1`, [id, reason]);
      await tx.query(`UPDATE scm_requisition_lines SET status = 'cancelled' WHERE requisition_id = $1 AND status <> 'fulfilled'`, [id]);
      await auditOf(tx, scope, 'requisition', id, 'cancelled', { reason }, req.number);
    });
  }

  async close(actor: Actor, workspaceId: string, id: string, reason: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.requisitionScope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.requisitions, AccessLevel.UPDATE);
      const req = await this.lockRequisition(tx, workspaceId, id);
      if (!['approved', 'sourcing', 'partially_ordered', 'ordered', 'partially_fulfilled', 'fulfilled'].includes(req.status)) {
        throw new ConflictError('REQUISITION_STATE', `A ${req.status} requisition cannot be closed`);
      }
      if (req.budgetId) await this.budgets.releaseAll(tx, workspaceId, req.budgetId, 'reserved', 'requisition', id, req.number, actor.userId, 'release');
      await tx.query(`UPDATE scm_requisitions SET status = 'closed', closed_at = now(), recurrence_days = NULL, next_recurrence_on = NULL, updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'requisition', id, 'closed', { reason }, req.number);
    });
  }

  /** Converts open reorder suggestions into one procurement requisition. */
  async fromReorder(actor: Actor, workspaceId: string, suggestionIds: string[]) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.requisitions, AccessLevel.WRITE);
      const rows = await tx.query<{ id: string; itemId: string; suggestedQty: number; warehouseId: string | null; preferredVendorId: string | null }>(
        `SELECT s.id, s.item_id AS "itemId", s.suggested_qty::float AS "suggestedQty", s.warehouse_id AS "warehouseId", i.preferred_vendor_id AS "preferredVendorId"
           FROM scm_reorder_suggestions s JOIN scm_items i ON i.id = s.item_id
          WHERE s.workspace_id = $1 AND s.status = 'open' AND s.id = ANY($2::uuid[]) FOR UPDATE OF s`,
        [workspaceId, suggestionIds],
      );
      if (rows.length === 0) throw new ValidationError({ suggestionIds: 'No open suggestions selected' });
      const result = await this.insertRequisitionTx(tx, scope, {
        title: `Replenishment for ${rows.length} item(s)`, kind: 'goods', fulfillment: 'procure', priority: 'normal', isEmergency: false, submit: false,
        deliveryWarehouseId: rows[0]!.warehouseId, justification: 'Raised from reorder suggestions (stock at or below reorder level).',
        lines: rows.map((r) => ({ lineType: 'item' as const, itemId: r.itemId, quantity: r.suggestedQty, preferredVendorId: r.preferredVendorId, specifications: {} })),
      }, 'reorder');
      await tx.query(
        `UPDATE scm_reorder_suggestions SET status = 'converted', requisition_id = $2, resolved_by = $3, resolved_at = now() WHERE id = ANY($1::uuid[])`,
        [rows.map((r) => r.id), result.id, actor.userId],
      );
      return result;
    });
  }

  /** Raises the next occurrence of recurring requisitions and submits it for approval. */
  /** Raises the next occurrence of due recurring requisitions, limited to one workspace when given. */
  async recurringTick(workspaceId: string | null = null): Promise<number> {
    const dueWhere = `recurrence_days IS NOT NULL AND next_recurrence_on IS NOT NULL AND next_recurrence_on <= CURRENT_DATE
            AND status NOT IN ('draft','pending_approval','rejected','returned','cancelled','closed') AND deleted_at IS NULL`;
    const due = await this.ctx.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string }>(
        `SELECT id, workspace_id AS "workspaceId" FROM scm_requisitions
          WHERE ${dueWhere} AND ($1::uuid IS NULL OR workspace_id = $1)
          ORDER BY next_recurrence_on, id LIMIT 50`,
        [workspaceId],
      ),
    );
    let created = 0;
    for (const row of due) {
      try {
        const raised = await this.ctx.sql.run(async (tx) => {
          // Another scheduler instance may hold or have already rolled this one forward.
          const claimed = await tx.query(`SELECT 1 AS x FROM scm_requisitions WHERE id = $1 AND ${dueWhere} FOR UPDATE SKIP LOCKED`, [row.id]);
          if (claimed.length === 0) return false;
          const src = await this.lockRequisition(tx, row.workspaceId, row.id);
          const settings = await loadSettings(tx, row.workspaceId);
          const lines = await tx.query<z.infer<typeof requisitionLine> & Record<string, unknown>>(
            `SELECT line_type AS "lineType", item_id AS "itemId", category_id AS "categoryId", description, quantity::float AS quantity, uom_id AS "uomId",
                    estimated_unit_price::float AS "estimatedUnitPrice", preferred_vendor_id AS "preferredVendorId", specifications, notes
               FROM scm_requisition_lines WHERE requisition_id = $1 ORDER BY line_no`,
            [src.id],
          );
          const fake: SupplyScope = {
            userId: src.requesterUserId, organizationId: src.organizationId, workspaceId: src.workspaceId, privileged: true, level: 1000, isHr: true,
            selfEmployeeId: src.requesterEmployeeId, actor: { userId: src.requesterUserId, organizationId: src.organizationId, workspaceId: src.workspaceId, roleIds: [], isSuper: false, isOrgAdmin: false, canInvite: false, sessionId: 'system' },
            levels: {}, settings, auditActor: { type: 'system', id: null },
          };
          const next = await this.insertRequisitionTx(tx, fake, {
            title: src.title, kind: src.kind as (typeof REQUISITION_KINDS)[number], departmentId: src.departmentId, workLocationId: src.workLocationId,
            deliveryWarehouseId: src.deliveryWarehouseId, budgetId: null, currency: src.currency ?? undefined, fulfillment: src.fulfillment as 'auto',
            priority: src.priority as 'normal', isEmergency: false, recurrenceDays: src.recurrenceDays, submit: false,
            justification: `Recurring request (repeats every ${src.recurrenceDays} days) from ${src.number}`,
            lines: lines.map((l) => ({ ...l, specifications: (l.specifications as Record<string, unknown>) ?? {} })),
          }, 'recurring');
          await tx.query(`UPDATE scm_requisitions SET parent_requisition_id = $2 WHERE id = $1`, [next.id, src.id]);
          await tx.query(`UPDATE scm_requisitions SET recurrence_days = NULL, next_recurrence_on = NULL WHERE id = $1`, [src.id]);
          await this.submitTx(tx, fake, next.id);
          return true;
        });
        if (raised) created++;
      } catch (error) {
        this.ctx.logger.warn({ err: error, requisitionId: row.id }, 'recurring requisition failed');
      }
    }
    return created;
  }

  // --- RFQs & quotations ---------------------------------------------------------------
  async listRfqs(actor: Actor, workspaceId: string, query: { status?: string; statuses?: string; q?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.requireAny(scope, [S.rfqs]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['r.workspace_id = $1'];
      const statuses = (query.statuses ?? query.status ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length === 1) where.push(`r.status = ${p.add(statuses[0])}`);
      else if (statuses.length > 1) where.push(`r.status = ANY(${p.add(statuses)}::text[])`);
      if (query.q) where.push(`(r.number ILIKE ${p.add(contains(query.q))} OR r.title ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.title, r.status, r.deadline_at AS "deadlineAt", r.issued_at AS "issuedAt", r.requisition_id AS "requisitionId",
                q.number AS "requisitionNumber", r.awarded_vendor_id AS "awardedVendorId", av.name AS "awardedVendorName", r.created_at AS "createdAt",
                (SELECT count(*)::int FROM scm_rfq_vendors x WHERE x.rfq_id = r.id) AS "invited",
                (SELECT count(*)::int FROM scm_quotations x WHERE x.rfq_id = r.id AND x.status <> 'withdrawn') AS "quotes",
                count(*) OVER()::int AS "totalCount"
           FROM scm_rfqs r LEFT JOIN scm_requisitions q ON q.id = r.requisition_id LEFT JOIN scm_vendors av ON av.id = r.awarded_vendor_id
          WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<{ waiting: number; invited: number; quotes: number; ready: number; awarded: number; open: number; cancelled: number }>(
        `SELECT count(*) FILTER (WHERE r.status = 'sent')::int AS waiting,
                coalesce(sum((SELECT count(*) FROM scm_rfq_vendors x WHERE x.rfq_id = r.id)) FILTER (WHERE r.status = 'sent'), 0)::int AS invited,
                coalesce(sum((SELECT count(*) FROM scm_quotations x WHERE x.rfq_id = r.id AND x.status <> 'withdrawn')) FILTER (WHERE r.status = 'sent'), 0)::int AS quotes,
                count(*) FILTER (WHERE r.status IN ('sent','closed','evaluated') AND (SELECT count(*) FROM scm_quotations x WHERE x.rfq_id = r.id AND x.status <> 'withdrawn') > 0)::int AS ready,
                count(*) FILTER (WHERE r.status = 'awarded')::int AS awarded,
                count(*) FILTER (WHERE r.status IN ('draft','sent','closed','evaluated'))::int AS open,
                count(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled
           FROM scm_rfqs r WHERE r.workspace_id = $1`,
        [workspaceId],
      );
      return { ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page), summary: summary ?? { waiting: 0, invited: 0, quotes: 0, ready: 0, awarded: 0, open: 0, cancelled: 0 } };
    });
  }

  async createRfq(actor: Actor, workspaceId: string, input: z.infer<typeof rfqBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.WRITE);
      if (new Date(input.deadlineAt).getTime() <= Date.now()) throw new ValidationError({ deadlineAt: 'The deadline must be in the future' });
      let lines = input.lines ?? [];
      if (input.requisitionId) {
        const req = await this.lockRequisition(tx, workspaceId, input.requisitionId);
        if (!['approved', 'sourcing', 'partially_ordered', 'partially_fulfilled'].includes(req.status)) {
          throw new ConflictError('REQUISITION_STATE', 'Only approved requisitions can be sourced');
        }
        if (lines.length === 0) {
          lines = await tx.query<{ requisitionLineId: string; itemId: string | null; description: string; quantity: number; uomId: string | null; specifications: Record<string, unknown> }>(
            `SELECT id AS "requisitionLineId", item_id AS "itemId", description, (quantity - reserved_qty - issued_qty - ordered_qty)::float AS quantity,
                    uom_id AS "uomId", specifications
               FROM scm_requisition_lines WHERE requisition_id = $1 AND status NOT IN ('cancelled','fulfilled')
                AND quantity - reserved_qty - issued_qty - ordered_qty > 0 ORDER BY line_no`,
            [req.id],
          );
        }
      }
      if (lines.length === 0) throw new ValidationError({ lines: 'Add at least one line to quote' });
      const vendors = await tx.query<{ id: string; status: string; name: string }>(
        `SELECT id, status, name FROM scm_vendors WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, input.vendorIds],
      );
      if (vendors.length !== new Set(input.vendorIds).size) throw new ValidationError({ vendorIds: 'Unknown vendor' });
      const blocked = vendors.find((v) => !['active'].includes(v.status));
      if (blocked) throw new ConflictError('VENDOR_NOT_ACTIVE', `${blocked.name} is ${blocked.status.replace(/_/g, ' ')} and cannot be invited`);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'rfq', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_rfqs (id, organization_id, workspace_id, number, title, description, requisition_id, status, currency, deadline_at,
                               delivery_terms, delivery_location, delivery_required_by, payment_terms, criteria, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, scope.organizationId, workspaceId, number, input.title, input.description ?? null, input.requisitionId ?? null,
          input.currency ?? scope.settings.baseCurrency, input.deadlineAt, input.deliveryTerms ?? null, input.deliveryLocation ?? null,
          input.deliveryRequiredBy ?? null, input.paymentTerms ?? null, json(input.criteria), actor.userId],
      );
      await bulkInsert(
        tx,
        'scm_rfq_lines',
        ['id', 'rfq_id', 'line_no', 'requisition_line_id', 'item_id', 'description', 'quantity', 'uom_id', 'specifications'],
        lines.map((l, index) => [randomUUID(), id, index + 1, l.requisitionLineId ?? null, l.itemId ?? null, l.description, l.quantity, l.uomId ?? null, json(l.specifications ?? {})]),
      );
      await bulkInsert(tx, 'scm_rfq_vendors', ['id', 'rfq_id', 'vendor_id'], [...new Set(input.vendorIds)].map((vendorId) => [randomUUID(), id, vendorId]));
      await auditOf(tx, scope, 'rfq', id, 'created', { vendors: input.vendorIds.length, lines: lines.length }, number);
      if (input.send) await this.sendRfqTx(tx, scope, id);
      return { id, number };
    });
  }

  async sendRfq(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.WRITE);
      return this.sendRfqTx(tx, scope, id);
    });
  }

  private async sendRfqTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<{ number: string; title: string; status: string; deadlineAt: Date }>(
      `SELECT number, title, status, deadline_at AS "deadlineAt" FROM scm_rfqs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const rfq = rows[0];
    if (!rfq) throw new NotFoundError('RFQ', id);
    if (rfq.status !== 'draft') throw new ConflictError('RFQ_STATE', `This RFQ is ${rfq.status}`);
    await tx.query(`UPDATE scm_rfqs SET status = 'sent', issued_at = now(), updated_at = now() WHERE id = $1`, [id]);
    await tx.query(`UPDATE scm_rfq_vendors SET invited_at = now() WHERE rfq_id = $1`, [id]);
    const users = await tx.query<{ userId: string }>(
      `SELECT u.user_id AS "userId" FROM scm_rfq_vendors x JOIN scm_vendor_users u ON u.vendor_id = x.vendor_id AND u.status = 'active' AND u.user_id IS NOT NULL
        WHERE x.rfq_id = $1`,
      [id],
    );
    await this.ctx.notifier.notifyMany(tx, users.map((u) => u.userId), {
      workspaceId: scope.workspaceId, kind: 'vendor.rfq.invited', title: `Request for quotation ${rfq.number}`,
      body: `${rfq.title} — respond by ${new Date(rfq.deadlineAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`, actionUrl: `/vendor/rfqs/${id}`, metadata: { rfqId: id },
    });
    const contacts = await tx.query<{ email: string; vendorName: string }>(
      `SELECT DISTINCT coalesce(c.email, v.email) AS email, v.name AS "vendorName" FROM scm_rfq_vendors x JOIN scm_vendors v ON v.id = x.vendor_id
         LEFT JOIN scm_vendor_contacts c ON c.vendor_id = v.id AND c.is_primary WHERE x.rfq_id = $1 AND coalesce(c.email, v.email) IS NOT NULL`,
      [id],
    );
    const portal = `${this.ctx.frontendUrl.replace(/\/$/, '')}/vendor/rfqs/${id}`;
    for (const c of contacts) {
      void this.ctx.mailer
        .send({ to: c.email, subject: `RFQ ${rfq.number}: ${rfq.title}`, text: `Hello ${c.vendorName},\n\nYou are invited to quote for ${rfq.title}.\nSubmit your quotation in the supplier portal: ${portal}\nDeadline: ${new Date(rfq.deadlineAt).toISOString()}` })
        .catch((error: unknown) => this.ctx.logger.warn({ err: error }, 'rfq email failed'));
    }
    await auditOf(tx, scope, 'rfq', id, 'sent', { recipients: users.length + contacts.length }, rfq.number);
    return { id, status: 'sent' };
  }

  async getRfq(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.requireAny(scope, [S.rfqs]);
      return this.rfqDetail(tx, workspaceId, id, null);
    });
  }

  /** Shared by the buyer view and the vendor portal (`vendorId` limits to that vendor's own quote). */
  async rfqDetail(tx: SqlExecutor, workspaceId: string, id: string, vendorId: string | null) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT r.id, r.number, r.title, r.description, r.status, r.currency, r.issued_at AS "issuedAt", r.deadline_at AS "deadlineAt",
              r.delivery_terms AS "deliveryTerms", r.delivery_location AS "deliveryLocation", r.delivery_required_by::text AS "deliveryRequiredBy",
              r.payment_terms AS "paymentTerms", r.criteria, r.requisition_id AS "requisitionId", r.awarded_vendor_id AS "awardedVendorId",
              r.awarded_quotation_id AS "awardedQuotationId", r.recommendation, r.evaluated_at AS "evaluatedAt"
         FROM scm_rfqs r WHERE r.id = $1 AND r.workspace_id = $2`,
      [id, workspaceId],
    );
    const rfq = rows[0];
    if (!rfq) throw new NotFoundError('RFQ', id);
    const lines = await tx.query(
      `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, l.description, l.quantity::float AS quantity, u.code AS uom, l.specifications
         FROM scm_rfq_lines l LEFT JOIN scm_items i ON i.id = l.item_id LEFT JOIN scm_uoms u ON u.id = l.uom_id WHERE l.rfq_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const vendorFilter = vendorId ? 'AND x.vendor_id = $2' : '';
    const vendors = await tx.query(
      `SELECT x.vendor_id AS "vendorId", v.name AS "vendorName", x.status, x.invited_at AS "invitedAt", x.viewed_at AS "viewedAt",
              x.responded_at AS "respondedAt", x.decline_reason AS "declineReason"
         FROM scm_rfq_vendors x JOIN scm_vendors v ON v.id = x.vendor_id WHERE x.rfq_id = $1 ${vendorFilter} ORDER BY v.name`,
      vendorId ? [id, vendorId] : [id],
    );
    const quotations = await tx.query<Record<string, unknown> & { id: string }>(
      `SELECT q.id, q.vendor_id AS "vendorId", v.name AS "vendorName", q.vendor_ref AS "vendorRef", q.status, q.source, q.currency,
              q.subtotal::float AS subtotal, q.discount_total::float AS "discountTotal", q.tax_total::float AS "taxTotal",
              q.shipping_total::float AS "shippingTotal", q.total::float AS total, q.delivery_days AS "deliveryDays", q.payment_terms AS "paymentTerms",
              q.payment_terms_days AS "paymentTermsDays", q.warranty_months AS "warrantyMonths", q.valid_until::text AS "validUntil", q.notes,
              q.submitted_at AS "submittedAt", ${vendorId ? 'NULL::float' : 'q.score::float'} AS score, ${vendorId ? 'NULL::jsonb' : 'q.evaluation'} AS evaluation
         FROM scm_quotations q JOIN scm_vendors v ON v.id = q.vendor_id WHERE q.rfq_id = $1 ${vendorId ? 'AND q.vendor_id = $2' : ''} ORDER BY q.total`,
      vendorId ? [id, vendorId] : [id],
    );
    const quoteLines = quotations.length
      ? await tx.query<{ quotationId: string }>(
          `SELECT ql.quotation_id AS "quotationId", ql.id, ql.rfq_line_id AS "rfqLineId", ql.quantity::float AS quantity, ql.unit_price::float AS "unitPrice",
                  ql.discount_pct::float AS "discountPct", ql.tax_rate::float AS "taxRate", ql.line_total::float AS "lineTotal", ql.delivery_days AS "deliveryDays",
                  ql.brand_model AS "brandModel", ql.compliance, ql.notes
             FROM scm_quotation_lines ql WHERE ql.quotation_id = ANY($1::uuid[])`,
          [quotations.map((q) => q.id)],
        )
      : [];
    const byQuote = new Map<string, unknown[]>();
    for (const { quotationId, ...line } of quoteLines) {
      const bucket = byQuote.get(quotationId);
      if (bucket) bucket.push(line);
      else byQuote.set(quotationId, [line]);
    }
    for (const q of quotations) q.lines = byQuote.get(q.id) ?? [];
    return { ...rfq, lines, vendors, quotations };
  }

  /** Records (or replaces) a vendor's quotation. Used by buyers for emailed quotes and by the vendor portal. */
  async saveQuotationTx(tx: SqlExecutor, workspaceId: string, rfqId: string, input: z.infer<typeof quotationBody>, source: 'portal' | 'manual' | 'email', submittedBy: string | null) {
    const rows = await tx.query<{ status: string; deadlineAt: Date; currency: string | null; number: string }>(
      `SELECT status, deadline_at AS "deadlineAt", currency, number FROM scm_rfqs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [rfqId, workspaceId],
    );
    const rfq = rows[0];
    if (!rfq) throw new NotFoundError('RFQ', rfqId);
    if (rfq.status !== 'sent') throw new ConflictError('RFQ_CLOSED', 'This RFQ is not accepting quotations');
    if (source === 'portal' && new Date(rfq.deadlineAt).getTime() < Date.now()) throw new ConflictError('RFQ_DEADLINE_PASSED', 'The submission deadline has passed');
    const invited = await tx.query(`SELECT 1 AS x FROM scm_rfq_vendors WHERE rfq_id = $1 AND vendor_id = $2`, [rfqId, input.vendorId]);
    if (invited.length === 0) throw new AuthorizationError('VENDOR_NOT_INVITED', 'This vendor was not invited to the RFQ');
    const rfqLines = await tx.query<{ id: string }>(`SELECT id FROM scm_rfq_lines WHERE rfq_id = $1`, [rfqId]);
    const valid = new Set(rfqLines.map((l) => l.id));
    if (input.lines.some((l) => !valid.has(l.rfqLineId))) throw new ValidationError({ lines: 'A quoted line does not belong to this RFQ' });
    let subtotal = 0;
    let discount = 0;
    let tax = 0;
    const lines = input.lines.map((l) => {
      const gross = l.quantity * l.unitPrice;
      const disc = (gross * l.discountPct) / 100;
      const t = ((gross - disc) * l.taxRate) / 100;
      subtotal += gross;
      discount += disc;
      tax += t;
      return { ...l, lineTotal: money(gross - disc + t) };
    });
    const total = money(subtotal - discount + tax + input.shippingTotal);
    const existing = await tx.query<{ id: string; status: string }>(`SELECT id, status FROM scm_quotations WHERE rfq_id = $1 AND vendor_id = $2 AND status <> 'withdrawn' FOR UPDATE`, [rfqId, input.vendorId]);
    let id = existing[0]?.id;
    if (id) {
      await tx.query(
        `UPDATE scm_quotations SET vendor_ref = $2, source = $3, currency = $4, subtotal = $5, discount_total = $6, tax_total = $7, shipping_total = $8,
                total = $9, delivery_days = $10, payment_terms = $11, payment_terms_days = $12, warranty_months = $13, valid_until = $14, notes = $15,
                submitted_at = now(), submitted_by = $16, status = 'submitted', score = NULL, evaluation = NULL, updated_at = now() WHERE id = $1`,
        [id, input.vendorRef ?? null, source, input.currency ?? rfq.currency, money(subtotal), money(discount), money(tax), input.shippingTotal, total,
          input.deliveryDays ?? null, input.paymentTerms ?? null, input.paymentTermsDays ?? null, input.warrantyMonths ?? null, input.validUntil ?? null,
          input.notes ?? null, submittedBy],
      );
      await tx.query(`DELETE FROM scm_quotation_lines WHERE quotation_id = $1`, [id]);
    } else {
      id = randomUUID();
      await tx.query(
        `INSERT INTO scm_quotations (id, workspace_id, rfq_id, vendor_id, vendor_ref, status, source, currency, subtotal, discount_total, tax_total,
                                     shipping_total, total, delivery_days, payment_terms, payment_terms_days, warranty_months, valid_until, notes,
                                     submitted_at, submitted_by)
         VALUES ($1,$2,$3,$4,$5,'submitted',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18, now(), $19)`,
        [id, workspaceId, rfqId, input.vendorId, input.vendorRef ?? null, source, input.currency ?? rfq.currency, money(subtotal), money(discount),
          money(tax), input.shippingTotal, total, input.deliveryDays ?? null, input.paymentTerms ?? null, input.paymentTermsDays ?? null,
          input.warrantyMonths ?? null, input.validUntil ?? null, input.notes ?? null, submittedBy],
      );
    }
    await bulkInsert(
      tx,
      'scm_quotation_lines',
      ['id', 'quotation_id', 'rfq_line_id', 'quantity', 'unit_price', 'discount_pct', 'tax_rate', 'line_total', 'delivery_days', 'brand_model', 'compliance', 'notes'],
      lines.map((l) => [randomUUID(), id, l.rfqLineId, l.quantity, l.unitPrice, l.discountPct, l.taxRate, l.lineTotal, l.deliveryDays ?? null, l.brandModel ?? null, l.compliance ?? null, l.notes ?? null]),
    );
    await tx.query(`UPDATE scm_rfq_vendors SET status = 'responded', responded_at = now() WHERE rfq_id = $1 AND vendor_id = $2`, [rfqId, input.vendorId]);
    return { id, total, rfqNumber: rfq.number };
  }

  async recordQuotation(actor: Actor, workspaceId: string, rfqId: string, input: z.infer<typeof quotationBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.WRITE);
      const result = await this.saveQuotationTx(tx, workspaceId, rfqId, input, 'manual', null);
      await auditOf(tx, scope, 'quotation', result.id, 'recorded', { rfqId, vendorId: input.vendorId, total: result.total }, result.rfqNumber);
      return result;
    });
  }

  /** Read-only weighted comparison; nothing is persisted until `evaluate` or `award`. */
  async compare(actor: Actor, workspaceId: string, rfqId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.requireAny(scope, [S.rfqs]);
      return this.comparison(tx, workspaceId, rfqId);
    });
  }

  /** Records the current ranking on each quotation and moves the RFQ to `evaluated`. */
  async evaluate(actor: Actor, workspaceId: string, rfqId: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.WRITE);
      const locked = await tx.query<{ status: string; number: string }>(`SELECT status, number FROM scm_rfqs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [rfqId, workspaceId]);
      if (!locked[0]) throw new NotFoundError('RFQ', rfqId);
      if (!['sent', 'closed', 'evaluated'].includes(locked[0].status)) throw new ConflictError('RFQ_STATE', `This RFQ is ${locked[0].status}`);
      const result = await this.comparison(tx, workspaceId, rfqId);
      if (result.ranking.length === 0) throw new ConflictError('RFQ_NO_QUOTES', 'No quotations to evaluate yet');
      await this.persistRanking(tx, result.ranking);
      await tx.query(`UPDATE scm_rfqs SET evaluated_by = $2, evaluated_at = now(), status = 'evaluated', updated_at = now() WHERE id = $1`, [rfqId, actor.userId]);
      await auditOf(tx, scope, 'rfq', rfqId, 'evaluated', { ranking: result.ranking.map((r) => ({ quotationId: r.quotationId, score: r.score })) }, locked[0].number);
      return { ...result, status: 'evaluated' };
    });
  }

  private async comparison(tx: SqlExecutor, workspaceId: string, rfqId: string) {
    const rfq = await this.rfqDetail(tx, workspaceId, rfqId, null);
    const quotes = (rfq.quotations as RankableQuote[]).filter((q) => !['withdrawn', 'expired', 'rejected'].includes(q.status));
    const vendorScores = quotes.length
      ? await tx.query<{ id: string; score: number | null }>(`SELECT id, score::float AS score FROM scm_vendors WHERE id = ANY($1::uuid[])`, [[...new Set(quotes.map((q) => q.vendorId))]])
      : [];
    const criteria = (rfq as { criteria?: Record<string, number> }).criteria ?? DEFAULT_CRITERIA;
    const { ranking, cheapestByLine } = rankQuotations(rfq.lines as { id: string }[], quotes, criteria, new Map(vendorScores.map((v) => [v.id, v.score ?? 70])));
    return { ...rfq, ranking, cheapestByLine, recommendedQuotationId: ranking[0]?.quotationId ?? null };
  }

  /** One round trip regardless of how many quotations are ranked. */
  private async persistRanking(tx: SqlExecutor, ranking: RankedQuote[]) {
    if (ranking.length === 0) return;
    await tx.query(
      `UPDATE scm_quotations q SET score = r.score, evaluation = r.parts, status = CASE WHEN q.status = 'submitted' THEN 'under_review' ELSE q.status END, updated_at = now()
         FROM unnest($1::uuid[], $2::numeric[], $3::jsonb[]) AS r(id, score, parts) WHERE q.id = r.id`,
      [ranking.map((r) => r.quotationId), ranking.map((r) => r.score), ranking.map((r) => JSON.stringify(r.parts))],
    );
  }

  async closeRfq(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string }>(`UPDATE scm_rfqs SET status = 'closed', updated_at = now() WHERE id = $1 AND workspace_id = $2 AND status = 'sent' RETURNING number`, [id, workspaceId]);
      if (rows.length === 0) throw new ConflictError('RFQ_STATE', 'Only RFQs that were sent can be closed');
      await auditOf(tx, scope, 'rfq', id, 'closed', {}, rows[0]!.number);
    });
  }

  async cancelRfq(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.UPDATE);
      const rows = await tx.query<{ number: string }>(`UPDATE scm_rfqs SET status = 'cancelled', updated_at = now() WHERE id = $1 AND workspace_id = $2 AND status IN ('draft','sent','closed','evaluated') RETURNING number`, [id, workspaceId]);
      if (rows.length === 0) throw new ConflictError('RFQ_STATE', 'This RFQ cannot be cancelled');
      await auditOf(tx, scope, 'rfq', id, 'cancelled', {}, rows[0]!.number);
    });
  }

  async award(actor: Actor, workspaceId: string, rfqId: string, input: z.infer<typeof awardBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rfqs);
      this.ctx.access.require(scope, S.rfqs, AccessLevel.UPDATE);
      const rows = await tx.query<{ status: string; number: string }>(`SELECT status, number FROM scm_rfqs WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [rfqId, workspaceId]);
      const rfq = rows[0];
      if (!rfq) throw new NotFoundError('RFQ', rfqId);
      if (!['sent', 'closed', 'evaluated'].includes(rfq.status)) throw new ConflictError('RFQ_STATE', `This RFQ is ${rfq.status}`);
      const quote = await tx.query<{ vendorId: string; validUntil: string | null; vendorStatus: string }>(
        `SELECT q.vendor_id AS "vendorId", q.valid_until::text AS "validUntil", v.status AS "vendorStatus"
           FROM scm_quotations q JOIN scm_vendors v ON v.id = q.vendor_id WHERE q.id = $1 AND q.rfq_id = $2 AND q.status NOT IN ('withdrawn','rejected')`,
        [input.quotationId, rfqId],
      );
      if (!quote[0]) throw new ValidationError({ quotationId: 'Pick a quotation submitted for this RFQ' });
      if (quote[0].vendorStatus !== 'active') throw new ConflictError('VENDOR_NOT_ACTIVE', 'The selected vendor is no longer active');
      if (quote[0].validUntil && quote[0].validUntil < todayIso()) throw new ConflictError('QUOTATION_EXPIRED', 'That quotation has expired; ask the vendor to revalidate it');
      // Freeze the scores the decision was made against before statuses change.
      await this.persistRanking(tx, (await this.comparison(tx, workspaceId, rfqId)).ranking);
      await tx.query(`UPDATE scm_quotations SET status = CASE WHEN id = $2 THEN 'accepted' ELSE 'rejected' END, updated_at = now() WHERE rfq_id = $1 AND status <> 'withdrawn'`, [rfqId, input.quotationId]);
      await tx.query(
        `UPDATE scm_rfqs SET status = 'awarded', awarded_vendor_id = $2, awarded_quotation_id = $3, recommendation = $4, evaluated_by = $5, evaluated_at = now(), updated_at = now() WHERE id = $1`,
        [rfqId, quote[0].vendorId, input.quotationId, input.recommendation, actor.userId],
      );
      await auditOf(tx, scope, 'rfq', rfqId, 'awarded', { quotationId: input.quotationId, vendorId: quote[0].vendorId, recommendation: input.recommendation }, rfq.number);
      let po: { id: string; number: string } | null = null;
      if (input.createPo) {
        if (!this.poFromQuotation) throw new ConflictError('PO_UNAVAILABLE', 'Purchase orders are not available');
        this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.WRITE, 'Creating the purchase order needs purchase order rights');
        po = await this.poFromQuotation(tx, scope, input.quotationId);
      }
      return { rfqId, quotationId: input.quotationId, purchaseOrder: po };
    });
  }

  /** Stock-out forecasting input: average daily consumption over the window. */
  async consumptionRate(tx: SqlExecutor, itemId: string, days = 90): Promise<number> {
    const rows = await tx.query<{ q: number }>(
      `SELECT coalesce(-sum(quantity), 0)::float AS q FROM scm_stock_ledger
        WHERE item_id = $1 AND bucket = 'on_hand' AND quantity < 0 AND movement_type IN ('issue','consumption','maintenance_issue')
          AND occurred_at >= now() - make_interval(days => $2)`,
      [itemId, days],
    );
    return qty((rows[0]?.q ?? 0) / days);
  }

  nextRecurrence(from: string, days: number) {
    return addDaysIso(from, days);
  }
}

function item_or<T>(row: T | undefined, index: number): T {
  if (!row) throw new ValidationError({ [`lines.${index}.itemId`]: 'Unknown item' });
  return row;
}
