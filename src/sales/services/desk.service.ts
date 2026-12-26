import { randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import {
  SlsBillingScheduleRecord,
  SlsCollectionCaseRecord,
  SlsCollectionEventRecord,
  SlsContractLineRecord,
  SlsContractRecord,
  SlsDeskSettingsRecord,
  SlsPortalLinkRecord,
  SlsPromotionRecord,
  SlsShippingMethodRecord,
  SlsStandingOrderLineRecord,
  SlsStandingOrderRecord,
  SlsTerritoryCustomerRecord,
  SlsTerritoryRecord,
} from '../../persistence/sales-desk.records.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import { hashToken, randomToken } from '../../security/token-hash.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { addDaysIso, money, nextNumber, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { AVAILABLE_SQL, ISO_DATE, SLS_PREFIXES, SLS_SLUGS as S, slsAudit } from '../common.js';
import { applyPromotionCode, refreshOrderControls } from '../desk-controls.js';
import type { OrdersService } from './orders.service.js';

const date = z.string().regex(ISO_DATE);
const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const settingsBody = z.object({
  approvalDiscountPct: z.coerce.number().min(0).max(100).optional(),
  marginFloorPct: z.coerce.number().min(0).max(100).optional(),
  portalEnabled: z.boolean().optional(),
});
export const contractBody = z.object({
  companyId: z.string().uuid(),
  name: z.string().trim().min(1).max(180),
  startsOn: date,
  endsOn: date.nullable().optional(),
  notes: text(2000),
  lines: z.array(z.object({
    itemId: z.string().uuid(),
    quantity: z.coerce.number().gt(0).max(1e9),
    unitPrice: z.coerce.number().min(0).max(1e12),
    discountPct: z.coerce.number().min(0).max(100).default(0),
  })).min(1).max(200),
});
export const releaseBody = z.object({
  warehouseId: z.string().uuid(),
  lines: z.array(z.object({ lineId: z.string().uuid(), quantity: z.coerce.number().gt(0).max(1e9) })).min(1).max(200),
});
export const promotionBody = z.object({
  name: z.string().trim().min(1).max(120),
  code: z.string().trim().min(2).max(40),
  kind: z.enum(['percent', 'amount', 'bogo']),
  value: z.coerce.number().min(0).max(1e9),
  minQty: z.coerce.number().min(0).max(1e9).default(0),
  minAmount: z.coerce.number().min(0).max(1e12).default(0),
  itemId: z.string().uuid().nullable().optional(),
  startsOn: date.nullable().optional(),
  endsOn: date.nullable().optional(),
  isActive: z.boolean().default(true),
});
export const collectionBody = z.object({
  invoiceId: z.string().uuid(),
  nextAction: text(500),
});
export const collectionPatch = z.object({
  stage: z.enum(['reminder', 'notice', 'final', 'legal', 'closed']).optional(),
  status: z.enum(['open', 'promised', 'closed']).optional(),
  promisedOn: date.nullable().optional(),
  promisedAmount: z.coerce.number().min(0).max(1e12).nullable().optional(),
  nextAction: text(500),
  note: text(1000),
});
export const holdBody = z.object({ reason: z.string().trim().min(3).max(500) });
export const decisionBody = z.object({ approve: z.boolean(), note: text(500) });
export const shippingBody = z.object({
  name: z.string().trim().min(1).max(80),
  carrier: text(80),
  transitDays: z.coerce.number().int().min(0).max(90).default(3),
  rate: z.coerce.number().min(0).max(1e9).default(0),
  isActive: z.boolean().default(true),
});
export const shipOrderBody = z.object({
  shippingMethodId: z.string().uuid().nullable().optional(),
});
export const proofBody = z.object({ proofName: z.string().trim().min(1).max(180) });
export const promiseQuery = z.object({
  itemId: z.string().uuid(),
  quantity: z.coerce.number().gt(0).max(1e9),
  warehouseId: z.string().uuid().optional(),
});
export const territoryBody = z.object({
  name: z.string().trim().min(1).max(80),
  region: text(80),
  ownerUserId: z.string().uuid().nullable().optional(),
  companyIds: z.array(z.string().uuid()).max(500).default([]),
});
export const scheduleBody = z.object({
  orderId: z.string().uuid(),
  milestones: z.array(z.object({
    name: z.string().trim().min(1).max(80),
    percent: z.coerce.number().gt(0).max(100),
    dueOn: date.nullable().optional(),
  })).min(1).max(12),
});
export const standingBody = z.object({
  companyId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  cadence: z.enum(['weekly', 'biweekly', 'monthly']),
  nextRunOn: date,
  lines: z.array(z.object({
    itemId: z.string().uuid(),
    quantity: z.coerce.number().gt(0).max(1e9),
    unitPrice: z.coerce.number().min(0).max(1e12),
    discountPct: z.coerce.number().min(0).max(100).default(0),
  })).min(1).max(200),
});
export const portalBody = z.object({
  companyId: z.string().uuid(),
  days: z.coerce.number().int().min(1).max(365).default(30),
});
export const promoApplyBody = z.object({ code: z.string().trim().min(2).max(40) });

const PREFIXES = { ...SLS_PREFIXES, sls_contract: 'SC', sls_standing: 'SOG' };

function num(value: string | number | null | undefined): number {
  return Number(value ?? 0);
}

/** Commercial desks around order-to-cash: agreements, promotions, collections, promise dates and the customer portal. */
export class SalesDeskService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly access: SupplyAccess,
    private readonly orders: OrdersService,
  ) {}

  private scope(tx: OrmTx, actor: Actor, workspaceId: string, slug: string) {
    return this.access.scope(tx.sql, actor, workspaceId, slug);
  }

  async settings(actor: Actor, workspaceId: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.dashboard);
      const row = await this.ensureSettings(tx, scope);
      return {
        approvalDiscountPct: num(row.approvalDiscountPct),
        marginFloorPct: num(row.marginFloorPct),
        portalEnabled: row.portalEnabled,
      };
    });
  }

  async saveSettings(actor: Actor, workspaceId: string, body: z.infer<typeof settingsBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.dashboard);
      const row = await this.ensureSettings(tx, scope);
      if (body.approvalDiscountPct !== undefined) row.approvalDiscountPct = String(body.approvalDiscountPct);
      if (body.marginFloorPct !== undefined) row.marginFloorPct = String(body.marginFloorPct);
      if (body.portalEnabled !== undefined) row.portalEnabled = body.portalEnabled;
      row.updatedBy = actor.userId;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return this.settingsView(row);
    });
  }

  /** Command view: fill, cash, promise risk and the next collections to work. Built with queries because it joins live OTC facts. */
  async command(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.command);
      const [kpis] = await tx.sql.query<{
        openOrders: number; lateOrders: number; heldOrders: number; pendingApprovals: number;
        overdue: number; overdueCount: number; fillRate: number; dso: number;
      }>(
        `SELECT
            (SELECT count(*)::int FROM sls_orders WHERE workspace_id = $1 AND status = 'confirmed') AS "openOrders",
            (SELECT count(*)::int FROM sls_orders WHERE workspace_id = $1 AND status = 'confirmed' AND requested_date < current_date) AS "lateOrders",
            (SELECT count(*)::int FROM sls_orders WHERE workspace_id = $1 AND hold_status = 'held' AND status = 'draft') AS "heldOrders",
            (SELECT count(*)::int FROM sls_orders WHERE workspace_id = $1 AND approval_status = 'pending' AND status = 'draft') AS "pendingApprovals",
            coalesce((SELECT sum(amount - amount_paid) FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND due_on < current_date AND deleted_at IS NULL), 0)::float AS overdue,
            (SELECT count(*)::int FROM crm_invoices WHERE workspace_id = $1 AND status = 'sent' AND due_on < current_date AND deleted_at IS NULL) AS "overdueCount",
            coalesce((SELECT CASE WHEN sum(l.quantity) = 0 THEN 100 ELSE 100.0 * sum(l.delivered_qty) / sum(l.quantity) END
                        FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
                       WHERE o.workspace_id = $1 AND o.status IN ('confirmed','completed') AND o.order_date >= current_date - 90), 100)::float AS "fillRate",
            coalesce((SELECT CASE WHEN sum(amount) = 0 THEN 0 ELSE 30.0 * sum(amount - amount_paid) / nullif(sum(amount), 0) END
                        FROM crm_invoices WHERE workspace_id = $1 AND status IN ('sent','paid') AND issued_on >= current_date - 90 AND deleted_at IS NULL), 0)::float AS dso`,
        [workspaceId],
      );
      const risks = await tx.sql.query(
        `SELECT o.id, o.number, c.name AS "customerName", o.requested_date::text AS "requestedDate", o.promised_date::text AS "promisedDate",
                o.total::float AS total, o.hold_status AS "holdStatus", o.approval_status AS "approvalStatus"
           FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id
          WHERE o.workspace_id = $1 AND o.status IN ('draft','confirmed')
            AND (o.hold_status = 'held' OR o.approval_status = 'pending' OR o.requested_date < current_date
                 OR (o.promised_date IS NOT NULL AND o.requested_date IS NOT NULL AND o.promised_date > o.requested_date))
          ORDER BY o.requested_date NULLS LAST, o.created_at DESC
          LIMIT 12`,
        [workspaceId],
      );
      const collections = await this.rankedCollections(tx, workspaceId);
      const health = await tx.sql.query(
        `SELECT c.id, c.name,
                coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v WHERE v.company_id = c.id AND v.status = 'sent' AND v.deleted_at IS NULL), 0)::float AS outstanding,
                coalesce((SELECT sum(v.amount - v.amount_paid) FROM crm_invoices v WHERE v.company_id = c.id AND v.status = 'sent' AND v.due_on < current_date AND v.deleted_at IS NULL), 0)::float AS overdue,
                coalesce((SELECT count(*) FROM sls_returns r WHERE r.company_id = c.id AND r.created_at >= now() - interval '90 days' AND r.status <> 'cancelled'), 0)::int AS returns
           FROM crm_companies c
          WHERE c.workspace_id = $1 AND c.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM sls_orders o WHERE o.company_id = c.id)
          ORDER BY overdue DESC, outstanding DESC
          LIMIT 8`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        kpis: kpis ?? { openOrders: 0, lateOrders: 0, heldOrders: 0, pendingApprovals: 0, overdue: 0, overdueCount: 0, fillRate: 100, dso: 0 },
        risks,
        collections: collections.slice(0, 8),
        health: health.map((row) => {
          const outstanding = Number(row.outstanding ?? 0);
          const overdue = Number(row.overdue ?? 0);
          const returns = Number(row.returns ?? 0);
          const score = Math.max(0, Math.round(100 - (outstanding > 0 ? (overdue / outstanding) * 50 : 0) - Math.min(returns * 8, 30)));
          return { ...row, score, band: score >= 80 ? 'strong' : score >= 55 ? 'watch' : 'risk' };
        }),
      };
    });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.analytics);
      const products = await tx.sql.query(
        `SELECT i.id, i.sku, i.name,
                sum(l.quantity)::float AS quantity,
                sum(l.net_amount)::float AS revenue,
                sum(l.delivered_qty)::float AS delivered
           FROM sls_order_lines l
           JOIN sls_orders o ON o.id = l.order_id
           JOIN scm_items i ON i.id = l.item_id
          WHERE o.workspace_id = $1 AND o.status IN ('confirmed','completed') AND o.order_date >= current_date - 90
          GROUP BY i.id, i.sku, i.name
          ORDER BY revenue DESC
          LIMIT 12`,
        [workspaceId],
      );
      const reps = await tx.sql.query(
        `SELECT coalesce(trim(concat_ws(' ', u.first_name, u.last_name)), 'Unassigned') AS name,
                count(*)::int AS orders,
                coalesce(sum(o.total), 0)::float AS booked
           FROM sls_orders o
           LEFT JOIN core_users u ON u.id = o.owner_user_id
          WHERE o.workspace_id = $1 AND o.status IN ('confirmed','completed') AND o.order_date >= current_date - 90
          GROUP BY 1
          ORDER BY booked DESC
          LIMIT 10`,
        [workspaceId],
      );
      const months = await tx.sql.query(
        `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                coalesce(sum(o.total), 0)::float AS booked,
                coalesce(sum(o.total) FILTER (WHERE o.status = 'completed'), 0)::float AS completed
           FROM sls_orders o
          WHERE o.workspace_id = $1 AND o.status IN ('confirmed','completed') AND o.order_date >= date_trunc('month', current_date) - interval '5 months'
          GROUP BY 1
          ORDER BY 1`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency.toUpperCase(), products, reps, months };
    });
  }

  async contracts(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      const rows = await tx.em.find(SlsContractRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const lines = rows.length ? await tx.em.find(SlsContractLineRecord, { where: { contractId: In(rows.map((row) => row.id)) } }) : [];
      const names = await this.companyNames(tx, rows.map((row) => row.companyId));
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        items: rows.map((row) => this.contractView(row, lines.filter((line) => line.contractId === row.id), names.get(row.companyId) ?? 'Customer')),
      };
    });
  }

  async contract(actor: Actor, workspaceId: string, id: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.contracts);
      return this.loadContract(tx, workspaceId, id);
    });
  }

  async createContract(actor: Actor, workspaceId: string, body: z.infer<typeof contractBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      await this.requireCompany(tx, workspaceId, body.companyId);
      await this.requireItems(tx, workspaceId, body.lines.map((line) => line.itemId));
      const id = randomUUID();
      const number = await nextNumber(tx.sql, scope.organizationId, 'sls_contract', { ...PREFIXES, ...scope.settings.prefixes });
      const row = tx.em.create(SlsContractRecord, {
        id, organizationId: scope.organizationId, workspaceId, number, companyId: body.companyId, name: body.name,
        status: 'draft', startsOn: body.startsOn, endsOn: body.endsOn ?? null, currency: scope.settings.baseCurrency.toUpperCase(),
        notes: body.notes ?? null, createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
      });
      await tx.em.save(row);
      await tx.em.save(body.lines.map((line) => tx.em.create(SlsContractLineRecord, {
        id: randomUUID(), contractId: id, workspaceId, itemId: line.itemId, quantity: String(line.quantity),
        releasedQty: '0', unitPrice: String(line.unitPrice), discountPct: String(line.discountPct),
      })));
      await slsAudit(tx.sql, scope, 'sls_contract', id, 'contract_created', { number }, number);
      return this.loadContract(tx, workspaceId, id);
    });
  }

  async activateContract(actor: Actor, workspaceId: string, id: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      const row = await this.requireContract(tx, workspaceId, id);
      if (row.status !== 'draft') throw new ConflictError('SLS_CONTRACT_STATE', 'Only a draft contract can be activated');
      row.status = 'active';
      row.updatedAt = new Date();
      await tx.em.save(row);
      await slsAudit(tx.sql, scope, 'sls_contract', id, 'contract_activated', {}, row.number);
      return this.loadContract(tx, workspaceId, id);
    });
  }

  async releaseContract(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof releaseBody>) {
    const prepared = await this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      const contract = await this.requireContract(tx, workspaceId, id);
      if (contract.status !== 'active') throw new ConflictError('SLS_CONTRACT_INACTIVE', 'Activate the contract before releasing an order');
      if (contract.endsOn && contract.endsOn < todayIso()) throw new ConflictError('SLS_CONTRACT_EXPIRED', 'This contract has ended');
      const lines = await tx.em.find(SlsContractLineRecord, { where: { contractId: id } });
      const byId = new Map(lines.map((line) => [line.id, line]));
      const orderLines = [];
      for (const pick of body.lines) {
        const line = byId.get(pick.lineId);
        if (!line) throw new ValidationError({ lineId: 'Not a line of this contract' });
        const remaining = num(line.quantity) - num(line.releasedQty);
        if (pick.quantity > remaining + 1e-9) throw new ConflictError('SLS_CONTRACT_QTY', `Only ${remaining} remains on this contract line`);
        orderLines.push({
          lineId: line.id, itemId: line.itemId, quantity: pick.quantity, unitPrice: num(line.unitPrice), discountPct: num(line.discountPct),
        });
      }
      await slsAudit(tx.sql, scope, 'sls_contract', id, 'contract_released', { lines: body.lines.length }, contract.number);
      return { companyId: contract.companyId, warehouseId: body.warehouseId, lines: orderLines, contractId: id };
    });
    const order = await this.orders.createOrder(actor, workspaceId, {
      companyId: prepared.companyId,
      warehouseId: prepared.warehouseId,
      lines: prepared.lines.map((line) => ({ ...line, fulfillment: 'stock' as const })),
      confirm: false,
      overrideCredit: false,
    });
    await this.orm.run(async (tx) => {
      await tx.sql.query(`UPDATE sls_orders SET contract_id = $2 WHERE id = $1`, [(order as unknown as { id: string }).id, prepared.contractId]);
      for (const line of prepared.lines) {
        await tx.sql.query(
          `UPDATE sls_contract_lines SET released_qty = released_qty + $2 WHERE id = $1 AND released_qty + $2 <= quantity`,
          [line.lineId, line.quantity],
        );
      }
    });
    return order;
  }

  async promotions(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.promotions);
      const rows = await tx.em.find(SlsPromotionRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items: rows.map((row) => this.promotionView(row)) };
    });
  }

  async createPromotion(actor: Actor, workspaceId: string, body: z.infer<typeof promotionBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.promotions);
      const clash = await tx.em.findOne(SlsPromotionRecord, { where: { workspaceId, code: body.code.toUpperCase(), deletedAt: IsNull() } });
      if (clash) throw new ConflictError('SLS_PROMO_CODE', 'That promotion code is already in use');
      const row = tx.em.create(SlsPromotionRecord, {
        id: randomUUID(), workspaceId, name: body.name, code: body.code.toUpperCase(), kind: body.kind, value: String(body.value),
        minQty: String(body.minQty), minAmount: String(body.minAmount), itemId: body.itemId ?? null, startsOn: body.startsOn ?? null,
        endsOn: body.endsOn ?? null, isActive: body.isActive, createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
      });
      await tx.em.save(row);
      await slsAudit(tx.sql, scope, 'sls_promotion', row.id, 'promotion_created', { code: row.code }, row.code);
      return this.promotionView(row);
    });
  }

  async applyPromotion(actor: Actor, workspaceId: string, orderId: string, code: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      const [order] = await tx.sql.query<{ status: string }>(`SELECT status FROM sls_orders WHERE id = $1 AND workspace_id = $2`, [orderId, workspaceId]);
      if (!order) throw new NotFoundError('Sales order', orderId);
      if (order.status !== 'draft') throw new ConflictError('SLS_ORDER_LOCKED', 'A promotion can only be applied to a draft order');
      await applyPromotionCode(tx.sql, workspaceId, orderId, code);
      await refreshOrderControls(tx.sql, workspaceId, orderId);
      await slsAudit(tx.sql, scope, 'sls_order', orderId, 'promotion_applied', { code });
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async collections(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.collections);
      const ranked = await this.rankedCollections(tx, workspaceId);
      const cases = await tx.em.find(SlsCollectionCaseRecord, { where: { workspaceId }, order: { updatedAt: 'DESC' } });
      return { currency: scope.settings.baseCurrency.toUpperCase(), queue: ranked, cases: cases.map((row) => this.caseView(row)) };
    });
  }

  async openCollection(actor: Actor, workspaceId: string, body: z.infer<typeof collectionBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.collections);
      const [invoice] = await tx.sql.query<{ id: string; companyId: string | null; status: string }>(
        `SELECT id, company_id AS "companyId", status FROM crm_invoices WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.invoiceId, workspaceId],
      );
      if (!invoice) throw new NotFoundError('Invoice', body.invoiceId);
      if (invoice.status !== 'sent') throw new ConflictError('SLS_COLLECTION_INVOICE', 'Only an open invoice can enter collections');
      const existing = await tx.em.findOne(SlsCollectionCaseRecord, { where: { invoiceId: body.invoiceId, status: In(['open', 'promised']) } });
      if (existing) return this.caseView(existing);
      const row = tx.em.create(SlsCollectionCaseRecord, {
        id: randomUUID(), workspaceId, invoiceId: body.invoiceId, companyId: invoice.companyId, stage: 'reminder', status: 'open',
        promisedOn: null, promisedAmount: null, nextAction: body.nextAction ?? 'Send a payment reminder', ownerUserId: actor.userId,
        createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(), closedAt: null,
      });
      await tx.em.save(row);
      await tx.em.save(tx.em.create(SlsCollectionEventRecord, {
        id: randomUUID(), caseId: row.id, workspaceId, kind: 'opened', note: row.nextAction, actorUserId: actor.userId, createdAt: new Date(),
      }));
      await slsAudit(tx.sql, scope, 'sls_collection', row.id, 'collection_opened', { invoiceId: body.invoiceId });
      return this.caseView(row);
    });
  }

  async updateCollection(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof collectionPatch>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.collections);
      const row = await tx.em.findOne(SlsCollectionCaseRecord, { where: { id, workspaceId } });
      if (!row) throw new NotFoundError('Collection case', id);
      if (body.stage) row.stage = body.stage;
      if (body.status) row.status = body.status;
      if (body.promisedOn !== undefined) row.promisedOn = body.promisedOn;
      if (body.promisedAmount !== undefined) row.promisedAmount = body.promisedAmount == null ? null : String(body.promisedAmount);
      if (body.nextAction !== undefined) row.nextAction = body.nextAction;
      if (row.status === 'closed' || row.stage === 'closed') {
        row.status = 'closed';
        row.stage = 'closed';
        row.closedAt = new Date();
      }
      row.updatedAt = new Date();
      await tx.em.save(row);
      await tx.em.save(tx.em.create(SlsCollectionEventRecord, {
        id: randomUUID(), caseId: row.id, workspaceId, kind: body.status ?? body.stage ?? 'note',
        note: body.note ?? body.nextAction ?? null, actorUserId: actor.userId, createdAt: new Date(),
      }));
      return this.caseView(row);
    });
  }

  async approvals(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.approvals);
      const items = await tx.sql.query(
        `SELECT o.id, o.number, c.name AS "customerName", o.total::float AS total, o.hold_status AS "holdStatus", o.hold_reason AS "holdReason",
                o.approval_status AS "approvalStatus", o.approval_reasons AS "approvalReasons", o.promotion_code AS "promotionCode"
           FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id
          WHERE o.workspace_id = $1 AND o.status = 'draft' AND (o.hold_status = 'held' OR o.approval_status IN ('pending','rejected'))
          ORDER BY o.updated_at DESC`,
        [workspaceId],
      );
      return { items };
    });
  }

  async holdOrder(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.approvals);
      await this.requireDraft(tx, workspaceId, id);
      await tx.sql.query(`UPDATE sls_orders SET hold_status = 'held', hold_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      await slsAudit(tx.sql, scope, 'sls_order', id, 'held', { reason });
      return { id, holdStatus: 'held', holdReason: reason };
    });
  }

  async releaseHold(actor: Actor, workspaceId: string, id: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.approvals);
      await this.requireDraft(tx, workspaceId, id);
      await tx.sql.query(`UPDATE sls_orders SET hold_status = 'none', hold_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
      await slsAudit(tx.sql, scope, 'sls_order', id, 'hold_released', {});
      return { id, holdStatus: 'none' };
    });
  }

  async decideOrder(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof decisionBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.approvals);
      await this.requireDraft(tx, workspaceId, id);
      const status = body.approve ? 'approved' : 'rejected';
      await tx.sql.query(`UPDATE sls_orders SET approval_status = $2, updated_at = now() WHERE id = $1`, [id, status]);
      await slsAudit(tx.sql, scope, 'sls_order', id, body.approve ? 'approved' : 'rejected', { note: body.note ?? null });
      return { id, approvalStatus: status };
    });
  }

  async shippingMethods(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.shipping);
      const rows = await tx.em.find(SlsShippingMethodRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { name: 'ASC' } });
      const deliveries = await tx.sql.query(
        `SELECT d.id, d.number, d.status, d.carrier, d.tracking_no AS "trackingNo", d.ship_date::text AS "shipDate",
                d.delivered_at AS "deliveredAt", d.proof_name AS "proofName", c.name AS "customerName"
           FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id JOIN crm_companies c ON c.id = o.company_id
          WHERE d.workspace_id = $1 AND d.status = 'shipped'
          ORDER BY d.shipped_at DESC NULLS LAST
          LIMIT 30`,
        [workspaceId],
      );
      return { items: rows.map((row) => this.shippingView(row)), deliveries };
    });
  }

  async createShippingMethod(actor: Actor, workspaceId: string, body: z.infer<typeof shippingBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.shipping);
      const row = tx.em.create(SlsShippingMethodRecord, {
        id: randomUUID(), workspaceId, name: body.name, carrier: body.carrier ?? null, transitDays: body.transitDays,
        rate: String(body.rate), isActive: body.isActive, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
      });
      await tx.em.save(row);
      return this.shippingView(row);
    });
  }

  async setOrderShipping(actor: Actor, workspaceId: string, orderId: string, body: z.infer<typeof shipOrderBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      await this.requireDraft(tx, workspaceId, orderId);
      let freight = 0;
      let promised: string | null = null;
      if (body.shippingMethodId) {
        const method = await tx.em.findOne(SlsShippingMethodRecord, { where: { id: body.shippingMethodId, workspaceId, deletedAt: IsNull() } });
        if (!method || !method.isActive) throw new NotFoundError('Shipping method', body.shippingMethodId);
        freight = num(method.rate);
        promised = addDaysIso(todayIso(), method.transitDays);
      }
      await tx.sql.query(
        `UPDATE sls_orders
            SET shipping_method_id = $2, freight_amount = $3, promised_date = coalesce($4::date, promised_date),
                total = subtotal + tax_total + $3, updated_at = now()
          WHERE id = $1`,
        [orderId, body.shippingMethodId ?? null, freight, promised],
      );
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async recordProof(actor: Actor, workspaceId: string, deliveryId: string, proofName: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.deliveries);
      const [row] = await tx.sql.query<{ status: string }>(`SELECT status FROM sls_deliveries WHERE id = $1 AND workspace_id = $2`, [deliveryId, workspaceId]);
      if (!row) throw new NotFoundError('Delivery', deliveryId);
      if (row.status !== 'shipped') throw new ConflictError('SLS_PROOF_STATE', 'Proof of delivery is recorded after the shipment leaves');
      await tx.sql.query(`UPDATE sls_deliveries SET proof_name = $2, delivered_at = now(), updated_at = now() WHERE id = $1`, [deliveryId, proofName]);
      await slsAudit(tx.sql, scope, 'sls_delivery', deliveryId, 'proof_recorded', { proofName });
      return { id: deliveryId, proofName, delivered: true };
    });
  }

  /** Available-to-promise: free stock now, then inbound purchase receipts, then the item lead time. */
  async promise(actor: Actor, workspaceId: string, query: z.infer<typeof promiseQuery>) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.promise);
      const [item] = await tx.sql.query<{ id: string; sku: string; name: string; leadTimeDays: number | null }>(
        `SELECT id, sku, name, lead_time_days AS "leadTimeDays" FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [query.itemId, workspaceId],
      );
      if (!item) throw new NotFoundError('Item', query.itemId);
      const [stock] = await tx.sql.query<{ available: number }>(
        `SELECT ${AVAILABLE_SQL('$1', '$2')}::float AS available`,
        [query.itemId, query.warehouseId ?? null],
      );
      const inbound = await tx.sql.query<{ qty: number; expected: string | null }>(
        `SELECT greatest(pl.quantity * pl.conversion_factor - pl.received_qty, 0)::float AS qty,
                p.expected_delivery_date::text AS expected
           FROM scm_po_lines pl
           JOIN scm_purchase_orders p ON p.id = pl.po_id
          WHERE pl.item_id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL
            AND p.status IN ('sent','confirmed','partially_received')
            AND ($3::uuid IS NULL OR p.delivery_warehouse_id = $3)
            AND greatest(pl.quantity * pl.conversion_factor - pl.received_qty, 0) > 0
          ORDER BY p.expected_delivery_date NULLS LAST`,
        [query.itemId, workspaceId, query.warehouseId ?? null],
      );
      const available = stock?.available ?? 0;
      let remaining = Math.max(query.quantity - available, 0);
      let promiseDate = todayIso();
      let source: 'stock' | 'inbound' | 'lead_time' = 'stock';
      if (remaining > 0) {
        for (const row of inbound) {
          remaining -= row.qty;
          if (row.expected) promiseDate = row.expected;
          source = 'inbound';
          if (remaining <= 0) break;
        }
      }
      if (remaining > 0) {
        promiseDate = addDaysIso(todayIso(), item.leadTimeDays ?? 14);
        source = 'lead_time';
      }
      return {
        item, quantity: query.quantity, available, short: Math.max(query.quantity - available, 0),
        promiseDate, source, inbound: inbound.map((row) => ({ quantity: row.qty, expected: row.expected })),
      };
    });
  }

  async territories(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.territories);
      const rows = await tx.em.find(SlsTerritoryRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { name: 'ASC' } });
      const links = rows.length ? await tx.em.find(SlsTerritoryCustomerRecord, { where: { territoryId: In(rows.map((row) => row.id)) } }) : [];
      const booked = await tx.sql.query<{ companyId: string; booked: number }>(
        `SELECT company_id AS "companyId", coalesce(sum(total), 0)::float AS booked
           FROM sls_orders WHERE workspace_id = $1 AND status IN ('confirmed','completed') AND order_date >= current_date - 90
          GROUP BY company_id`,
        [workspaceId],
      );
      const bookedBy = new Map(booked.map((row) => [row.companyId, row.booked]));
      return {
        items: rows.map((row) => {
          const companyIds = links.filter((link) => link.territoryId === row.id).map((link) => link.companyId);
          return {
            id: row.id, name: row.name, region: row.region, ownerUserId: row.ownerUserId, companyIds,
            customerCount: companyIds.length,
            booked90: money(companyIds.reduce((sum, id) => sum + (bookedBy.get(id) ?? 0), 0)),
          };
        }),
      };
    });
  }

  async saveTerritory(actor: Actor, workspaceId: string, body: z.infer<typeof territoryBody>, id?: string) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.territories);
      let row = id ? await tx.em.findOne(SlsTerritoryRecord, { where: { id, workspaceId, deletedAt: IsNull() } }) : null;
      if (id && !row) throw new NotFoundError('Territory', id);
      if (!row) {
        row = tx.em.create(SlsTerritoryRecord, {
          id: randomUUID(), workspaceId, name: body.name, region: body.region ?? null, ownerUserId: body.ownerUserId ?? null,
          createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
        });
      } else {
        row.name = body.name;
        row.region = body.region ?? null;
        row.ownerUserId = body.ownerUserId ?? null;
        row.updatedAt = new Date();
      }
      await tx.em.save(row);
      await tx.em.delete(SlsTerritoryCustomerRecord, { territoryId: row.id });
      if (body.companyIds.length) {
        await tx.em.save(body.companyIds.map((companyId) => tx.em.create(SlsTerritoryCustomerRecord, { territoryId: row!.id, companyId })));
      }
      return { id: row.id };
    });
  }

  async schedules(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.schedules);
      const items = await tx.sql.query(
        `SELECT s.id, s.order_id AS "orderId", o.number AS "orderNumber", c.name AS "customerName", s.name, s.percent::float AS percent,
                s.due_on::text AS "dueOn", s.status, s.invoice_id AS "invoiceId", o.total::float AS "orderTotal"
           FROM sls_billing_schedules s
           JOIN sls_orders o ON o.id = s.order_id
           JOIN crm_companies c ON c.id = o.company_id
          WHERE s.workspace_id = $1
          ORDER BY s.due_on NULLS LAST, o.number`,
        [workspaceId],
      );
      return { items };
    });
  }

  async createSchedule(actor: Actor, workspaceId: string, body: z.infer<typeof scheduleBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.schedules);
      const [order] = await tx.sql.query<{ status: string }>(`SELECT status FROM sls_orders WHERE id = $1 AND workspace_id = $2`, [body.orderId, workspaceId]);
      if (!order) throw new NotFoundError('Sales order', body.orderId);
      const totalPct = body.milestones.reduce((sum, row) => sum + row.percent, 0);
      if (Math.abs(totalPct - 100) > 0.01) throw new ValidationError({ milestones: 'Milestone percentages must add up to 100' });
      await tx.em.delete(SlsBillingScheduleRecord, { orderId: body.orderId, status: In(['planned', 'ready']) });
      await tx.em.save(body.milestones.map((row) => tx.em.create(SlsBillingScheduleRecord, {
        id: randomUUID(), workspaceId, orderId: body.orderId, name: row.name, percent: String(row.percent),
        dueOn: row.dueOn ?? null, status: 'planned', invoiceId: null, createdAt: new Date(),
      })));
      return { orderId: body.orderId };
    });
  }

  async markScheduleReady(actor: Actor, workspaceId: string, id: string) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.schedules);
      const row = await tx.em.findOne(SlsBillingScheduleRecord, { where: { id, workspaceId } });
      if (!row) throw new NotFoundError('Billing milestone', id);
      if (row.status !== 'planned') throw new ConflictError('SLS_MILESTONE_STATE', 'Only a planned milestone can be marked ready');
      row.status = 'ready';
      await tx.em.save(row);
      return { id, status: row.status };
    });
  }

  async standingOrders(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.standing);
      const rows = await tx.em.find(SlsStandingOrderRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { nextRunOn: 'ASC' } });
      const names = await this.companyNames(tx, rows.map((row) => row.companyId));
      return {
        items: rows.map((row) => ({
          id: row.id, number: row.number, name: row.name, companyId: row.companyId, customerName: names.get(row.companyId) ?? 'Customer',
          warehouseId: row.warehouseId, cadence: row.cadence, nextRunOn: row.nextRunOn, status: row.status, lastOrderId: row.lastOrderId,
        })),
      };
    });
  }

  async createStanding(actor: Actor, workspaceId: string, body: z.infer<typeof standingBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.standing);
      await this.requireCompany(tx, workspaceId, body.companyId);
      const id = randomUUID();
      const number = await nextNumber(tx.sql, scope.organizationId, 'sls_standing', { ...PREFIXES, ...scope.settings.prefixes });
      await tx.em.save(tx.em.create(SlsStandingOrderRecord, {
        id, organizationId: scope.organizationId, workspaceId, number, companyId: body.companyId, warehouseId: body.warehouseId,
        name: body.name, cadence: body.cadence, nextRunOn: body.nextRunOn, status: 'active', lastOrderId: null,
        createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
      }));
      await tx.em.save(body.lines.map((line) => tx.em.create(SlsStandingOrderLineRecord, {
        id: randomUUID(), standingOrderId: id, workspaceId, itemId: line.itemId, quantity: String(line.quantity),
        unitPrice: String(line.unitPrice), discountPct: String(line.discountPct),
      })));
      return { id, number };
    });
  }

  async runStanding(actor: Actor, workspaceId: string, id: string) {
    const standing = await this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.standing);
      const row = await tx.em.findOne(SlsStandingOrderRecord, { where: { id, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Standing order', id);
      if (row.status !== 'active') throw new ConflictError('SLS_STANDING_PAUSED', 'Resume the standing order before releasing it');
      const lines = await tx.em.find(SlsStandingOrderLineRecord, { where: { standingOrderId: id } });
      return { row, lines };
    });
    const order = await this.orders.createOrder(actor, workspaceId, {
      companyId: standing.row.companyId,
      warehouseId: standing.row.warehouseId,
      lines: standing.lines.map((line) => ({
        itemId: line.itemId, quantity: num(line.quantity), unitPrice: num(line.unitPrice), discountPct: num(line.discountPct), fulfillment: 'stock' as const,
      })),
      confirm: false,
      overrideCredit: false,
    });
    const days = standing.row.cadence === 'weekly' ? 7 : standing.row.cadence === 'biweekly' ? 14 : 30;
    await this.orm.run(async (tx) => {
      const orderId = (order as unknown as { id: string }).id;
      await tx.sql.query(`UPDATE sls_orders SET standing_order_id = $2 WHERE id = $1`, [orderId, id]);
      await tx.sql.query(`UPDATE sls_standing_orders SET last_order_id = $2, next_run_on = $3, updated_at = now() WHERE id = $1`, [
        id, orderId, addDaysIso(standing.row.nextRunOn < todayIso() ? todayIso() : standing.row.nextRunOn, days),
      ]);
    });
    return order;
  }

  async portalLinks(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.portal);
      const rows = await tx.sql.query(
        `SELECT p.id, p.company_id AS "companyId", c.name AS "customerName", p.expires_at AS "expiresAt", p.created_at AS "createdAt", p.revoked_at AS "revokedAt"
           FROM sls_portal_links p JOIN crm_companies c ON c.id = p.company_id
          WHERE p.workspace_id = $1
          ORDER BY p.created_at DESC`,
        [workspaceId],
      );
      return { items: rows };
    });
  }

  async createPortalLink(actor: Actor, workspaceId: string, body: z.infer<typeof portalBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.portal);
      const settings = await this.ensureSettings(tx, scope);
      if (!settings.portalEnabled) throw new ConflictError('SLS_PORTAL_OFF', 'The customer order portal is turned off');
      await this.requireCompany(tx, workspaceId, body.companyId);
      const token = randomToken();
      const row = tx.em.create(SlsPortalLinkRecord, {
        id: randomUUID(), workspaceId, companyId: body.companyId, tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + body.days * 86400000), createdBy: actor.userId, createdAt: new Date(), revokedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id, token, expiresAt: row.expiresAt, path: `/order/${token}` };
    });
  }

  async publicPortal(token: string) {
    return this.orm.read(async (tx) => {
      const link = await tx.em.findOne(SlsPortalLinkRecord, { where: { tokenHash: hashToken(token) } });
      if (!link || link.revokedAt || link.expiresAt.getTime() < Date.now()) throw new NotFoundError('Order portal');
      const [company] = await tx.sql.query<{ name: string }>(`SELECT name FROM crm_companies WHERE id = $1`, [link.companyId]);
      const orders = await tx.sql.query(
        `SELECT o.id, o.number, o.status, o.order_date::text AS "orderDate", o.requested_date::text AS "requestedDate",
                o.promised_date::text AS "promisedDate", o.total::float AS total, o.currency
           FROM sls_orders o WHERE o.company_id = $1 AND o.workspace_id = $2 AND o.status <> 'cancelled'
          ORDER BY o.created_at DESC LIMIT 40`,
        [link.companyId, link.workspaceId],
      );
      const invoices = await tx.sql.query(
        `SELECT invoice_number AS number, status, amount::float AS amount, amount_paid::float AS "amountPaid",
                (amount - amount_paid)::float AS outstanding, due_on::text AS "dueOn", currency
           FROM crm_invoices WHERE company_id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status <> 'void'
          ORDER BY issued_on DESC NULLS LAST LIMIT 40`,
        [link.companyId, link.workspaceId],
      );
      const deliveries = await tx.sql.query(
        `SELECT d.number, d.status, d.carrier, d.tracking_no AS "trackingNo", d.ship_date::text AS "shipDate",
                d.delivered_at AS "deliveredAt", d.proof_name AS "proofName", o.number AS "orderNumber"
           FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id
          WHERE o.company_id = $1 AND d.workspace_id = $2
          ORDER BY d.created_at DESC LIMIT 40`,
        [link.companyId, link.workspaceId],
      );
      return { customerName: company?.name ?? 'Customer', orders, invoices, deliveries };
    });
  }

  private async rankedCollections(tx: OrmTx, workspaceId: string) {
    return tx.sql.query(
      `SELECT v.id AS "invoiceId", v.invoice_number AS number, c.name AS "customerName", v.company_id AS "companyId",
              (v.amount - v.amount_paid)::float AS outstanding, v.due_on::text AS "dueOn",
              greatest(current_date - v.due_on, 0)::int AS "daysOverdue",
              ((v.amount - v.amount_paid) * greatest(current_date - v.due_on, 1))::float AS priority,
              CASE
                WHEN current_date - v.due_on >= 45 THEN 'Escalate to a final notice'
                WHEN current_date - v.due_on >= 21 THEN 'Call the customer and agree a promise date'
                WHEN current_date - v.due_on >= 7 THEN 'Send a firm reminder'
                ELSE 'Send a friendly reminder'
              END AS "nextAction",
              EXISTS (SELECT 1 FROM sls_collection_cases s WHERE s.invoice_id = v.id AND s.status <> 'closed') AS "hasCase"
         FROM crm_invoices v
         LEFT JOIN crm_companies c ON c.id = v.company_id
        WHERE v.workspace_id = $1 AND v.status = 'sent' AND v.deleted_at IS NULL AND v.due_on < current_date AND v.amount > v.amount_paid
        ORDER BY priority DESC
        LIMIT 40`,
      [workspaceId],
    );
  }

  private async ensureSettings(tx: OrmTx, scope: SupplyScope) {
    let row = await tx.em.findOne(SlsDeskSettingsRecord, { where: { workspaceId: scope.workspaceId } });
    if (!row) {
      row = tx.em.create(SlsDeskSettingsRecord, {
        workspaceId: scope.workspaceId, organizationId: scope.organizationId, approvalDiscountPct: '20', marginFloorPct: '10',
        portalEnabled: true, updatedBy: null, updatedAt: new Date(),
      });
      await tx.em.save(row);
    }
    return row;
  }

  private settingsView(row: SlsDeskSettingsRecord) {
    return { approvalDiscountPct: num(row.approvalDiscountPct), marginFloorPct: num(row.marginFloorPct), portalEnabled: row.portalEnabled };
  }

  private async loadContract(tx: OrmTx, workspaceId: string, id: string) {
    const row = await this.requireContract(tx, workspaceId, id);
    const lines = await tx.em.find(SlsContractLineRecord, { where: { contractId: id } });
    const names = await this.companyNames(tx, [row.companyId]);
    const items = lines.length
      ? await tx.sql.query<{ id: string; sku: string; name: string }>(`SELECT id, sku, name FROM scm_items WHERE id = ANY($1::uuid[])`, [lines.map((line) => line.itemId)])
      : [];
    const itemBy = new Map(items.map((item) => [item.id, item]));
    return {
      ...this.contractView(row, lines, names.get(row.companyId) ?? 'Customer'),
      lines: lines.map((line) => ({
        id: line.id, itemId: line.itemId, sku: itemBy.get(line.itemId)?.sku ?? null, itemName: itemBy.get(line.itemId)?.name ?? 'Item',
        quantity: num(line.quantity), releasedQty: num(line.releasedQty), remaining: num(line.quantity) - num(line.releasedQty),
        unitPrice: num(line.unitPrice), discountPct: num(line.discountPct),
      })),
    };
  }

  private contractView(row: SlsContractRecord, lines: SlsContractLineRecord[], customerName: string) {
    const committed = lines.reduce((sum, line) => sum + num(line.quantity) * num(line.unitPrice) * (1 - num(line.discountPct) / 100), 0);
    const released = lines.reduce((sum, line) => sum + num(line.releasedQty), 0);
    const quantity = lines.reduce((sum, line) => sum + num(line.quantity), 0);
    return {
      id: row.id, number: row.number, name: row.name, status: row.status, companyId: row.companyId, customerName,
      startsOn: row.startsOn, endsOn: row.endsOn, currency: row.currency, notes: row.notes,
      committed: money(committed), releasedQty: released, quantity,
    };
  }

  private promotionView(row: SlsPromotionRecord) {
    return {
      id: row.id, name: row.name, code: row.code, kind: row.kind, value: num(row.value), minQty: num(row.minQty), minAmount: num(row.minAmount),
      itemId: row.itemId, startsOn: row.startsOn, endsOn: row.endsOn, isActive: row.isActive,
    };
  }

  private caseView(row: SlsCollectionCaseRecord) {
    return {
      id: row.id, invoiceId: row.invoiceId, companyId: row.companyId, stage: row.stage, status: row.status,
      promisedOn: row.promisedOn, promisedAmount: row.promisedAmount == null ? null : num(row.promisedAmount),
      nextAction: row.nextAction, updatedAt: row.updatedAt,
    };
  }

  private shippingView(row: SlsShippingMethodRecord) {
    return { id: row.id, name: row.name, carrier: row.carrier, transitDays: row.transitDays, rate: num(row.rate), isActive: row.isActive };
  }

  private async requireContract(tx: OrmTx, workspaceId: string, id: string) {
    const row = await tx.em.findOne(SlsContractRecord, { where: { id, workspaceId, deletedAt: IsNull() } });
    if (!row) throw new NotFoundError('Contract', id);
    return row;
  }

  private async requireCompany(tx: OrmTx, workspaceId: string, companyId: string) {
    const [row] = await tx.sql.query<{ id: string }>(`SELECT id FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [companyId, workspaceId]);
    if (!row) throw new NotFoundError('Customer', companyId);
  }

  private async requireItems(tx: OrmTx, workspaceId: string, ids: string[]) {
    const rows = await tx.sql.query<{ id: string }>(`SELECT id FROM scm_items WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`, [workspaceId, ids]);
    if (rows.length !== new Set(ids).size) throw new ValidationError({ lines: 'One or more items are not in this workspace' });
  }

  private async requireDraft(tx: OrmTx, workspaceId: string, id: string) {
    const [row] = await tx.sql.query<{ status: string }>(`SELECT status FROM sls_orders WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Sales order', id);
    if (row.status !== 'draft') throw new ConflictError('SLS_ORDER_LOCKED', 'This action is only available on a draft order');
  }

  private async companyNames(tx: OrmTx, ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = await tx.sql.query<{ id: string; name: string }>(`SELECT id, name FROM crm_companies WHERE id = ANY($1::uuid[])`, [ids]);
    return new Map(rows.map((row) => [row.id, row.name]));
  }
}
