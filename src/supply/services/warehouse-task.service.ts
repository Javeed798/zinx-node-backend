import { randomUUID } from 'node:crypto';

import { In, IsNull, type EntityManager } from 'typeorm';
import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { MemberRecord } from '../../persistence/member.record.js';
import { UserRecord } from '../../persistence/user.record.js';
import { ScmBinReplenishmentRuleRecord } from '../../persistence/scm-bin-replenishment-rule.record.js';
import { ScmWarehouseTaskRecord, type WarehouseTaskKind, type WarehouseTaskStatus } from '../../persistence/scm-warehouse-task.record.js';
import { ScmZoneOperatorRecord } from '../../persistence/scm-zone-operator.record.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { loadSettings, type SupplyScope } from '../access.js';
import { nextNumber, Params, qty, SUPPLY_SLUGS } from '../common.js';
import { auditOf, pageLink, type SupplyContext } from '../context.js';
import { ZONE_TREE } from '../zones.js';
import type { PutawayService } from './putaway.service.js';
import type { StockService } from './stock.service.js';

const S = SUPPLY_SLUGS;
const PICKS = 'sales.deliveries';
const LIVE: WarehouseTaskStatus[] = ['open', 'assigned', 'in_progress'];
const uuid = z.string().uuid();
const priority = z.coerce.number().int().min(1).max(4);
/** Bins that stock can be shelved in (not grouping nodes, bays or the quarantine cage). */
const NOT_STORABLE = ['zone', 'aisle', 'rack', 'receiving', 'quarantine', 'dispatch'];

export const taskListQuery = z.object({
  warehouseId: uuid.optional(),
  zoneId: z.union([uuid, z.literal('none')]).optional(),
  kind: z.enum(['putaway', 'replenish', 'move', 'cross_dock', 'pick']).optional(),
  status: z.enum(['live', 'open', 'assigned', 'in_progress', 'done', 'cancelled']).default('live'),
  assignee: z.union([uuid, z.enum(['me', 'unassigned'])]).optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});
export const summaryQuery = z.object({ warehouseId: uuid });
export const zonesQuery = z.object({ warehouseId: uuid });
export const operatorsQuery = z.object({ q: z.string().trim().max(80).optional() });
export const zoneOperatorsBody = z.object({ userIds: z.array(uuid).max(200) });
export const generateBody = z.object({
  warehouseId: uuid,
  kinds: z.array(z.enum(['putaway', 'replenish'])).min(1).default(['putaway', 'replenish']),
});
export const moveTaskBody = z.object({
  warehouseId: uuid,
  itemId: uuid,
  batchId: uuid.nullable().optional(),
  fromLocationId: uuid,
  toLocationId: uuid,
  quantity: z.coerce.number().positive(),
  priority: priority.default(3),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  assignTo: uuid.nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});
export const assignBody = z.object({ userId: uuid.nullable() });
export const completeBody = z.object({
  quantity: z.coerce.number().min(0),
  toLocationId: uuid.optional(),
  shortReason: z.string().trim().min(3).max(500).optional(),
});
export const cancelBody = z.object({ reason: z.string().trim().min(3).max(500) });
export const nextBody = z.object({ warehouseId: uuid });
export const binRuleQuery = z.object({ warehouseId: uuid.optional() });
export const binRuleBody = z
  .object({
    warehouseId: uuid,
    itemId: uuid,
    locationId: uuid,
    minQty: z.coerce.number().min(0),
    maxQty: z.coerce.number().positive(),
    priority: priority.default(2),
    isActive: z.boolean().default(true),
  })
  .refine((b) => b.maxQty > b.minQty, { message: 'Max must be above min', path: ['maxQty'] });
export const binRulePatch = z
  .object({ minQty: z.coerce.number().min(0), maxQty: z.coerce.number().positive(), priority, isActive: z.boolean() })
  .partial()
  .refine((b) => b.minQty === undefined || b.maxQty === undefined || b.maxQty > b.minQty, { message: 'Max must be above min', path: ['maxQty'] });

type Bin = { id: string; warehouseId: string; code: string; kind: string; isPickable: boolean; isActive: boolean };

/** Extra work a task kind does in the same transaction when its task is completed or cancelled. */
export type TaskSettler = {
  complete(tx: OrmTx, scope: SupplyScope, task: ScmWarehouseTaskRecord, moved: number, toLocationId: string | null): Promise<unknown>;
  cancel(tx: OrmTx, scope: SupplyScope, task: ScmWarehouseTaskRecord, reason: string): Promise<void>;
};
/** Runs before putaway generation for a warehouse (e.g. cross-docking claims bay stock first). */
export type BeforeGenerate = (tx: OrmTx, scope: SupplyScope, warehouseId: string) => Promise<void>;
export type NewTask = Pick<ScmWarehouseTaskRecord, 'kind' | 'priority' | 'itemId' | 'batchId' | 'fromLocationId' | 'toLocationId' | 'quantity' | 'sourceType' | 'sourceId' | 'sourceRef'>
  & Partial<Pick<ScmWarehouseTaskRecord, 'dueAt' | 'notes'>>;

/**
 * Warehouse work queue: putaway, pick-face replenishment and bin moves as claimable tasks, routed to zones.
 * A task never touches stock until it is completed, and completion posts through the stock ledger in the same
 * transaction. Sales wave picks are listed alongside (they live in `sls_pick_tasks` and are confirmed on the wave).
 */
