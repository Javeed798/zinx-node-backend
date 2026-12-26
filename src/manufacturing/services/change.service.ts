import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalEngine, ApprovalOutcome, ApprovalRequestRow } from '../../approvals/engine.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { loadSettings, type SupplyAccess, type SupplyScope } from '../../supply/access.js';
import { audit, contains, money, nextNumber, pageFrom, paged, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, MFG_APPROVAL_TYPES, MFG_PREFIXES, MFG_SLUGS as M, mfgAudit, mfgLink, mfgScope } from '../common.js';
import { CostModel, type EngineeringService, loadCostBoms } from './engineering.service.js';
import type { ProductionService } from './production.service.js';

export const ecoBody = z.object({
  fromBomId: z.string().uuid(),
  title: z.string().trim().min(3).max(200),
  reason: z.string().trim().max(5000).nullable().optional(),
  changeType: z.enum(['design', 'cost', 'supplier', 'quality', 'regulatory', 'other']).default('design'),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  effectiveDate: z.string().regex(ISO_DATE).nullable().optional(),
  updateOpenOrders: z.boolean().default(true),
});
export const ecoPatch = ecoBody.omit({ fromBomId: true }).partial();
export const ecoQuery = z.object({
  status: z.enum(['draft', 'pending_approval', 'approved', 'implemented', 'rejected', 'cancelled', 'open']).optional(),
  itemId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const implementBody = z.object({ force: z.boolean().default(false) });
export const rollupQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const applyCostBody = z.object({ itemIds: z.array(z.string().uuid()).min(1).max(500) });

type EcoRow = {
  id: string;
  number: string;
  title: string;
  status: string;
  itemId: string;
  fromBomId: string;
  toBomId: string;
  effectiveDate: string | null;
  updateOpenOrders: boolean;
  priority: string;
  changeType: string;
};

type BomLines = {
  id: string;
  itemId: string;
  outputQty: number;
  components: { itemId: string; sku: string; name: string; quantity: number; scrapPct: number }[];
  operations: { seq: number; name: string; workCenterId: string; workCenterCode: string; setupMinutes: number; runMinutes: number }[];
};

/** Component and routing differences between two versions of a BOM, per unit of output. */
export function diffBoms(from: BomLines, to: BomLines) {
  const perUnit = (q: number, bom: BomLines) => q / bom.outputQty;
  const a = new Map(from.components.map((c) => [c.itemId, c]));
  const b = new Map(to.components.map((c) => [c.itemId, c]));
  const components: { change: 'added' | 'removed' | 'changed'; itemId: string; sku: string; name: string; fromQty: number | null; toQty: number | null; fromScrap: number | null; toScrap: number | null }[] = [];
  for (const [id, c] of b) {
    const old = a.get(id);
    if (!old) components.push({ change: 'added', itemId: id, sku: c.sku, name: c.name, fromQty: null, toQty: perUnit(c.quantity, to), fromScrap: null, toScrap: c.scrapPct });
    else if (Math.abs(perUnit(old.quantity, from) - perUnit(c.quantity, to)) > 1e-9 || old.scrapPct !== c.scrapPct) {
      components.push({ change: 'changed', itemId: id, sku: c.sku, name: c.name, fromQty: perUnit(old.quantity, from), toQty: perUnit(c.quantity, to), fromScrap: old.scrapPct, toScrap: c.scrapPct });
    }
  }
  for (const [id, c] of a) if (!b.has(id)) components.push({ change: 'removed', itemId: id, sku: c.sku, name: c.name, fromQty: perUnit(c.quantity, from), toQty: null, fromScrap: c.scrapPct, toScrap: null });

  const key = (o: BomLines['operations'][number]) => `${o.name.toLowerCase()}|${o.workCenterId}`;
  const oa = new Map(from.operations.map((o) => [key(o), o]));
  const ob = new Map(to.operations.map((o) => [key(o), o]));
  const operations: { change: 'added' | 'removed' | 'changed'; name: string; workCenterCode: string; fromMinutes: number | null; toMinutes: number | null }[] = [];
  for (const [k, o] of ob) {
    const old = oa.get(k);
    const mins = (x: typeof o, bom: BomLines) => x.setupMinutes / bom.outputQty + x.runMinutes;
    if (!old) operations.push({ change: 'added', name: o.name, workCenterCode: o.workCenterCode, fromMinutes: null, toMinutes: mins(o, to) });
    else if (old.setupMinutes !== o.setupMinutes || old.runMinutes !== o.runMinutes || from.outputQty !== to.outputQty) {
      operations.push({ change: 'changed', name: o.name, workCenterCode: o.workCenterCode, fromMinutes: mins(old, from), toMinutes: mins(o, to) });
    }
  }
  for (const [k, o] of oa) if (!ob.has(k)) operations.push({ change: 'removed', name: o.name, workCenterCode: o.workCenterCode, fromMinutes: o.setupMinutes / from.outputQty + o.runMinutes, toMinutes: null });
  return { components, operations, outputQtyChanged: from.outputQty !== to.outputQty };
}

/** Engineering change orders (versioned BOM roll-out with approval), where-used and cost roll-up. */
export class ChangeService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly engineering: EngineeringService,
    private readonly production: ProductionService,
    private readonly approvals?: ApprovalEngine,
  ) {}

  private async bomLines(tx: SqlExecutor, bomId: string): Promise<BomLines> {
    const [head] = await tx.query<{ id: string; itemId: string; outputQty: number }>(
      `SELECT id, item_id AS "itemId", output_qty::float AS "outputQty" FROM mfg_boms WHERE id = $1`,
      [bomId],
    );
    if (!head) throw new NotFoundError('Bill of materials', bomId);
    const components = await tx.query<BomLines['components'][number]>(
      `SELECT c.item_id AS "itemId", i.sku, i.name, c.quantity::float AS quantity, c.scrap_pct::float AS "scrapPct"
         FROM mfg_bom_components c JOIN scm_items i ON i.id = c.item_id WHERE c.bom_id = $1 ORDER BY c.line_no`,
      [bomId],
    );
    const operations = await tx.query<BomLines['operations'][number]>(
      `SELECT o.seq, o.name, o.work_center_id AS "workCenterId", w.code AS "workCenterCode", o.setup_minutes::float AS "setupMinutes", o.run_minutes::float AS "runMinutes"
         FROM mfg_bom_operations o JOIN mfg_work_centers w ON w.id = o.work_center_id WHERE o.bom_id = $1 ORDER BY o.seq`,
      [bomId],
    );
    return { ...head, components, operations };
  }

  /** Diff, unit-cost delta, affected orders and parent assemblies of a change. */
  private async impact(tx: SqlExecutor, workspaceId: string, method: string, eco: Pick<EcoRow, 'fromBomId' | 'toBomId' | 'itemId'>) {
    const [from, to] = await Promise.all([this.bomLines(tx, eco.fromBomId), this.bomLines(tx, eco.toBomId)]);
    const model = await CostModel.load(tx, workspaceId, method);
    const costed = await loadCostBoms(tx, workspaceId, `b.id = ANY($2::uuid[])`, [[eco.fromBomId, eco.toBomId]]);
    const byId = new Map(costed.map((b) => [b.id, model.bomCost(b)]));
    const fromCost = byId.get(eco.fromBomId)?.unitCost ?? 0;
    const toCost = byId.get(eco.toBomId)?.unitCost ?? 0;
    const [orders] = await tx.query<{ drafts: number; open: number }>(
      `SELECT count(*) FILTER (WHERE status = 'draft')::int AS drafts, count(*) FILTER (WHERE status IN ('released','in_progress'))::int AS open
         FROM mfg_production_orders WHERE bom_id = $1`,
      [eco.fromBomId],
    );
    const parents = await tx.query<{ sku: string; name: string }>(
      `SELECT DISTINCT i.sku, i.name FROM mfg_bom_components c JOIN mfg_boms b ON b.id = c.bom_id AND b.status = 'active'
         JOIN scm_items i ON i.id = b.item_id WHERE c.item_id = $1 ORDER BY i.sku LIMIT 50`,
      [eco.itemId],
    );
    const [annual] = await tx.query<{ qty: number }>(
      `SELECT coalesce(sum(produced_qty), 0)::float AS qty FROM mfg_production_orders WHERE item_id = $1 AND completed_at > now() - interval '365 days'`,
      [eco.itemId],
    );
    return {
      diff: diffBoms(from, to),
      cost: { fromUnit: fromCost, toUnit: toCost, deltaUnit: Math.round((toCost - fromCost) * 10000) / 10000, annualQty: annual?.qty ?? 0, annualDelta: money((toCost - fromCost) * (annual?.qty ?? 0)) },
      orders: { drafts: orders?.drafts ?? 0, inProgress: orders?.open ?? 0 },
      parents,
    };
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof ecoQuery>) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['e.workspace_id = $1'];
      if (query.status === 'open') where.push(`e.status IN ('draft','pending_approval','approved')`);
      else if (query.status) where.push(`e.status = ${p.add(query.status)}`);
      if (query.itemId) where.push(`e.item_id = ${p.add(query.itemId)}`);
      if (query.q) where.push(`(e.number ILIKE ${p.add(contains(query.q))} OR e.title ILIKE ${p.add(contains(query.q))} OR i.sku ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM mfg_change_orders e JOIN scm_items i ON i.id = e.item_id WHERE ${clause}`, p.values);
      const items = await tx.query(
        `SELECT e.id, e.number, e.title, e.status, e.change_type AS "changeType", e.priority, e.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
                fb.version AS "fromVersion", tb.version AS "toVersion", e.from_bom_id AS "fromBomId", e.to_bom_id AS "toBomId", tb.status AS "toBomStatus",
                e.effective_date::text AS "effectiveDate", e.impact -> 'cost' ->> 'deltaUnit' AS "deltaUnit",
                e.created_at AS "createdAt", e.implemented_at AS "implementedAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
           FROM mfg_change_orders e JOIN scm_items i ON i.id = e.item_id JOIN mfg_boms fb ON fb.id = e.from_bom_id JOIN mfg_boms tb ON tb.id = e.to_bom_id
           LEFT JOIN core_users u ON u.id = e.created_by
          WHERE ${clause}
          ORDER BY (e.status IN ('implemented','rejected','cancelled')), e.created_at DESC
          LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(items.map((r) => ({ ...r, deltaUnit: r.deltaUnit === null || r.deltaUnit === undefined ? null : Number(r.deltaUnit) })), count?.total ?? 0, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      return this.load(tx, scope, id);
    });
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const [head] = await tx.query<EcoRow & Record<string, unknown>>(
      `SELECT e.id, e.number, e.title, e.reason, e.status, e.change_type AS "changeType", e.priority, e.item_id AS "itemId", i.sku AS "itemSku", i.name AS "itemName",
              e.from_bom_id AS "fromBomId", fb.number AS "fromBomNumber", fb.version AS "fromVersion",
              e.to_bom_id AS "toBomId", tb.number AS "toBomNumber", tb.version AS "toVersion", tb.status AS "toBomStatus",
              e.effective_date::text AS "effectiveDate", e.update_open_orders AS "updateOpenOrders", e.approval_request_id AS "approvalRequestId",
              e.impact AS "storedImpact", e.submitted_at AS "submittedAt", e.approved_at AS "approvedAt", e.implemented_at AS "implementedAt",
              e.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
         FROM mfg_change_orders e JOIN scm_items i ON i.id = e.item_id JOIN mfg_boms fb ON fb.id = e.from_bom_id JOIN mfg_boms tb ON tb.id = e.to_bom_id
         LEFT JOIN core_users u ON u.id = e.created_by
        WHERE e.id = $1 AND e.workspace_id = $2`,
      [id, scope.workspaceId],
    );
    if (!head) throw new NotFoundError('Engineering change order', id);
    const live = ['draft', 'pending_approval', 'approved'].includes(head.status);
    const impact = live ? await this.impact(tx, scope.workspaceId, scope.settings.valuationMethod, head) : head.storedImpact;
    return { ...head, storedImpact: undefined, impact, currency: scope.settings.baseCurrency };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof ecoBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      const [bom] = await tx.query<{ itemId: string; status: string; number: string }>(
        `SELECT item_id AS "itemId", status, number FROM mfg_boms WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [body.fromBomId, workspaceId],
      );
      if (!bom) throw new ValidationError({ fromBomId: 'Unknown BOM' });
      if (bom.status !== 'active') throw new ValidationError({ fromBomId: 'Changes start from an active BOM version' });
      const open = await tx.query<{ number: string }>(
        `SELECT number FROM mfg_change_orders WHERE from_bom_id = $1 AND status IN ('draft','pending_approval','approved') LIMIT 1`,
        [body.fromBomId],
      );
      if (open[0]) throw new ConflictError('MFG_ECO_OPEN', `${open[0].number} is already changing ${bom.number}`);
      const toBomId = await this.engineering.copyBomTx(tx, scope, body.fromBomId);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'mfg_eco', MFG_PREFIXES);
      await tx.query(
        `INSERT INTO mfg_change_orders (id, organization_id, workspace_id, number, title, reason, change_type, priority, item_id, from_bom_id, to_bom_id,
                                        effective_date, update_open_orders, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [id, scope.organizationId, workspaceId, number, body.title, body.reason ?? null, body.changeType, body.priority, bom.itemId, body.fromBomId, toBomId,
          body.effectiveDate ?? null, body.updateOpenOrders, scope.userId],
      );
      await tx.query(`UPDATE mfg_boms SET notes = concat_ws(E'\n', notes, $2::text), updated_at = now() WHERE id = $1`, [toBomId, `Draft for ${number}: ${body.title}`]);
      await mfgAudit(tx, scope, 'mfg_change_order', id, 'created', { fromBomId: body.fromBomId, toBomId }, number);
      return this.load(tx, scope, id);
    });
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<EcoRow> {
    const rows = await tx.query<EcoRow>(
      `SELECT id, number, title, status, item_id AS "itemId", from_bom_id AS "fromBomId", to_bom_id AS "toBomId", effective_date::text AS "effectiveDate",
              update_open_orders AS "updateOpenOrders", priority, change_type AS "changeType"
         FROM mfg_change_orders WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Engineering change order', id);
    return rows[0];
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof ecoPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      const eco = await this.lock(tx, workspaceId, id);
      if (eco.status !== 'draft' && !(eco.status === 'approved' && Object.keys(body).every((k) => k === 'effectiveDate'))) {
        throw new ConflictError('MFG_ECO_STATE', 'Only drafts can be edited (an approved change can still move its effective date)');
      }
      const p = new Params([id]);
      const sets = Object.entries({
        title: body.title, reason: body.reason, change_type: body.changeType, priority: body.priority, effective_date: body.effectiveDate,
        update_open_orders: body.updateOpenOrders,
      }).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${p.add(v)}`);
      if (sets.length) await tx.query(`UPDATE mfg_change_orders SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await mfgAudit(tx, scope, 'mfg_change_order', id, 'updated', body, eco.number);
      return this.load(tx, scope, id);
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      const eco = await this.lock(tx, workspaceId, id);
      if (eco.status !== 'draft') throw new ConflictError('MFG_ECO_STATE', `${eco.number} is ${eco.status.replace(/_/g, ' ')}`);
      const [toBom] = await tx.query<{ status: string }>(`SELECT status FROM mfg_boms WHERE id = $1`, [eco.toBomId]);
      if (toBom?.status !== 'draft') throw new ConflictError('MFG_ECO_BOM', 'The proposed BOM version is no longer a draft');
      const impact = await this.impact(tx, workspaceId, scope.settings.valuationMethod, eco);
      if (!impact.diff.components.length && !impact.diff.operations.length && !impact.diff.outputQtyChanged) {
        throw new ValidationError({ toBomId: 'The proposed version is identical to the current one; edit the draft BOM first' });
      }
      await tx.query(`UPDATE mfg_change_orders SET status = 'pending_approval', impact = $2, submitted_at = now(), updated_at = now() WHERE id = $1`, [id, JSON.stringify(impact)]);
      let status: 'pending_approval' | 'approved' = 'approved';
      if (this.approvals) {
        const result = await this.approvals.submit(tx, {
          organizationId: scope.organizationId, workspaceId, entityType: MFG_APPROVAL_TYPES.changeOrder, entityId: id, entityRef: eco.number,
          title: `${eco.number}: ${eco.title}`, amount: Math.abs(impact.cost.annualDelta), currency: scope.settings.baseCurrency,
          context: { changeType: eco.changeType, priority: eco.priority, deltaUnit: impact.cost.deltaUnit, openOrders: impact.orders.inProgress },
          requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: mfgLink(scope, `change-orders?open=${id}`),
        });
        if (result.status === 'pending') {
          status = 'pending_approval';
          await tx.query(`UPDATE mfg_change_orders SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
        }
      }
      if (status === 'approved') await this.approveTx(tx, scope, eco);
      await mfgAudit(tx, scope, 'mfg_change_order', id, 'submitted', { deltaUnit: impact.cost.deltaUnit }, eco.number);
      return this.load(tx, scope, id);
    });
  }

  /** Marks approved and implements straight away when the change is effective today or earlier. */
  private async approveTx(tx: SqlExecutor, scope: SupplyScope, eco: EcoRow) {
    await tx.query(`UPDATE mfg_change_orders SET status = 'approved', approved_at = now(), updated_at = now() WHERE id = $1`, [eco.id]);
    if (!eco.effectiveDate || eco.effectiveDate <= todayIso()) await this.implementTx(tx, scope, { ...eco, status: 'approved' });
  }

  readonly onDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const rows = await tx.query<EcoRow>(
      `SELECT id, number, title, status, item_id AS "itemId", from_bom_id AS "fromBomId", to_bom_id AS "toBomId", effective_date::text AS "effectiveDate",
              update_open_orders AS "updateOpenOrders", priority, change_type AS "changeType"
         FROM mfg_change_orders WHERE id = $1 FOR UPDATE`,
      [request.entityId],
    );
    const eco = rows[0];
    if (!eco || eco.status !== 'pending_approval') return;
    const scope = await this.systemScope(tx, request, actorId);
    if (outcome === 'approved') await this.approveTx(tx, scope, eco);
    else await tx.query(`UPDATE mfg_change_orders SET status = $2, updated_at = now() WHERE id = $1`, [eco.id, outcome === 'rejected' ? 'rejected' : 'draft']);
    await audit(tx, {
      organizationId: request.organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId },
      entity: 'mfg_change_order', entityId: eco.id, entityRef: eco.number, action: outcome, data: { comment },
    });
  };

  private async systemScope(tx: SqlExecutor, request: ApprovalRequestRow, actorId: string | null): Promise<SupplyScope> {
    const settings = await loadSettings(tx, request.workspaceId);
    const userId = actorId ?? request.requestedBy;
    return {
      userId, organizationId: request.organizationId, workspaceId: request.workspaceId, privileged: true,
      level: AccessLevel.ALL, isHr: true, selfEmployeeId: null,
      actor: { userId, organizationId: request.organizationId, workspaceId: request.workspaceId, roleIds: [], isSuper: false, isOrgAdmin: false, canInvite: false, sessionId: 'system' },
      levels: {}, settings, auditActor: { type: actorId ? 'user' : 'system', id: actorId },
    };
  }

  async implement(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof implementBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      const eco = await this.lock(tx, workspaceId, id);
      if (eco.status !== 'approved') throw new ConflictError('MFG_ECO_STATE', 'Only approved changes can be implemented');
      if (eco.effectiveDate && eco.effectiveDate > todayIso() && !body.force) {
        throw new ConflictError('MFG_ECO_NOT_EFFECTIVE', `${eco.number} takes effect on ${eco.effectiveDate}; implement early to override`);
      }
      await this.implementTx(tx, scope, eco);
      return this.load(tx, scope, id);
    });
  }

  /** Activates the new version as default, archives the old one, and moves draft orders across. */
  private async implementTx(tx: SqlExecutor, scope: SupplyScope, eco: EcoRow) {
    const impact = await this.impact(tx, scope.workspaceId, scope.settings.valuationMethod, eco);
    await this.engineering.activateBomTx(tx, scope, eco.toBomId, true);
    await this.engineering.archiveBomTx(tx, scope, eco.fromBomId);
    const moved = eco.updateOpenOrders ? await this.production.rebomDraftsTx(tx, scope, eco.fromBomId, eco.toBomId) : [];
    await tx.query(
      `UPDATE mfg_change_orders SET status = 'implemented', implemented_at = now(), implemented_by = $2, impact = $3, updated_at = now() WHERE id = $1`,
      [eco.id, scope.auditActor.id, JSON.stringify({ ...impact, movedOrders: moved })],
    );
    await mfgAudit(tx, scope, 'mfg_change_order', eco.id, 'implemented', { movedOrders: moved.length }, eco.number);
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.changeOrders);
      const eco = await this.lock(tx, workspaceId, id);
      if (!['draft', 'pending_approval', 'approved'].includes(eco.status)) throw new ConflictError('MFG_ECO_STATE', `${eco.number} is ${eco.status}`);
      if (eco.status === 'pending_approval' && this.approvals) await this.approvals.cancelFor(tx, MFG_APPROVAL_TYPES.changeOrder, id, scope.userId, 'Change order cancelled');
      await tx.query(`UPDATE mfg_change_orders SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      const unused = await tx.query(
        `SELECT 1 FROM mfg_boms b WHERE b.id = $1 AND b.status = 'draft' AND NOT EXISTS (SELECT 1 FROM mfg_production_orders o WHERE o.bom_id = b.id)`,
        [eco.toBomId],
      );
      if (unused.length) await tx.query(`UPDATE mfg_boms SET status = 'archived', updated_at = now() WHERE id = $1`, [eco.toBomId]);
      await mfgAudit(tx, scope, 'mfg_change_order', id, 'cancelled', {}, eco.number);
      return this.load(tx, scope, id);
    });
  }

  // ---- where-used & costing

  /** Every assembly that consumes the item, through any number of levels, plus open demand from orders. */
  async whereUsed(actor: Actor, workspaceId: string, itemId: string) {
    return this.sql.read(async (tx) => {
      await mfgScope(this.access, tx, actor, workspaceId, M.costing);
      const [item] = await tx.query(`SELECT id, sku, name FROM scm_items WHERE id = $1 AND workspace_id = $2`, [itemId, workspaceId]);
      if (!item) throw new NotFoundError('Item', itemId);
      const rows = await tx.query(
        `WITH RECURSIVE up AS (
           SELECT 1 AS level, c.item_id AS child_id, b.id AS bom_id, b.item_id AS parent_id, (c.quantity / b.output_qty)::numeric AS per_unit,
                  ARRAY[c.item_id, b.item_id] AS path
             FROM mfg_bom_components c JOIN mfg_boms b ON b.id = c.bom_id AND b.status <> 'archived'
            WHERE c.item_id = $1 AND b.workspace_id = $2
           UNION ALL
           SELECT up.level + 1, c.item_id, b.id, b.item_id, (up.per_unit * c.quantity / b.output_qty)::numeric, up.path || b.item_id
             FROM up JOIN mfg_bom_components c ON c.item_id = up.parent_id
             JOIN mfg_boms b ON b.id = c.bom_id AND b.is_default
            WHERE up.level < 10 AND NOT b.item_id = ANY(up.path)
         )
         SELECT up.level, up.bom_id AS "bomId", b.number AS "bomNumber", b.version, b.status, b.is_default AS "isDefault",
                up.parent_id AS "itemId", i.sku, i.name, up.per_unit::float AS "perUnit", ci.sku AS "childSku"
           FROM up JOIN mfg_boms b ON b.id = up.bom_id JOIN scm_items i ON i.id = up.parent_id JOIN scm_items ci ON ci.id = up.child_id
          ORDER BY up.level, i.sku, b.version DESC
          LIMIT 500`,
        [itemId, workspaceId],
      );
      const demand = await tx.query(
        `SELECT o.id, o.number, o.status, o.due_date::text AS "dueDate", (m.required_qty - m.issued_qty)::float AS remaining
           FROM mfg_order_materials m JOIN mfg_production_orders o ON o.id = m.order_id
          WHERE m.item_id = $1 AND o.workspace_id = $2 AND o.status IN ('draft','released','in_progress') AND m.required_qty > m.issued_qty
          ORDER BY o.due_date NULLS LAST LIMIT 100`,
        [itemId, workspaceId],
      );
      return { item, rows, demand };
    });
  }

  /** Rolled-up cost of every manufactured item next to its standard, average and last actual cost. */
  async rollup(actor: Actor, workspaceId: string, query: z.infer<typeof rollupQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.costing);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['b.workspace_id = $1', 'b.is_default'];
      if (query.q) where.push(`(i.sku ILIKE ${p.add(contains(query.q))} OR i.name ILIKE ${p.add(contains(query.q))})`);
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total FROM mfg_boms b JOIN scm_items i ON i.id = b.item_id WHERE ${clause}`, p.values);
      const items = await tx.query<{ itemId: string; bomId: string; standardCost: number; averageCost: number; actualUnit: number | null; valuationMethod: string | null; onHand: number }>(
        `SELECT i.id AS "itemId", i.sku, i.name, b.id AS "bomId", b.number AS "bomNumber", b.version,
                i.standard_cost::float AS "standardCost", i.average_cost::float AS "averageCost", i.valuation_method AS "valuationMethod",
                coalesce((SELECT sum(s.on_hand) FROM scm_stock_balances s WHERE s.item_id = i.id), 0)::float AS "onHand",
                (SELECT (sum(o.output_value) / nullif(sum(o.produced_qty), 0))::float FROM mfg_production_orders o
                  WHERE o.item_id = i.id AND o.status = 'completed' AND o.completed_at > now() - interval '180 days') AS "actualUnit"
           FROM mfg_boms b JOIN scm_items i ON i.id = b.item_id
          WHERE ${clause} ORDER BY i.sku LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const model = await CostModel.load(tx, workspaceId, scope.settings.valuationMethod);
      const boms = new Map((await loadCostBoms(tx, workspaceId, `b.id = ANY($2::uuid[])`, [items.map((i) => i.bomId)])).map((b) => [b.id, model.bomCost(b)]));
      const canSeeCost = this.access.canSeeCost(scope) || this.access.can(scope, M.costing, AccessLevel.READ);
      return {
        currency: scope.settings.baseCurrency,
        valuationMethod: scope.settings.valuationMethod,
        canApply: this.access.can(scope, M.costing, AccessLevel.UPDATE),
        ...paged(
          items.map((i) => {
            const c = boms.get(i.bomId);
            const rolled = c?.unitCost ?? 0;
            const standardLocked = (i.valuationMethod ?? scope.settings.valuationMethod) === 'standard' && i.onHand > 0;
            return {
              ...i,
              rolledUnit: canSeeCost ? rolled : null,
              materialCost: canSeeCost ? c?.materialCost ?? 0 : null,
              operationCost: canSeeCost ? c?.operationCost ?? 0 : null,
              varianceToStandard: canSeeCost ? Math.round((rolled - i.standardCost) * 10000) / 10000 : null,
              variancePct: canSeeCost && i.standardCost > 0 ? Math.round(((rolled - i.standardCost) / i.standardCost) * 1000) / 10 : null,
              standardLocked,
            };
          }),
          count?.total ?? 0,
          page,
        ),
      };
    });
  }

  /**
   * Writes rolled-up costs into item standard cost. Items valued at standard that still hold stock are
   * skipped: changing their standard without a revaluation would make the ledger value drift.
   */
  async applyStandardCost(actor: Actor, workspaceId: string, body: z.infer<typeof applyCostBody>) {
    return this.sql.run(async (tx) => {
      const scope = await mfgScope(this.access, tx, actor, workspaceId, M.costing);
      this.access.require(scope, M.costing, AccessLevel.UPDATE, 'Updating standard costs needs costing update access');
      const rows = await tx.query<{ itemId: string; sku: string; bomId: string; method: string | null; onHand: number; standardCost: number }>(
        `SELECT i.id AS "itemId", i.sku, b.id AS "bomId", i.valuation_method AS method, i.standard_cost::float AS "standardCost",
                coalesce((SELECT sum(s.on_hand) FROM scm_stock_balances s WHERE s.item_id = i.id), 0)::float AS "onHand"
           FROM scm_items i JOIN mfg_boms b ON b.item_id = i.id AND b.is_default
          WHERE i.id = ANY($1::uuid[]) AND i.workspace_id = $2 ORDER BY i.id FOR UPDATE OF i`,
        [body.itemIds, workspaceId],
      );
      const model = await CostModel.load(tx, workspaceId, scope.settings.valuationMethod);
      const boms = new Map((await loadCostBoms(tx, workspaceId, `b.id = ANY($2::uuid[])`, [rows.map((r) => r.bomId)])).map((b) => [b.id, model.bomCost(b).unitCost]));
      const updated: { itemId: string; sku: string; from: number; to: number }[] = [];
      const skipped: { itemId: string; sku: string; reason: string }[] = [];
      for (const r of rows) {
        const to = boms.get(r.bomId) ?? 0;
        if ((r.method ?? scope.settings.valuationMethod) === 'standard' && r.onHand > 0) {
          skipped.push({ itemId: r.itemId, sku: r.sku, reason: 'Valued at standard with stock on hand; revalue through an adjustment first' });
          continue;
        }
        if (to <= 0) {
          skipped.push({ itemId: r.itemId, sku: r.sku, reason: 'Rolled-up cost is zero' });
          continue;
        }
        await tx.query(`UPDATE scm_items SET standard_cost = $2, updated_at = now() WHERE id = $1`, [r.itemId, to]);
        await audit(tx, {
          organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, entity: 'item', entityId: r.itemId, entityRef: r.sku,
          action: 'standard_cost_rolled_up', data: { from: r.standardCost, to },
        });
        updated.push({ itemId: r.itemId, sku: r.sku, from: r.standardCost, to });
      }
      for (const id of body.itemIds) if (!rows.some((r) => r.itemId === id)) skipped.push({ itemId: id, sku: '?', reason: 'No default BOM in this workspace' });
      return { updated, skipped };
    });
  }
}