export class WarehouseTaskService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly uow: OrmUnitOfWork,
    private readonly stock: StockService,
    private readonly putaway: PutawayService,
  ) {}

  private readonly settlers = new Map<WarehouseTaskKind, TaskSettler>();
  private readonly beforeGenerate: BeforeGenerate[] = [];

  useSettler(kind: WarehouseTaskKind, settler: TaskSettler) {
    this.settlers.set(kind, settler);
  }

  useBeforeGenerate(hook: BeforeGenerate) {
    this.beforeGenerate.push(hook);
  }

  /** Inserts a queued task (numbered, routed to its zone) in the caller's transaction. */
  async createTaskTx(tx: OrmTx, scope: SupplyScope, warehouseId: string, t: NewTask) {
    const zones = await this.zoneOf(tx.sql, scope.workspaceId, [t.fromLocationId, t.toLocationId].filter((x): x is string => !!x));
    const id = randomUUID();
    const number = await nextNumber(tx.sql, scope.organizationId, 'warehouse_task', scope.settings.prefixes);
    await tx.em.insert(ScmWarehouseTaskRecord, {
      ...t, id, number, organizationId: scope.organizationId, workspaceId: scope.workspaceId, warehouseId, status: 'open',
      zoneId: this.workZone(t.kind, t.fromLocationId, t.toLocationId, zones), doneQty: 0, createdBy: scope.userId,
    });
    return { id, number };
  }

  private async scope(sql: SqlExecutor, actor: Actor, workspaceId: string, minimum: number = AccessLevel.READ) {
    const scope = await this.ctx.access.scope(sql, actor, workspaceId, S.warehouseTasks, [PICKS]);
    this.ctx.access.require(scope, S.warehouseTasks, minimum, minimum > AccessLevel.READ ? 'You cannot work warehouse tasks' : 'You cannot view warehouse tasks');
    return scope;
  }

  private supervisor(scope: SupplyScope) {
    return this.ctx.access.can(scope, S.warehouseTasks, AccessLevel.UPDATE);
  }

  // --- reads ------------------------------------------------------------------------------

  list(actor: Actor, workspaceId: string, q: z.infer<typeof taskListQuery>) {
    return this.uow.read(async ({ sql }) => {
      const scope = await this.scope(sql, actor, workspaceId);
      const p = new Params([workspaceId]);
      const where: string[] = [];
      const live = q.status === 'live';
      if (live) where.push(`status IN ('open','assigned','in_progress')`);
      else where.push(`status = ${p.add(q.status)}`);
      if (q.warehouseId) where.push(`"warehouseId" = ${p.add(q.warehouseId)}`);
      if (q.zoneId === 'none') where.push(`"zoneId" IS NULL`);
      else if (q.zoneId) where.push(`"zoneId" = ${p.add(q.zoneId)}`);
      if (q.kind) where.push(`kind = ${p.add(q.kind)}`);
      if (q.assignee === 'me') where.push(`"assignedTo" = ${p.add(scope.userId)}`);
      else if (q.assignee === 'unassigned') where.push(`"assignedTo" IS NULL`);
      else if (q.assignee) where.push(`"assignedTo" = ${p.add(q.assignee)}`);
      if (q.q) {
        const t = p.add(`%${q.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
        where.push(`(number ILIKE ${t} OR sku ILIKE ${t} OR "itemName" ILIKE ${t} OR "fromCode" ILIKE ${t} OR "toCode" ILIKE ${t} OR "sourceRef" ILIKE ${t})`);
      }
      const withPicks = live && this.ctx.access.can(scope, PICKS, AccessLevel.READ);
      const limit = p.add(q.pageSize);
      const offset = p.add((q.page - 1) * q.pageSize);
      const rows = await sql.query<Record<string, unknown> & { total: number }>(
        `WITH RECURSIVE ${ZONE_TREE}, q AS (${this.queueSql(withPicks)})
         SELECT q.*, count(*) OVER ()::int AS total FROM q WHERE ${where.join(' AND ')}
          ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END, priority, "dueAt" NULLS LAST, "createdAt", number
          LIMIT ${limit} OFFSET ${offset}`,
        p.values,
      );
      const total = rows[0]?.total ?? 0;
      return { items: rows.map(({ total: _t, ...r }) => r), total, page: q.page, pageSize: q.pageSize, canSupervise: this.supervisor(scope), me: scope.userId };
    });
  }

  /** Queue read model: warehouse tasks, plus open wave picks when the reader can see deliveries. */
  private queueSql(withPicks: boolean) {
    const tasks = `
      SELECT t.id, 'task' AS source, t.number, t.kind, t.status, t.priority, t.warehouse_id AS "warehouseId", w.code AS "warehouseCode",
             t.zone_id AS "zoneId", z.full_code AS "zoneCode", z.name AS "zoneName", t.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom,
             t.batch_id AS "batchId", bt.batch_no AS "batchNo", t.from_location_id AS "fromLocationId", fl.full_code AS "fromCode",
             t.to_location_id AS "toLocationId", tl.full_code AS "toCode", t.quantity::float AS quantity, t.done_qty::float AS "doneQty",
             t.source_type AS "sourceType", t.source_ref AS "sourceRef", NULL::uuid AS "waveId",
             t.assigned_to AS "assignedTo", nullif(trim(concat_ws(' ', au.first_name, au.last_name)), '') AS "assigneeName",
             t.assigned_at AS "assignedAt", t.started_at AS "startedAt", t.completed_at AS "completedAt", t.due_at AS "dueAt",
             t.short_reason AS "shortReason", t.cancel_reason AS "cancelReason", t.notes, t.created_at AS "createdAt"
        FROM scm_warehouse_tasks t
        JOIN scm_warehouses w ON w.id = t.warehouse_id JOIN scm_items i ON i.id = t.item_id
        LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id LEFT JOIN scm_batches bt ON bt.id = t.batch_id
        LEFT JOIN scm_locations z ON z.id = t.zone_id LEFT JOIN scm_locations fl ON fl.id = t.from_location_id LEFT JOIN scm_locations tl ON tl.id = t.to_location_id
        LEFT JOIN core_users au ON au.id = t.assigned_to
       WHERE t.workspace_id = $1`;
    if (!withPicks) return tasks;
    return `${tasks}
      UNION ALL
      SELECT p.id, 'wave', wv.number, 'pick', CASE WHEN p.assigned_to IS NULL THEN 'open' ELSE 'assigned' END, 2, wv.warehouse_id, w.code,
             zt.zone, z.full_code, z.name, p.item_id, i.sku, i.name, u.code, p.batch_id, bt.batch_no, p.location_id, fl.full_code,
             NULL::uuid, NULL::text, p.quantity::float, 0::float, 'wave', d.number, wv.id,
             p.assigned_to, nullif(trim(concat_ws(' ', au.first_name, au.last_name)), ''), p.assigned_at, NULL::timestamptz, NULL::timestamptz,
             d.ship_date::timestamptz, NULL::text, NULL::text, NULL::text, p.created_at
        FROM sls_pick_tasks p
        JOIN sls_waves wv ON wv.id = p.wave_id AND wv.status IN ('released','picking')
        JOIN sls_deliveries d ON d.id = p.delivery_id
        JOIN scm_warehouses w ON w.id = wv.warehouse_id JOIN scm_items i ON i.id = p.item_id
        LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id LEFT JOIN scm_batches bt ON bt.id = p.batch_id
        LEFT JOIN zt ON zt.loc = p.location_id LEFT JOIN scm_locations z ON z.id = zt.zone LEFT JOIN scm_locations fl ON fl.id = p.location_id
        LEFT JOIN core_users au ON au.id = p.assigned_to
       WHERE p.workspace_id = $1 AND p.status = 'open'`;
  }

  get(actor: Actor, workspaceId: string, id: string) {
    return this.uow.read(async ({ sql }) => {
      await this.scope(sql, actor, workspaceId);
      return this.detail(sql, workspaceId, id);
    });
  }

  private async detail(sql: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await sql.query(`WITH RECURSIVE ${ZONE_TREE}, q AS (${this.queueSql(false)}) SELECT * FROM q WHERE id = $2`, [workspaceId, id]);
    if (!row) throw new NotFoundError('Warehouse task', id);
    return row;
  }

  /** Per-zone backlog and per-operator workload for one warehouse. */
  summary(actor: Actor, workspaceId: string, q: z.infer<typeof summaryQuery>) {
    return this.uow.read(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId);
      const withPicks = this.ctx.access.can(scope, PICKS, AccessLevel.READ);
      const zones = await sql.query(
        `WITH RECURSIVE ${ZONE_TREE}, q AS (${this.queueSql(withPicks)})
         SELECT q."zoneId", max(q."zoneCode") AS "zoneCode", max(q."zoneName") AS "zoneName",
                count(*) FILTER (WHERE q.status IN ('open','assigned','in_progress'))::int AS live,
                count(*) FILTER (WHERE q.status = 'open')::int AS unassigned,
                count(*) FILTER (WHERE q.status IN ('open','assigned','in_progress') AND q.priority = 1)::int AS urgent,
                count(*) FILTER (WHERE q.status IN ('open','assigned','in_progress') AND q."dueAt" < now())::int AS overdue,
                count(*) FILTER (WHERE q.kind = 'putaway' AND q.status IN ('open','assigned','in_progress'))::int AS putaway,
                count(*) FILTER (WHERE q.kind = 'replenish' AND q.status IN ('open','assigned','in_progress'))::int AS replenish,
                count(*) FILTER (WHERE q.kind = 'move' AND q.status IN ('open','assigned','in_progress'))::int AS move,
                count(*) FILTER (WHERE q.kind = 'pick')::int AS pick,
                count(*) FILTER (WHERE q.status = 'done' AND q."completedAt" >= date_trunc('day', now()))::int AS "doneToday"
           FROM q WHERE q."warehouseId" = $2 GROUP BY q."zoneId" ORDER BY max(q."zoneCode") NULLS LAST`,
        [workspaceId, q.warehouseId],
      );
      const operators = await sql.query(
        `SELECT t.assigned_to AS "userId", nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS name,
                count(*) FILTER (WHERE t.status IN ('assigned','in_progress'))::int AS live,
                count(*) FILTER (WHERE t.status = 'done' AND t.completed_at >= date_trunc('day', now()))::int AS "doneToday",
                round(avg(extract(epoch FROM (t.completed_at - coalesce(t.started_at, t.assigned_at))) / 60)
                  FILTER (WHERE t.status = 'done' AND t.completed_at >= now() - interval '7 days'))::int AS "avgMinutes"
           FROM scm_warehouse_tasks t JOIN core_users u ON u.id = t.assigned_to
          WHERE t.workspace_id = $1 AND t.warehouse_id = $2 AND (t.status IN ('assigned','in_progress') OR t.completed_at >= now() - interval '7 days')
          GROUP BY t.assigned_to, u.first_name, u.last_name ORDER BY live DESC, name`,
        [workspaceId, q.warehouseId],
      );
      const rules = await em.count(ScmBinReplenishmentRuleRecord, { where: { workspaceId, warehouseId: q.warehouseId, isActive: true } });
      const [receiving] = await sql.query<{ positions: number }>(
        `SELECT count(*)::int AS positions FROM scm_stock_balances b JOIN scm_locations l ON l.id = b.location_id AND l.kind = 'receiving'
          WHERE b.workspace_id = $1 AND b.warehouse_id = $2 AND b.on_hand - b.reserved > 0
            AND NOT EXISTS (SELECT 1 FROM scm_warehouse_tasks t WHERE t.kind = 'putaway' AND t.status IN ('open','assigned','in_progress')
                             AND t.item_id = b.item_id AND t.from_location_id = b.location_id AND t.batch_id IS NOT DISTINCT FROM b.batch_id)`,
        [workspaceId, q.warehouseId],
      );
      return { zones, operators, activeBinRules: rules, untaskedReceipts: receiving?.positions ?? 0 };
    });
  }

  // --- zones ------------------------------------------------------------------------------

  zones(actor: Actor, workspaceId: string, q: z.infer<typeof zonesQuery>) {
    return this.uow.read(async ({ em, sql }) => {
      await this.scope(sql, actor, workspaceId);
      const zones = await sql.query<{ id: string; code: string; name: string; bins: number }>(
        `WITH RECURSIVE ${ZONE_TREE}
         SELECT l.id, l.full_code AS code, l.name, (SELECT count(*) FROM zt WHERE zt.zone = l.id AND zt.loc <> l.id)::int AS bins
           FROM scm_locations l WHERE l.workspace_id = $1 AND l.warehouse_id = $2 AND l.kind = 'zone' AND l.deleted_at IS NULL AND l.is_active
          ORDER BY l.full_code`,
        [workspaceId, q.warehouseId],
      );
      const members = zones.length ? await em.find(ScmZoneOperatorRecord, { where: { workspaceId, zoneId: In(zones.map((z) => z.id)) } }) : [];
      const names = await this.userNames(sql, members.map((m) => m.userId));
      return {
        items: zones.map((z) => ({
          ...z,
          operators: members.filter((m) => m.zoneId === z.id).map((m) => ({ userId: m.userId, name: names.get(m.userId) ?? null })),
        })),
      };
    });
  }

  /** Workspace members who can be put on a zone or handed a task. */
  operators(actor: Actor, workspaceId: string, q: z.infer<typeof operatorsQuery>) {
    return this.uow.read(async ({ em, sql }) => {
      await this.scope(sql, actor, workspaceId);
      const query = em
        .createQueryBuilder(MemberRecord, 'm')
        .innerJoin(UserRecord, 'u', 'u.id = m.userId')
        .select(['m.userId AS "userId"', `trim(concat_ws(' ', u.firstName, u.lastName)) AS name`, 'u.email AS email'])
        .where('m.workspaceId = :workspaceId AND m.deletedAt IS NULL', { workspaceId })
        .orderBy('u.firstName')
        .addOrderBy('u.lastName')
        .limit(100);
      if (q.q) query.andWhere('(u.firstName ILIKE :t OR u.lastName ILIKE :t OR u.email ILIKE :t)', { t: `%${q.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` });
      return { items: await query.getRawMany<{ userId: string; name: string; email: string }>() };
    });
  }

  setZoneOperators(actor: Actor, workspaceId: string, zoneId: string, body: z.infer<typeof zoneOperatorsBody>) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.UPDATE);
      const [zone] = await sql.query<{ code: string }>(
        `SELECT full_code AS code FROM scm_locations WHERE id = $1 AND workspace_id = $2 AND kind = 'zone' AND deleted_at IS NULL`,
        [zoneId, workspaceId],
      );
      if (!zone) throw new NotFoundError('Zone', zoneId);
      const userIds = [...new Set(body.userIds)];
      if (userIds.length) {
        const ok = await sql.query<{ userId: string }>(
          `SELECT user_id AS "userId" FROM core_members WHERE workspace_id = $1 AND deleted_at IS NULL AND user_id = ANY($2::uuid[])`,
          [workspaceId, userIds],
        );
        const missing = userIds.filter((u) => !ok.some((o) => o.userId === u));
        if (missing.length) throw new ValidationError({ userIds: 'Every operator must be a member of this workspace' });
      }
      await em.delete(ScmZoneOperatorRecord, { zoneId, workspaceId });
      if (userIds.length) {
        await em.insert(ScmZoneOperatorRecord, userIds.map((userId) => ({ zoneId, userId, workspaceId, createdBy: scope.userId })));
      }
      await auditOf(sql, scope, 'warehouse_zone', zoneId, 'operators_set', { userIds }, zone.code);
      return { zoneId, userIds };
    });
  }

  // --- pick-face replenishment rules ----------------------------------------------------------

  binRules(actor: Actor, workspaceId: string, q: z.infer<typeof binRuleQuery>) {
    return this.uow.read(async ({ sql }) => {
      await this.scope(sql, actor, workspaceId);
      const items = await sql.query(
        `SELECT r.id, r.warehouse_id AS "warehouseId", w.code AS "warehouseCode", r.item_id AS "itemId", i.sku, i.name AS "itemName",
                r.location_id AS "locationId", l.full_code AS "locationCode", r.min_qty::float AS "minQty", r.max_qty::float AS "maxQty",
                r.priority, r.is_active AS "isActive", r.last_triggered_at AS "lastTriggeredAt",
                coalesce((SELECT sum(b.on_hand) FROM scm_stock_balances b WHERE b.location_id = r.location_id AND b.item_id = r.item_id), 0)::float AS "onHand",
                coalesce((SELECT sum(t.quantity - t.done_qty) FROM scm_warehouse_tasks t WHERE t.kind = 'replenish' AND t.to_location_id = r.location_id
                           AND t.item_id = r.item_id AND t.status IN ('open','assigned','in_progress')), 0)::float AS "inbound"
           FROM scm_bin_replenishment_rules r JOIN scm_warehouses w ON w.id = r.warehouse_id JOIN scm_items i ON i.id = r.item_id
           JOIN scm_locations l ON l.id = r.location_id
          WHERE r.workspace_id = $1 AND ($2::uuid IS NULL OR r.warehouse_id = $2)
          ORDER BY w.code, l.full_code, i.sku`,
        [workspaceId, q.warehouseId ?? null],
      );
      return { items };
    });
  }

  createBinRule(actor: Actor, workspaceId: string, body: z.infer<typeof binRuleBody>) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.UPDATE);
      const bin = await this.bin(sql, workspaceId, body.locationId);
      if (bin.warehouseId !== body.warehouseId) throw new ValidationError({ locationId: 'Choose a bin in this warehouse' });
      if (!this.storable(bin)) throw new ValidationError({ locationId: 'A pick face must be an active, pickable storage bin' });
      const item = await this.item(sql, workspaceId, body.itemId);
      if (await em.exists(ScmBinReplenishmentRuleRecord, { where: { locationId: body.locationId, itemId: body.itemId } })) {
        throw new ConflictError('BIN_RULE_EXISTS', `${item.sku} already has a replenishment rule for ${bin.code}`);
      }
      const id = randomUUID();
      await em.insert(ScmBinReplenishmentRuleRecord, {
        id, workspaceId, warehouseId: body.warehouseId, itemId: body.itemId, locationId: body.locationId,
        minQty: body.minQty, maxQty: body.maxQty, priority: body.priority, isActive: body.isActive, createdBy: scope.userId,
      });
      await auditOf(sql, scope, 'bin_replenishment_rule', id, 'created', body, `${item.sku} @ ${bin.code}`);
      return { id };
    });
  }

  updateBinRule(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof binRulePatch>) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.UPDATE);
      const rule = await em.findOne(ScmBinReplenishmentRuleRecord, { where: { id, workspaceId }, lock: { mode: 'pessimistic_write' } });
      if (!rule) throw new NotFoundError('Bin replenishment rule', id);
      const next = { ...rule, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) };
      if (next.maxQty <= next.minQty) throw new ValidationError({ maxQty: 'Max must be above min' });
      await em.update(ScmBinReplenishmentRuleRecord, { id }, { minQty: next.minQty, maxQty: next.maxQty, priority: next.priority, isActive: next.isActive, updatedAt: new Date() });
      await auditOf(sql, scope, 'bin_replenishment_rule', id, 'updated', body);
      return { id };
    });
  }

  removeBinRule(actor: Actor, workspaceId: string, id: string) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.UPDATE);
      const result = await em.delete(ScmBinReplenishmentRuleRecord, { id, workspaceId });
      if (!result.affected) throw new NotFoundError('Bin replenishment rule', id);
      await auditOf(sql, scope, 'bin_replenishment_rule', id, 'deleted');
      return { ok: true };
    });
  }

  // --- generation ------------------------------------------------------------------------------

  /**
   * Raises putaway tasks for stock sitting in receiving bays (destination from the putaway rules) and
   * replenishment tasks for pick faces at or below their minimum. Safe to re-run: positions that already have
   * a live task are skipped, and a per-warehouse lock serialises concurrent runs.
   */
  generate(actor: Actor, workspaceId: string, body: z.infer<typeof generateBody>) {
    return this.uow.run(async (tx) => {
      const scope = await this.scope(tx.sql, actor, workspaceId, AccessLevel.UPDATE);
      await this.warehouse(tx.sql, workspaceId, body.warehouseId);
      return this.generateTx(tx, scope, body);
    });
  }

  async generateTx(tx: OrmTx, scope: SupplyScope, body: z.infer<typeof generateBody>) {
    const { em, sql } = tx;
    const workspaceId = scope.workspaceId;
    await sql.query(`SELECT pg_advisory_xact_lock(hashtext('scm_warehouse_tasks'), hashtext($1))`, [body.warehouseId]);
    const created: { id: string; number: string; kind: WarehouseTaskKind; sku: string; quantity: number; from: string | null; to: string | null }[] = [];
    const skipped: { sku: string; reason: string }[] = [];
    const plan: Pick<ScmWarehouseTaskRecord, 'kind' | 'priority' | 'itemId' | 'batchId' | 'fromLocationId' | 'toLocationId' | 'quantity' | 'sourceType' | 'sourceId' | 'sourceRef'>[] = [];
    const codes = new Map<string, string>();

    if (body.kinds.includes('putaway')) {
      for (const hook of this.beforeGenerate) await hook(tx, scope, body.warehouseId);
      // Bay stock already promised to another live task (e.g. a cross-dock) is not put away.
      const bays = await sql.query<{ itemId: string; sku: string; batchId: string | null; locationId: string; code: string; quantity: number; grnId: string | null; grnNumber: string | null }>(
        `SELECT * FROM (
           SELECT b.item_id AS "itemId", i.sku, b.batch_id AS "batchId", b.location_id AS "locationId", l.full_code AS code,
                  (b.on_hand - b.reserved - coalesce((SELECT sum(t.quantity - t.done_qty) FROM scm_warehouse_tasks t
                     WHERE t.status IN ('open','assigned','in_progress') AND t.item_id = b.item_id AND t.from_location_id = b.location_id
                       AND t.batch_id IS NOT DISTINCT FROM b.batch_id), 0))::float AS quantity,
                  g.id AS "grnId", g.number AS "grnNumber", b.last_movement_at
             FROM scm_stock_balances b JOIN scm_locations l ON l.id = b.location_id AND l.kind = 'receiving' JOIN scm_items i ON i.id = b.item_id
             LEFT JOIN LATERAL (SELECT r.id, r.number FROM scm_grn_lines gl JOIN scm_goods_receipts r ON r.id = gl.grn_id
                                 WHERE gl.item_id = b.item_id AND r.warehouse_id = b.warehouse_id AND r.status <> 'cancelled'
                                 ORDER BY r.received_at DESC NULLS LAST LIMIT 1) g ON true
            WHERE b.workspace_id = $1 AND b.warehouse_id = $2 AND b.on_hand - b.reserved > 0
              AND NOT EXISTS (SELECT 1 FROM scm_warehouse_tasks t WHERE t.kind = 'putaway' AND t.status IN ('open','assigned','in_progress')
                               AND t.item_id = b.item_id AND t.from_location_id = b.location_id AND t.batch_id IS NOT DISTINCT FROM b.batch_id)
         ) x WHERE x.quantity > 0
         ORDER BY x.last_movement_at`,
        [workspaceId, body.warehouseId],
      );
      for (const bay of bays) {
        const suggestion = await this.putaway.suggestTx(sql, workspaceId, body.warehouseId, bay.itemId, bay.quantity);
        const to = [suggestion.recommended, ...suggestion.candidates].find((c) => c && c.locationId !== bay.locationId && c.kind !== 'receiving') ?? null;
        if (!to) skipped.push({ sku: bay.sku, reason: `No bin suggested for ${bay.code}; the operator chooses one on completion` });
        codes.set(bay.locationId, bay.code);
        if (to) codes.set(to.locationId, to.code);
        plan.push({
          kind: 'putaway', priority: 2, itemId: bay.itemId, batchId: bay.batchId, fromLocationId: bay.locationId, toLocationId: to?.locationId ?? null,
          quantity: qty(bay.quantity), sourceType: 'receipt', sourceId: bay.grnId, sourceRef: bay.grnNumber,
        });
      }
    }

    if (body.kinds.includes('replenish')) {
      const rules = await em.find(ScmBinReplenishmentRuleRecord, { where: { workspaceId, warehouseId: body.warehouseId, isActive: true }, order: { priority: 'ASC' } });
      for (const rule of rules) {
        const [pos] = await sql.query<{ sku: string; code: string; onHand: number; inbound: number }>(
          `SELECT i.sku, l.full_code AS code,
                  coalesce((SELECT sum(b.on_hand) FROM scm_stock_balances b WHERE b.location_id = $1 AND b.item_id = $2), 0)::float AS "onHand",
                  coalesce((SELECT sum(t.quantity - t.done_qty) FROM scm_warehouse_tasks t WHERE t.kind = 'replenish' AND t.to_location_id = $1 AND t.item_id = $2
                             AND t.status IN ('open','assigned','in_progress')), 0)::float AS inbound
             FROM scm_items i, scm_locations l WHERE i.id = $2 AND l.id = $1`,
          [rule.locationId, rule.itemId],
        );
        if (!pos || pos.onHand + pos.inbound > rule.minQty) continue;
        let need = qty(rule.maxQty - pos.onHand - pos.inbound);
        // Reserve stock first-expiry-first, then the fullest bin, never from bays, quarantine or another pick face of the item.
        const sources = await sql.query<{ locationId: string; code: string; batchId: string | null; available: number }>(
          `SELECT b.location_id AS "locationId", l.full_code AS code, b.batch_id AS "batchId", (b.on_hand - b.reserved)::float AS available
             FROM scm_stock_balances b JOIN scm_locations l ON l.id = b.location_id LEFT JOIN scm_batches bt ON bt.id = b.batch_id
            WHERE b.warehouse_id = $1 AND b.item_id = $2 AND b.location_id <> $3 AND b.on_hand - b.reserved > 0
              AND l.is_active AND l.kind NOT IN ('receiving','quarantine','dispatch')
              AND NOT EXISTS (SELECT 1 FROM scm_bin_replenishment_rules r WHERE r.location_id = b.location_id AND r.item_id = b.item_id AND r.is_active)
              AND NOT EXISTS (SELECT 1 FROM scm_warehouse_tasks t WHERE t.status IN ('open','assigned','in_progress') AND t.item_id = b.item_id
                               AND t.from_location_id = b.location_id AND t.batch_id IS NOT DISTINCT FROM b.batch_id)
            ORDER BY bt.expiry_date NULLS LAST, b.on_hand DESC, l.full_code`,
          [body.warehouseId, rule.itemId, rule.locationId],
        );
        if (!sources.length) {
          skipped.push({ sku: pos.sku, reason: `${pos.code} is at ${pos.onHand} (min ${rule.minQty}) but no reserve stock is free` });
          continue;
        }
        codes.set(rule.locationId, pos.code);
        for (const s of sources) {
          if (need <= 0) break;
          const take = qty(Math.min(need, s.available));
          codes.set(s.locationId, s.code);
          plan.push({
            kind: 'replenish', priority: pos.onHand <= 0 ? 1 : rule.priority, itemId: rule.itemId, batchId: s.batchId, fromLocationId: s.locationId,
            toLocationId: rule.locationId, quantity: take, sourceType: 'bin_rule', sourceId: rule.id, sourceRef: `${pos.code} min ${rule.minQty} / max ${rule.maxQty}`,
          });
          need = qty(need - take);
        }
        if (need > 0) skipped.push({ sku: pos.sku, reason: `${pos.code} topped up short by ${need}: not enough reserve stock` });
        await em.update(ScmBinReplenishmentRuleRecord, { id: rule.id }, { lastTriggeredAt: new Date() });
      }
    }

    if (plan.length) {
      const zones = await this.zoneOf(sql, workspaceId, plan.flatMap((t) => [t.fromLocationId, t.toLocationId]).filter((x): x is string => !!x));
      const skus = await this.skus(sql, plan.map((t) => t.itemId));
      for (const t of plan) {
        const id = randomUUID();
        const number = await nextNumber(sql, scope.organizationId, 'warehouse_task', scope.settings.prefixes);
        await em.insert(ScmWarehouseTaskRecord, {
          ...t, id, number, organizationId: scope.organizationId, workspaceId, warehouseId: body.warehouseId, status: 'open',
          zoneId: this.workZone(t.kind, t.fromLocationId, t.toLocationId, zones), doneQty: 0, createdBy: scope.userId,
        });
        created.push({ id, number, kind: t.kind, sku: skus.get(t.itemId) ?? '', quantity: t.quantity, from: t.fromLocationId ? codes.get(t.fromLocationId) ?? null : null, to: t.toLocationId ? codes.get(t.toLocationId) ?? null : null });
      }
      await auditOf(sql, scope, 'warehouse_task', null, 'generated', { warehouseId: body.warehouseId, kinds: body.kinds, created: created.length });
      await this.notifyZones(sql, em, scope, body.warehouseId, created.length);
    }
    return { created, skipped };
  }

  /** Scheduled run: every warehouse with pick-face rules or stock in a receiving bay, as the system actor. */
  async scheduledTick(workspaceId: string): Promise<{ tasks: number }> {
    return this.uow.run(async (tx) => {
      const warehouses = await tx.sql.query<{ id: string; organizationId: string }>(
        `SELECT DISTINCT w.id, w.organization_id AS "organizationId" FROM scm_warehouses w
          WHERE w.workspace_id = $1 AND w.deleted_at IS NULL
            AND (EXISTS (SELECT 1 FROM scm_bin_replenishment_rules r WHERE r.warehouse_id = w.id AND r.is_active)
              OR EXISTS (SELECT 1 FROM scm_stock_balances b JOIN scm_locations l ON l.id = b.location_id AND l.kind = 'receiving'
                          WHERE b.warehouse_id = w.id AND b.on_hand - b.reserved > 0))`,
        [workspaceId],
      );
      if (!warehouses.length) return { tasks: 0 };
      const scope = {
        workspaceId, organizationId: warehouses[0]!.organizationId, userId: null, settings: await loadSettings(tx.sql, workspaceId),
        auditActor: { type: 'system', id: null },
      } as unknown as SupplyScope;
      let tasks = 0;
      for (const w of warehouses) tasks += (await this.generateTx(tx, scope, { warehouseId: w.id, kinds: ['putaway', 'replenish'] })).created.length;
      return { tasks };
    });
  }

  // --- manual tasks and the task lifecycle ------------------------------------------------------

  createMove(actor: Actor, workspaceId: string, body: z.infer<typeof moveTaskBody>) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.UPDATE);
      await this.warehouse(sql, workspaceId, body.warehouseId);
      const [from, to] = [await this.bin(sql, workspaceId, body.fromLocationId), await this.bin(sql, workspaceId, body.toLocationId)];
      if (from.warehouseId !== body.warehouseId || to.warehouseId !== body.warehouseId) throw new ValidationError({ toLocationId: 'Both bins must be in this warehouse' });
      if (from.id === to.id) throw new ValidationError({ toLocationId: 'Choose a different bin' });
      if (!this.storable(to) && to.kind !== 'dispatch') throw new ValidationError({ toLocationId: `${to.code} cannot hold stock` });
      const item = await this.item(sql, workspaceId, body.itemId);
      if (item.trackBatch && !body.batchId) throw new ValidationError({ batchId: `${item.sku} is batch tracked; choose the batch` });
      const free = await this.free(sql, body.itemId, from.id, body.batchId ?? null);
      if (free < body.quantity) throw new ValidationError({ quantity: `${from.code} has ${free} of ${item.sku} free to move` });
      if (body.assignTo) await this.requireMember(sql, workspaceId, body.assignTo);
      const zones = await this.zoneOf(sql, workspaceId, [from.id, to.id]);
      const id = randomUUID();
      const number = await nextNumber(sql, scope.organizationId, 'warehouse_task', scope.settings.prefixes);
      await em.insert(ScmWarehouseTaskRecord, {
        id, number, organizationId: scope.organizationId, workspaceId, warehouseId: body.warehouseId, zoneId: this.workZone('move', from.id, to.id, zones),
        kind: 'move', status: body.assignTo ? 'assigned' : 'open', priority: body.priority, itemId: body.itemId, batchId: body.batchId ?? null,
        fromLocationId: from.id, toLocationId: to.id, quantity: qty(body.quantity), doneQty: 0, sourceType: 'manual',
        assignedTo: body.assignTo ?? null, assignedAt: body.assignTo ? new Date() : null, dueAt: body.dueAt ? new Date(body.dueAt) : null,
        notes: body.notes ?? null, createdBy: scope.userId,
      });
      await auditOf(sql, scope, 'warehouse_task', id, 'created', body, number);
      if (body.assignTo && body.assignTo !== scope.userId) await this.notifyAssignee(sql, scope, body.assignTo, number, item.sku);
      return this.detail(sql, workspaceId, id);
    });
  }

  claim(actor: Actor, workspaceId: string, id: string) {
    return this.mutate(actor, workspaceId, id, AccessLevel.WRITE, async ({ task, scope, em, sql }) => {
      if (task.assignedTo && task.assignedTo !== scope.userId) throw new ConflictError('TASK_TAKEN', `${task.number} is already assigned to someone else`);
      if (task.assignedTo === scope.userId) return;
      await this.requireZone(em, scope, task);
      await em.update(ScmWarehouseTaskRecord, { id }, { status: 'assigned', assignedTo: scope.userId, assignedAt: new Date(), updatedAt: new Date() });
      await auditOf(sql, scope, 'warehouse_task', id, 'claimed', {}, task.number);
    });
  }

  release(actor: Actor, workspaceId: string, id: string) {
    return this.mutate(actor, workspaceId, id, AccessLevel.WRITE, async ({ task, scope, em, sql }) => {
      if (!task.assignedTo) return;
      if (task.assignedTo !== scope.userId && !this.supervisor(scope)) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'Only the assignee or a supervisor can release this task');
      await em.update(ScmWarehouseTaskRecord, { id }, { status: 'open', assignedTo: null, assignedAt: null, startedAt: null, updatedAt: new Date() });
      await auditOf(sql, scope, 'warehouse_task', id, 'released', { from: task.assignedTo }, task.number);
    });
  }

  assign(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof assignBody>) {
    return this.mutate(actor, workspaceId, id, AccessLevel.UPDATE, async ({ task, scope, em, sql }) => {
      if (task.status === 'in_progress' && body.userId !== task.assignedTo) throw new ConflictError('TASK_IN_PROGRESS', `${task.number} is being worked; release it first`);
      if (body.userId) await this.requireMember(sql, workspaceId, body.userId);
      await em.update(ScmWarehouseTaskRecord, { id }, {
        status: body.userId ? 'assigned' : 'open', assignedTo: body.userId, assignedAt: body.userId ? new Date() : null, updatedAt: new Date(),
      });
      await auditOf(sql, scope, 'warehouse_task', id, 'assigned', { to: body.userId, from: task.assignedTo }, task.number);
      if (body.userId && body.userId !== scope.userId) {
        const [item] = await sql.query<{ sku: string }>(`SELECT sku FROM scm_items WHERE id = $1`, [task.itemId]);
        await this.notifyAssignee(sql, scope, body.userId, task.number, item?.sku ?? '');
      }
    });
  }

  start(actor: Actor, workspaceId: string, id: string) {
    return this.mutate(actor, workspaceId, id, AccessLevel.WRITE, async ({ task, scope, em, sql }) => {
      this.requireHolder(scope, task, true);
      if (!task.assignedTo) await this.requireZone(em, scope, task);
      if (task.status === 'in_progress') return;
      await em.update(ScmWarehouseTaskRecord, { id }, {
        status: 'in_progress', assignedTo: task.assignedTo ?? scope.userId, assignedAt: task.assignedAt ?? new Date(), startedAt: new Date(), updatedAt: new Date(),
      });
      await auditOf(sql, scope, 'warehouse_task', id, 'started', {}, task.number);
    });
  }

  /**
   * Confirms the move: posts the bin-to-bin movement for what was actually moved (possibly to a different bin
   * than planned). Moving less than planned needs a reason and closes the task; nothing is left half-open.
   */
  complete(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof completeBody>) {
    return this.mutate(actor, workspaceId, id, AccessLevel.WRITE, async ({ task, scope, em, sql }) => {
      this.requireHolder(scope, task, true);
      if (!task.assignedTo) await this.requireZone(em, scope, task);
      const remaining = qty(task.quantity - task.doneQty);
      if (body.quantity > remaining) throw new ValidationError({ quantity: `Only ${remaining} left on ${task.number}` });
      const short = body.quantity < remaining;
      if (short && !body.shortReason) throw new ValidationError({ shortReason: 'Say why less than planned was moved' });
      const toId = body.toLocationId ?? task.toLocationId;
      if (body.quantity > 0) {
        if (!toId) throw new ValidationError({ toLocationId: 'Choose the bin the stock went to' });
        const to = await this.bin(sql, workspaceId, toId);
        if (to.warehouseId !== task.warehouseId) throw new ValidationError({ toLocationId: 'Choose a bin in this warehouse' });
        if (to.id === task.fromLocationId) throw new ValidationError({ toLocationId: 'Choose a different bin' });
        if (!this.storable(to) && !(task.kind === 'move' && to.kind === 'dispatch')) throw new ValidationError({ toLocationId: `${to.code} cannot hold stock` });
        await this.stock.putawayTx(
          sql, scope,
          { itemId: task.itemId, warehouseId: task.warehouseId, fromLocationId: task.fromLocationId, toLocationId: to.id, batchId: task.batchId, quantity: body.quantity, reason: `${task.number}: ${task.kind}` },
          { serveWaiting: task.kind === 'putaway', sourceType: 'warehouse_task', sourceId: task.id },
        );
      }
      await this.settlers.get(task.kind)?.complete({ em, sql }, scope, task, body.quantity, body.quantity > 0 ? toId ?? null : null);
      await em.update(ScmWarehouseTaskRecord, { id }, {
        status: 'done', doneQty: qty(task.doneQty + body.quantity), toLocationId: toId ?? task.toLocationId, shortReason: short ? body.shortReason! : null,
        assignedTo: task.assignedTo ?? scope.userId, assignedAt: task.assignedAt ?? new Date(), startedAt: task.startedAt ?? new Date(),
        completedAt: new Date(), completedBy: scope.userId, updatedAt: new Date(),
      });
      await auditOf(sql, scope, 'warehouse_task', id, short ? 'completed_short' : 'completed', { quantity: body.quantity, toLocationId: toId, shortReason: body.shortReason }, task.number);
    });
  }

  cancel(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof cancelBody>) {
    return this.mutate(actor, workspaceId, id, AccessLevel.UPDATE, async ({ task, scope, em, sql }) => {
      await em.update(ScmWarehouseTaskRecord, { id }, { status: 'cancelled', cancelledAt: new Date(), cancelReason: body.reason, updatedAt: new Date() });
      await this.settlers.get(task.kind)?.cancel({ em, sql }, scope, task, body.reason);
      await auditOf(sql, scope, 'warehouse_task', id, 'cancelled', body, task.number);
    });
  }

  /**
   * Hands the operator their next task: anything they already hold first, then the most urgent open task in their
   * zones (the whole warehouse if they have none). Concurrent operators never get the same task (SKIP LOCKED).
   */
  next(actor: Actor, workspaceId: string, body: z.infer<typeof nextBody>) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, AccessLevel.WRITE);
      const mine = await em.findOne(ScmWarehouseTaskRecord, {
        where: { workspaceId, warehouseId: body.warehouseId, assignedTo: scope.userId, status: In(['assigned', 'in_progress']) },
        order: { status: 'DESC', priority: 'ASC', createdAt: 'ASC' },
      });
      if (mine) return { task: await this.detail(sql, workspaceId, mine.id), claimed: false };
      const zones = (await em.find(ScmZoneOperatorRecord, { where: { workspaceId, userId: scope.userId! } })).map((z) => z.zoneId);
      const task = await em.findOne(ScmWarehouseTaskRecord, {
        where: { workspaceId, warehouseId: body.warehouseId, status: 'open', assignedTo: IsNull(), ...(zones.length ? { zoneId: In(zones) } : {}) },
        order: { priority: 'ASC', dueAt: { direction: 'ASC', nulls: 'LAST' }, createdAt: 'ASC' },
        lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
      });
      if (!task) return { task: null, claimed: false };
      await em.update(ScmWarehouseTaskRecord, { id: task.id }, { status: 'assigned', assignedTo: scope.userId, assignedAt: new Date(), updatedAt: new Date() });
      await auditOf(sql, scope, 'warehouse_task', task.id, 'claimed', { via: 'next' }, task.number);
      return { task: await this.detail(sql, workspaceId, task.id), claimed: true };
    });
  }

  // --- helpers ---------------------------------------------------------------------------------

  private mutate(
    actor: Actor, workspaceId: string, id: string, minimum: number,
    work: (c: { task: ScmWarehouseTaskRecord; scope: SupplyScope; em: EntityManager; sql: SqlExecutor }) => Promise<void>,
  ) {
    return this.uow.run(async ({ em, sql }) => {
      const scope = await this.scope(sql, actor, workspaceId, minimum);
      const task = await em.findOne(ScmWarehouseTaskRecord, { where: { id, workspaceId }, lock: { mode: 'pessimistic_write' } });
      if (!task) throw new NotFoundError('Warehouse task', id);
      if (!LIVE.includes(task.status)) throw new ConflictError('TASK_CLOSED', `${task.number} is already ${task.status === 'done' ? 'done' : 'cancelled'}`);
      await work({ task, scope, em, sql });
      return this.detail(sql, workspaceId, id);
    });
  }

  /** Someone else's task can only be worked by a supervisor. */
  private requireHolder(scope: SupplyScope, task: ScmWarehouseTaskRecord, allowUnassigned: boolean) {
    if (!task.assignedTo && allowUnassigned) return;
    if (task.assignedTo !== scope.userId && !this.supervisor(scope)) throw new AuthorizationError('SUPPLY_FORBIDDEN', `${task.number} is assigned to someone else`);
  }

  /** Operators with zone assignments only take work in those zones; supervisors and zone-less operators take anything. */
  private async requireZone(em: EntityManager, scope: SupplyScope, task: ScmWarehouseTaskRecord) {
    if (this.supervisor(scope) || !scope.userId) return;
    const zones = await em.find(ScmZoneOperatorRecord, { where: { workspaceId: scope.workspaceId, userId: scope.userId } });
    if (zones.length && !zones.some((z) => z.zoneId === task.zoneId)) {
      throw new AuthorizationError('TASK_OUTSIDE_ZONE', `${task.number} is outside your zones`);
    }
  }

  /** Putaway is worked where the stock goes; replenishment and moves where it is picked up. */
  private workZone(kind: WarehouseTaskKind, from: string | null, to: string | null, zones: Map<string, string>) {
    const primary = kind === 'putaway' ? to : from;
    const fallback = kind === 'putaway' ? from : to;
    return (primary ? zones.get(primary) : undefined) ?? (fallback ? zones.get(fallback) : undefined) ?? null;
  }

  private async zoneOf(sql: SqlExecutor, workspaceId: string, locationIds: string[]): Promise<Map<string, string>> {
    if (!locationIds.length) return new Map();
    const rows = await sql.query<{ loc: string; zone: string }>(
      `WITH RECURSIVE ${ZONE_TREE} SELECT loc, zone FROM zt WHERE loc = ANY($2::uuid[])`,
      [workspaceId, [...new Set(locationIds)]],
    );
    return new Map(rows.map((r) => [r.loc, r.zone]));
  }

  private storable(bin: Bin) {
    return bin.isActive && bin.isPickable && !NOT_STORABLE.includes(bin.kind);
  }

  private async bin(sql: SqlExecutor, workspaceId: string, id: string): Promise<Bin> {
    const [row] = await sql.query<Bin>(
      `SELECT id, warehouse_id AS "warehouseId", full_code AS code, kind, is_pickable AS "isPickable", is_active AS "isActive"
         FROM scm_locations WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!row) throw new ValidationError({ locationId: 'Unknown bin' });
    return row;
  }

  private async item(sql: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await sql.query<{ sku: string; trackBatch: boolean }>(
      `SELECT sku, track_batch AS "trackBatch" FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!row) throw new ValidationError({ itemId: 'Unknown item' });
    return row;
  }

  private async warehouse(sql: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await sql.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (!row) throw new ValidationError({ warehouseId: 'Unknown warehouse' });
  }

  /** Stock in a bin that is neither reserved nor already promised to another live task. */
  private async free(sql: SqlExecutor, itemId: string, locationId: string, batchId: string | null) {
    const [row] = await sql.query<{ free: number }>(
      `SELECT (coalesce((SELECT sum(on_hand - reserved) FROM scm_stock_balances WHERE item_id = $1 AND location_id = $2 AND batch_id IS NOT DISTINCT FROM $3), 0)
             - coalesce((SELECT sum(quantity - done_qty) FROM scm_warehouse_tasks WHERE item_id = $1 AND from_location_id = $2 AND batch_id IS NOT DISTINCT FROM $3
                          AND status IN ('open','assigned','in_progress')), 0))::float AS free`,
      [itemId, locationId, batchId],
    );
    return qty(row?.free ?? 0);
  }

  private async skus(sql: SqlExecutor, itemIds: string[]) {
    const rows = await sql.query<{ id: string; sku: string }>(`SELECT id, sku FROM scm_items WHERE id = ANY($1::uuid[])`, [[...new Set(itemIds)]]);
    return new Map(rows.map((r) => [r.id, r.sku]));
  }

  private async userNames(sql: SqlExecutor, userIds: string[]) {
    if (!userIds.length) return new Map<string, string>();
    const rows = await sql.query<{ id: string; name: string }>(
      `SELECT id, trim(concat_ws(' ', first_name, last_name)) AS name FROM core_users WHERE id = ANY($1::uuid[])`,
      [[...new Set(userIds)]],
    );
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private async requireMember(sql: SqlExecutor, workspaceId: string, userId: string) {
    const [row] = await sql.query(`SELECT 1 AS x FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`, [workspaceId, userId]);
    if (!row) throw new ValidationError({ userId: 'Choose a member of this workspace' });
  }

  private async notifyAssignee(sql: SqlExecutor, scope: SupplyScope, userId: string, number: string, sku: string) {
    await this.ctx.notifier.notifyMany(sql, [userId], {
      workspaceId: scope.workspaceId, kind: 'supply.warehouse_task.assigned', title: `Warehouse task ${number} assigned to you`, body: sku,
      actionUrl: pageLink(scope.organizationId, scope.workspaceId, 'warehouse-tasks?assignee=me'), actorId: scope.userId ?? null,
    });
  }

  private async notifyZones(sql: SqlExecutor, em: EntityManager, scope: SupplyScope, warehouseId: string, count: number) {
    const operators = await em
      .createQueryBuilder(ScmZoneOperatorRecord, 'o')
      .innerJoin('scm_locations', 'z', 'z.id = o.zone_id')
      .where('o.workspace_id = :ws AND z.warehouse_id = :wh', { ws: scope.workspaceId, wh: warehouseId })
      .select('DISTINCT o.user_id', 'userId')
      .getRawMany<{ userId: string }>();
    const recipients = operators.map((o) => o.userId).filter((u) => u !== scope.userId);
    if (!recipients.length) return;
    await this.ctx.notifier.notifyMany(sql, recipients, {
      workspaceId: scope.workspaceId, kind: 'supply.warehouse_task.raised', title: `${count} new warehouse task(s)`,
      actionUrl: pageLink(scope.organizationId, scope.workspaceId, 'warehouse-tasks'), actorId: scope.userId ?? null,
    });
  }
}
