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
import type { WorkflowHookContext, WorkflowHooks, WorkflowTaskHookContext } from '../../services/people/workflow-hooks.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { addDaysIso, APPROVAL_TYPES, audit, type AuditActor, contains, json, money, nextNumber, paged, pageFrom, Params, qrToken, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, employeeUserId, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { type Movement, upsertSerials } from '../ledger.js';
import { itemTracking, scopePostContext } from './stock.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const CONDITIONS = ['new', 'good', 'fair', 'poor', 'damaged', 'unusable'] as const;
const OPEN_ASSIGNMENT = ['pending_approval', 'pending_acknowledgement', 'active', 'return_requested'];

export const assetCategoryBody = z.object({
  code: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(120),
  parentId: optUuid,
  itemCategoryId: optUuid,
  isIt: z.boolean().default(false),
  defaultUsefulLifeMonths: z.number().int().min(1).max(600).nullable().optional(),
  defaultDepreciationMethod: z.enum(['straight_line', 'declining_balance', 'none']).default('straight_line'),
  defaultSalvagePct: z.coerce.number().min(0).max(100).default(0),
  requiresAcknowledgement: z.boolean().default(true),
  maxPerEmployee: z.number().int().min(1).max(100).nullable().optional(),
  maintenanceIntervalDays: z.number().int().min(1).max(3650).nullable().optional(),
  isActive: z.boolean().default(true),
});

export const assetBody = z.object({
  assetTag: z.string().trim().min(1).max(60).optional(),
  name: z.string().trim().min(1).max(200),
  assetCategoryId: optUuid,
  category: z.string().trim().max(60).optional(),
  itemId: optUuid,
  serialNumber: optText(120),
  manufacturer: optText(120),
  model: optText(120),
  vendorId: optUuid,
  poId: optUuid,
  contractId: optUuid,
  purchaseDate: isoDate.nullable().optional(),
  purchaseValue: z.coerce.number().min(0).nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  warrantyStart: isoDate.nullable().optional(),
  warrantyEnd: isoDate.nullable().optional(),
  usefulLifeMonths: z.number().int().min(1).max(600).nullable().optional(),
  depreciationMethod: z.enum(['straight_line', 'declining_balance', 'none']).optional(),
  salvageValue: z.coerce.number().min(0).nullable().optional(),
  warehouseId: optUuid,
  storageLocationId: optUuid,
  workLocationId: optUuid,
  physicalLocation: optText(300),
  condition: z.enum(CONDITIONS).default('new'),
  isItAsset: z.boolean().optional(),
  hostname: optText(120),
  macAddress: optText(60),
  osName: optText(120),
  mdmDeviceId: optText(120),
  specifications: z.record(z.string(), z.unknown()).default({}),
  notes: optText(5000),
});
export const assetPatch = assetBody.partial();

export const capitalizeBody = z.object({
  source: z.enum(['grn', 'stock']),
  grnLineId: optUuid,
  itemId: optUuid,
  warehouseId: optUuid,
  locationId: optUuid,
  batchId: optUuid,
  quantity: z.coerce.number().int().positive().max(1000).optional(),
  serialNos: z.array(z.string().trim().min(1).max(120)).max(1000).optional(),
  assetCategoryId: optUuid,
  namePrefix: optText(160),
  workLocationId: optUuid,
  warrantyMonths: z.number().int().min(0).max(600).nullable().optional(),
});

export const assignBody = z.object({
  assigneeType: z.enum(['employee', 'department', 'team', 'location', 'project']).default('employee'),
  employeeId: optUuid,
  departmentId: optUuid,
  teamId: optUuid,
  workLocationId: optUuid,
  projectRef: optText(120),
  expectedReturnOn: isoDate.nullable().optional(),
  conditionOut: z.enum(CONDITIONS).optional(),
  requisitionId: optUuid,
  notes: optText(2000),
});

export const acknowledgeBody = z.object({
  decision: z.enum(['accept', 'dispute']),
  signatureName: z.string().trim().min(2).max(200),
  conditionConfirmed: z.enum(CONDITIONS).optional(),
  remarks: optText(2000),
});

export const returnBody = z.object({
  conditionIn: z.enum(CONDITIONS),
  warehouseId: optUuid,
  storageLocationId: optUuid,
  returnNotes: optText(2000),
  chargeAmount: z.coerce.number().min(0).nullable().optional(),
});

export const incidentBody = z.object({
  assetId: uuid,
  kind: z.enum(['damage', 'loss', 'return_request', 'replacement_request', 'malfunction']),
  description: z.string().trim().min(5).max(5000),
  occurredOn: isoDate.optional(),
});

export const incidentResolveBody = z.object({
  status: z.enum(['in_progress', 'resolved', 'rejected']),
  resolution: z.string().trim().min(3).max(5000),
  markAsset: z.enum(['none', 'lost', 'damaged', 'repair']).default('none'),
});

export const disposalBody = z.object({
  method: z.enum(['sale', 'scrap', 'donation', 'recycle', 'return_to_lessor', 'write_off', 'trade_in']),
  reason: z.string().trim().min(3).max(2000),
  proceeds: z.coerce.number().min(0).default(0),
  buyer: optText(200),
});

export const licenseBody = z.object({
  name: z.string().trim().min(1).max(200),
  publisher: optText(200),
  vendorId: optUuid,
  licenseType: z.enum(['per_seat', 'per_device', 'concurrent', 'site', 'subscription', 'perpetual']).default('per_seat'),
  licenseKeyHint: optText(40),
  totalSeats: z.number().int().min(0).max(1_000_000),
  cost: z.coerce.number().min(0).default(0),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  billingCycle: z.enum(['monthly', 'quarterly', 'annual', 'one_time']).default('annual'),
  purchaseDate: isoDate.nullable().optional(),
  startDate: isoDate.nullable().optional(),
  expiryDate: isoDate.nullable().optional(),
  renewalDate: isoDate.nullable().optional(),
  autoRenew: z.boolean().default(false),
  contractId: optUuid,
  poId: optUuid,
  notes: optText(5000),
});

export const seatBody = z.object({ assigneeType: z.enum(['employee', 'asset']), employeeId: optUuid, assetId: optUuid });

export const assetAuditBody = z.object({
  name: z.string().trim().min(3).max(200),
  workLocationId: optUuid,
  warehouseId: optUuid,
  assetCategoryId: optUuid,
});
export const auditScanBody = z.object({
  code: z.string().trim().min(1).max(300),
  foundWhere: optText(300),
  condition: z.enum(CONDITIONS).optional(),
  note: optText(1000),
});

export const recoveryLineBody = z.object({
  status: z.enum(['revoked', 'missing', 'damaged', 'written_off', 'waived']),
  chargeAmount: z.coerce.number().min(0).nullable().optional(),
  note: z.string().trim().min(3).max(2000),
});

export const assetListQuery = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.string().max(40).optional(),
  categoryId: uuid.optional(),
  employeeId: uuid.optional(),
  workLocationId: uuid.optional(),
  warrantyExpiring: z.coerce.boolean().optional(),
  it: z.coerce.boolean().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

type AssetRow = {
  id: string; assetTag: string; name: string; status: string; assignedTo: string | null; assetCategoryId: string | null;
  currentValue: number | null; organizationId: string | null; workspaceId: string; condition: string | null; warehouseId: string | null;
};

const ASSET_LIST = `
  a.id, a.asset_tag AS "assetTag", a.name, a.category, a.asset_category_id AS "assetCategoryId", c.name AS "categoryName",
  a.serial_number AS "serialNumber", a.manufacturer, a.model, a.status, a.condition, a.assigned_to AS "assignedTo",
  trim(concat_ws(' ', e.first_name, e.last_name)) AS "assigneeName", a.assigned_department_id AS "assignedDepartmentId",
  a.work_location_id AS "workLocationId", wl.name AS "workLocationName", a.physical_location AS "physicalLocation",
  a.warranty_end::text AS "warrantyEnd", a.purchase_date::text AS "purchaseDate", a.is_it_asset AS "isItAsset", a.qr_token AS "qrToken",
  a.vendor_id AS "vendorId", v.name AS "vendorName"`;

export type MaintenanceFromIncident = (tx: SqlExecutor, scope: SupplyScope, incidentId: string) => Promise<{ id: string; number: string }>;

export class AssetService {
  private maintenanceFromIncident: MaintenanceFromIncident | null = null;

  constructor(private readonly ctx: SupplyContext) {}

  bindMaintenance(fn: MaintenanceFromIncident) {
    this.maintenanceFromIncident = fn;
  }

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = S.assets) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  private async event(tx: SqlExecutor, workspaceId: string, assetId: string, event: string, actorId: string | null, summary: string, data: Record<string, unknown> = {}) {
    await tx.query(`INSERT INTO scm_asset_events (id, workspace_id, asset_id, event, actor_id, summary, data) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), workspaceId, assetId, event, actorId, summary, json(data)]);
  }

  private async lockAsset(tx: SqlExecutor, workspaceId: string, id: string): Promise<AssetRow> {
    const rows = await tx.query<AssetRow>(
      `SELECT id, asset_tag AS "assetTag", name, status, assigned_to AS "assignedTo", asset_category_id AS "assetCategoryId",
              current_value::float AS "currentValue", organization_id AS "organizationId", workspace_id AS "workspaceId", condition, warehouse_id AS "warehouseId"
         FROM peo_assets WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Asset', id);
    return rows[0];
  }

  // --- Categories ---------------------------------------------------------------------
  async categories(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets, S.myResources]);
      return tx.query(
        `SELECT c.id, c.code, c.name, c.parent_id AS "parentId", c.item_category_id AS "itemCategoryId", c.is_it AS "isIt",
                c.default_useful_life_months AS "defaultUsefulLifeMonths", c.default_depreciation_method AS "defaultDepreciationMethod",
                c.default_salvage_pct::float AS "defaultSalvagePct", c.requires_acknowledgement AS "requiresAcknowledgement",
                c.max_per_employee AS "maxPerEmployee", c.maintenance_interval_days AS "maintenanceIntervalDays", c.is_active AS "isActive",
                (SELECT count(*)::int FROM peo_assets a WHERE a.asset_category_id = c.id AND a.deleted_at IS NULL) AS "assetCount"
           FROM scm_asset_categories c WHERE c.workspace_id = $1 ORDER BY c.name`,
        [workspaceId],
      );
    });
  }

  async saveCategory(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof assetCategoryBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.UPDATE);
      if (id && input.parentId === id) throw new ValidationError({ parentId: 'A category cannot be its own parent' });
      const dup = await tx.query(`SELECT 1 AS x FROM scm_asset_categories WHERE workspace_id = $1 AND lower(code) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`, [workspaceId, input.code, id]);
      if (dup.length > 0) throw new ConflictError('CATEGORY_CODE_TAKEN', `Category code ${input.code} already exists`);
      const values = [input.code, input.name, input.parentId ?? null, input.itemCategoryId ?? null, input.isIt, input.defaultUsefulLifeMonths ?? null, input.defaultDepreciationMethod, input.defaultSalvagePct, input.requiresAcknowledgement, input.maxPerEmployee ?? null, input.maintenanceIntervalDays ?? null, input.isActive];
      if (id) {
        const rows = await tx.query(
          `UPDATE scm_asset_categories SET code = $3, name = $4, parent_id = $5, item_category_id = $6, is_it = $7, default_useful_life_months = $8,
                  default_depreciation_method = $9, default_salvage_pct = $10, requires_acknowledgement = $11, max_per_employee = $12,
                  maintenance_interval_days = $13, is_active = $14, updated_at = now() WHERE id = $1 AND workspace_id = $2 RETURNING id`,
          [id, workspaceId, ...values],
        );
        if (rows.length === 0) throw new NotFoundError('Asset category', id);
      } else {
        id = randomUUID();
        await tx.query(
          `INSERT INTO scm_asset_categories (id, workspace_id, code, name, parent_id, item_category_id, is_it, default_useful_life_months, default_depreciation_method,
                                             default_salvage_pct, requires_acknowledgement, max_per_employee, maintenance_interval_days, is_active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [id, workspaceId, ...values],
        );
      }
      await auditOf(tx, scope, 'asset_category', id, 'saved', input, input.code);
      return { id };
    });
  }

  // --- Registry ------------------------------------------------------------------------
  async overview(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets]);
      const cost = this.ctx.access.canSeeCost(scope);
      const [totals, byStatus, byCategory, queues] = await Promise.all([
        tx.query<{ total: number; value: number | null; warrantyEnding: number; outOfWarranty: number }>(
          `SELECT count(*)::int AS total, ${cost ? 'coalesce(sum(current_value), 0)::float' : 'NULL::float'} AS value,
                  count(*) FILTER (WHERE warranty_end BETWEEN CURRENT_DATE AND CURRENT_DATE + 60)::int AS "warrantyEnding",
                  count(*) FILTER (WHERE warranty_end < CURRENT_DATE AND status NOT IN ('disposed','lost'))::int AS "outOfWarranty"
             FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL AND status <> 'disposed'`,
          [workspaceId],
        ),
        tx.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status`, [workspaceId]),
        tx.query<{ id: string | null; name: string; total: number; assigned: number }>(
          `SELECT c.id, coalesce(c.name, 'Uncategorised') AS name, count(*)::int AS total, count(*) FILTER (WHERE a.status = 'assigned')::int AS assigned
             FROM peo_assets a LEFT JOIN scm_asset_categories c ON c.id = a.asset_category_id
            WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND a.status <> 'disposed' GROUP BY c.id, c.name ORDER BY total DESC LIMIT 8`,
          [workspaceId],
        ),
        tx.query<{ awaitingSignature: number; returnRequests: number; awaitingApproval: number; overdueReturns: number }>(
          `SELECT count(*) FILTER (WHERE status = 'pending_acknowledgement')::int AS "awaitingSignature",
                  count(*) FILTER (WHERE status = 'return_requested')::int AS "returnRequests",
                  count(*) FILTER (WHERE status = 'pending_approval')::int AS "awaitingApproval",
                  count(*) FILTER (WHERE status IN ('active','pending_acknowledgement','return_requested') AND expected_return_on < CURRENT_DATE)::int AS "overdueReturns"
             FROM scm_asset_assignments WHERE workspace_id = $1`,
          [workspaceId],
        ),
      ]);
      return { ...totals[0]!, byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s.n])), byCategory, ...queues[0]! };
    });
  }

  /** People an asset can be handed to, with what they already hold. */
  async assignees(actor: Actor, workspaceId: string, q: string | undefined) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets]);
      return tx.query(
        `SELECT e.id, trim(concat_ws(' ', e.first_name, e.last_name)) AS name, e.employee_code AS code, e.email, e.avatar_url AS "avatarUrl",
                (SELECT count(*)::int FROM scm_asset_assignments s WHERE s.employee_id = e.id AND s.status = ANY($3::text[])) AS holding
           FROM peo_employees e
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status NOT IN ('terminated','inactive')
            AND ($2::text IS NULL OR e.first_name ILIKE $2 OR e.last_name ILIKE $2 OR e.employee_code ILIKE $2 OR e.email ILIKE $2)
          ORDER BY e.first_name, e.last_name LIMIT 50`,
        [workspaceId, q ? contains(q) : null, OPEN_ASSIGNMENT],
      );
    });
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof assetListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['a.workspace_id = $1', 'a.deleted_at IS NULL'];
      if (query.status) where.push(`a.status = ${p.add(query.status)}`);
      if (query.categoryId) where.push(`a.asset_category_id = ${p.add(query.categoryId)}`);
      if (query.employeeId) where.push(`a.assigned_to = ${p.add(query.employeeId)}`);
      if (query.workLocationId) where.push(`a.work_location_id = ${p.add(query.workLocationId)}`);
      if (query.warrantyExpiring) where.push(`a.warranty_end BETWEEN CURRENT_DATE AND CURRENT_DATE + 60`);
      if (query.it !== undefined) where.push(`a.is_it_asset = ${p.add(query.it)}`);
      if (query.q) where.push(`(a.asset_tag ILIKE ${p.add(contains(query.q))} OR a.name ILIKE $${p.values.length} OR a.serial_number ILIKE $${p.values.length} OR a.hostname ILIKE $${p.values.length})`);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${ASSET_LIST}, ${cost ? 'a.purchase_value::float' : 'NULL::float'} AS "purchaseValue", ${cost ? 'a.current_value::float' : 'NULL::float'} AS "currentValue",
                count(*) OVER()::int AS "totalCount"
           FROM peo_assets a LEFT JOIN scm_asset_categories c ON c.id = a.asset_category_id LEFT JOIN peo_employees e ON e.id = a.assigned_to
           LEFT JOIN peo_locations wl ON wl.id = a.work_location_id LEFT JOIN scm_vendors v ON v.id = a.vendor_id
          WHERE ${where.join(' AND ')} ORDER BY a.asset_tag LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const cost = this.ctx.access.canSeeCost(scope);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${ASSET_LIST}, a.item_id AS "itemId", i.sku, a.po_id AS "poId", po.number AS "poNumber", a.grn_id AS "grnId", a.contract_id AS "contractId",
                a.currency, a.warranty_start::text AS "warrantyStart", a.useful_life_months AS "usefulLifeMonths", a.depreciation_method AS "depreciationMethod",
                ${cost ? 'a.purchase_value::float' : 'NULL::float'} AS "purchaseValue", ${cost ? 'a.salvage_value::float' : 'NULL::float'} AS "salvageValue",
                ${cost ? 'a.accumulated_depreciation::float' : 'NULL::float'} AS "accumulatedDepreciation", ${cost ? 'a.current_value::float' : 'NULL::float'} AS "currentValue",
                a.depreciated_through::text AS "depreciatedThrough", a.warehouse_id AS "warehouseId", w.name AS "warehouseName",
                a.storage_location_id AS "storageLocationId", a.photos, a.specifications, a.hostname, a.mac_address AS "macAddress", a.os_name AS "osName",
                a.mdm_device_id AS "mdmDeviceId", a.notes, a.retired_at AS "retiredAt", a.created_at AS "createdAt"
           FROM peo_assets a LEFT JOIN scm_asset_categories c ON c.id = a.asset_category_id LEFT JOIN peo_employees e ON e.id = a.assigned_to
           LEFT JOIN peo_locations wl ON wl.id = a.work_location_id LEFT JOIN scm_vendors v ON v.id = a.vendor_id
           LEFT JOIN scm_items i ON i.id = a.item_id LEFT JOIN scm_purchase_orders po ON po.id = a.po_id LEFT JOIN scm_warehouses w ON w.id = a.warehouse_id
          WHERE a.id = $1 AND a.workspace_id = $2 AND a.deleted_at IS NULL`,
        [id, workspaceId],
      );
      const asset = rows[0];
      if (!asset) throw new NotFoundError('Asset', id);
      const [assignments, events, incidents, maintenance, licenses, depreciation, disposals] = await Promise.all([
        tx.query(
          `SELECT s.id, s.assignee_type AS "assigneeType", s.employee_id AS "employeeId", trim(concat_ws(' ', e.first_name, e.last_name)) AS "employeeName",
                  s.department_id AS "departmentId", s.team_id AS "teamId", s.work_location_id AS "workLocationId", s.project_ref AS "projectRef", s.status,
                  s.assigned_at AS "assignedAt", s.expected_return_on::text AS "expectedReturnOn", s.returned_at AS "returnedAt", s.condition_out AS "conditionOut",
                  s.condition_in AS "conditionIn", s.notes, s.return_notes AS "returnNotes",
                  (SELECT k.status FROM scm_asset_acknowledgements k WHERE k.assignment_id = s.id ORDER BY k.created_at DESC LIMIT 1) AS "acknowledgement"
             FROM scm_asset_assignments s LEFT JOIN peo_employees e ON e.id = s.employee_id WHERE s.asset_id = $1 ORDER BY s.created_at DESC`,
          [id],
        ),
        tx.query(
          `SELECT ev.id, ev.event, ev.summary, ev.data, ev.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "actorName"
             FROM scm_asset_events ev LEFT JOIN core_users u ON u.id = ev.actor_id WHERE ev.asset_id = $1 ORDER BY ev.created_at DESC LIMIT 200`,
          [id],
        ),
        tx.query(`SELECT id, number, kind, status, description, occurred_on::text AS "occurredOn", created_at AS "createdAt" FROM scm_asset_incidents WHERE asset_id = $1 ORDER BY created_at DESC`, [id]),
        tx.query(`SELECT id, number, kind, status, title, scheduled_for::text AS "scheduledFor", completed_at AS "completedAt" FROM scm_maintenance_orders WHERE asset_id = $1 ORDER BY created_at DESC`, [id]),
        tx.query(`SELECT s.id, l.id AS "licenseId", l.name, s.assigned_at AS "assignedAt" FROM scm_license_seats s JOIN scm_software_licenses l ON l.id = s.license_id WHERE s.asset_id = $1 AND s.status = 'active'`, [id]),
        cost ? tx.query(`SELECT period_end::text AS "periodEnd", method, opening_value::float AS "openingValue", amount::float AS amount, closing_value::float AS "closingValue" FROM scm_asset_depreciation WHERE asset_id = $1 ORDER BY period_end DESC LIMIT 120`, [id]) : Promise.resolve([]),
        tx.query(`SELECT id, number, method, status, disposed_on::text AS "disposedOn" FROM scm_asset_disposals WHERE asset_id = $1 ORDER BY created_at DESC`, [id]),
      ]);
      return { ...asset, assignments, events, incidents, maintenance, licenses, depreciation, disposals };
    });
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof assetBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      return this.insertAsset(tx, scope, input, {});
    });
  }

  private async insertAsset(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof assetBody>, extra: { poLineId?: string | null; grnId?: string | null; status?: string }) {
    let category: { code: string; isIt: boolean; life: number | null; method: string; salvagePct: number; interval: number | null } | null = null;
    if (input.assetCategoryId) {
      const rows = await tx.query<{ code: string; isIt: boolean; life: number | null; method: string; salvagePct: number; interval: number | null }>(
        `SELECT code, is_it AS "isIt", default_useful_life_months AS life, default_depreciation_method AS method, default_salvage_pct::float AS "salvagePct",
                maintenance_interval_days AS interval FROM scm_asset_categories WHERE id = $1 AND workspace_id = $2`,
        [input.assetCategoryId, scope.workspaceId],
      );
      category = rows[0] ?? null;
      if (!category) throw new ValidationError({ assetCategoryId: 'Unknown asset category' });
    }
    const tag = input.assetTag ?? (await nextNumber(tx, scope.organizationId, 'asset', scope.settings.prefixes));
    const dupTag = await tx.query(`SELECT 1 AS x FROM peo_assets WHERE workspace_id = $1 AND lower(asset_tag) = lower($2) AND deleted_at IS NULL`, [scope.workspaceId, tag]);
    if (dupTag.length > 0) throw new ConflictError('ASSET_TAG_TAKEN', `Asset tag ${tag} is already used`);
    if (input.serialNumber) {
      const dup = await tx.query(`SELECT asset_tag AS tag FROM peo_assets WHERE workspace_id = $1 AND lower(serial_number) = lower($2) AND deleted_at IS NULL`, [scope.workspaceId, input.serialNumber]);
      if (dup.length > 0) throw new ConflictError('ASSET_SERIAL_TAKEN', `Serial ${input.serialNumber} is already registered`);
    }
    const id = randomUUID();
    const value = input.purchaseValue ?? null;
    const salvage = input.salvageValue ?? (value !== null && category ? money((value * category.salvagePct) / 100) : 0);
    await tx.query(
      `INSERT INTO peo_assets (id, workspace_id, organization_id, asset_tag, name, category, asset_category_id, item_id, serial_number, manufacturer, model,
                               vendor_id, po_id, po_line_id, grn_id, contract_id, purchase_date, purchase_value, currency, warranty_start, warranty_end,
                               useful_life_months, depreciation_method, salvage_value, accumulated_depreciation, current_value, warehouse_id,
                               storage_location_id, work_location_id, physical_location, condition, status, qr_token, specifications, is_it_asset,
                               hostname, mac_address, os_name, mdm_device_id, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,0,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40)`,
      [
        id, scope.workspaceId, scope.organizationId, tag, input.name, input.category ?? category?.code.toLowerCase() ?? 'hardware', input.assetCategoryId ?? null,
        input.itemId ?? null, input.serialNumber ?? null, input.manufacturer ?? null, input.model ?? null, input.vendorId ?? null, input.poId ?? null,
        extra.poLineId ?? null, extra.grnId ?? null, input.contractId ?? null, input.purchaseDate ?? null, value, input.currency ?? scope.settings.baseCurrency,
        input.warrantyStart ?? input.purchaseDate ?? null, input.warrantyEnd ?? null, input.usefulLifeMonths ?? category?.life ?? null,
        input.depreciationMethod ?? category?.method ?? 'straight_line', salvage, value, input.warehouseId ?? null, input.storageLocationId ?? null,
        input.workLocationId ?? null, input.physicalLocation ?? null, input.condition, extra.status ?? 'available', qrToken(), json(input.specifications),
        input.isItAsset ?? category?.isIt ?? false, input.hostname ?? null, input.macAddress ?? null, input.osName ?? null, input.mdmDeviceId ?? null,
        input.notes ?? null, scope.userId,
      ],
    );
    if (category?.interval) {
      await tx.query(
        `INSERT INTO scm_maintenance_plans (id, workspace_id, asset_id, name, interval_days, next_due_on, checklist, created_by) VALUES ($1,$2,$3,$4,$5,$6,'[]',$7)`,
        [randomUUID(), scope.workspaceId, id, 'Preventive maintenance', category.interval, addDaysIso(input.purchaseDate ?? todayIso(), category.interval), scope.userId],
      );
    }
    await this.event(tx, scope.workspaceId, id, 'registered', scope.userId, `Registered ${tag}`, { source: extra.grnId ? 'grn' : 'manual' });
    await auditOf(tx, scope, 'asset', id, 'created', { tag, name: input.name }, tag);
    return { id, assetTag: tag };
  }

  async update(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof assetPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.UPDATE);
      const asset = await this.lockAsset(tx, workspaceId, id);
      if (asset.status === 'disposed') throw new ConflictError('ASSET_DISPOSED', 'Disposed assets are read-only');
      const map: Record<string, string> = {
        assetTag: 'asset_tag', name: 'name', category: 'category', assetCategoryId: 'asset_category_id', serialNumber: 'serial_number', manufacturer: 'manufacturer',
        model: 'model', vendorId: 'vendor_id', contractId: 'contract_id', purchaseDate: 'purchase_date', currency: 'currency', warrantyStart: 'warranty_start',
        warrantyEnd: 'warranty_end', usefulLifeMonths: 'useful_life_months', depreciationMethod: 'depreciation_method', salvageValue: 'salvage_value',
        warehouseId: 'warehouse_id', storageLocationId: 'storage_location_id', workLocationId: 'work_location_id', physicalLocation: 'physical_location',
        condition: 'condition', isItAsset: 'is_it_asset', hostname: 'hostname', macAddress: 'mac_address', osName: 'os_name', mdmDeviceId: 'mdm_device_id',
        notes: 'notes', itemId: 'item_id', poId: 'po_id',
      };
      const p = new Params([id, workspaceId]);
      const sets: string[] = [];
      const required = new Set(['assetTag', 'name', 'category', 'currency', 'depreciationMethod', 'condition', 'isItAsset']);
      for (const [k, col] of Object.entries(map)) {
        let v = (input as Record<string, unknown>)[k];
        if (v === null && k === 'salvageValue') v = 0;
        if (v === null && required.has(k)) continue;
        if (v !== undefined) sets.push(`${col} = ${p.add(v)}`);
      }
      if (input.specifications !== undefined) sets.push(`specifications = ${p.add(json(input.specifications))}`);
      if (input.purchaseValue !== undefined) {
        const dep = await tx.query(`SELECT 1 AS x FROM scm_asset_depreciation WHERE asset_id = $1 LIMIT 1`, [id]);
        if (dep.length > 0) throw new ConflictError('ASSET_DEPRECIATED', 'The cost cannot change after depreciation has been posted');
        sets.push(`purchase_value = ${p.add(input.purchaseValue)}`, `current_value = $${p.values.length}`);
      }
      if (sets.length === 0) return { id };
      try {
        sets.push(`updated_by = ${p.add(actor.userId)}`);
        await tx.query(`UPDATE peo_assets SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND workspace_id = $2`, p.values);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new ConflictError('ASSET_DUPLICATE', 'That asset tag or serial number is already used');
        throw error;
      }
      await this.event(tx, workspaceId, id, 'updated', actor.userId, 'Details updated', { fields: Object.keys(input) });
      await auditOf(tx, scope, 'asset', id, 'updated', { fields: Object.keys(input) }, asset.assetTag);
      return { id };
    });
  }

  /**
   * Converts received goods (or existing stock) into tracked assets: the units leave inventory
   * through the ledger (movement `asset_capitalization`) and one asset is registered per unit.
   */
  async capitalize(actor: Actor, workspaceId: string, input: z.infer<typeof capitalizeBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      let itemId = input.itemId ?? null;
      let warehouseId = input.warehouseId ?? null;
      let locationId = input.locationId ?? null;
      let batchId = input.batchId ?? null;
      let unitCost: number | null = null;
      let poId: string | null = null;
      let poLineId: string | null = null;
      let grnId: string | null = null;
      let vendorId: string | null = null;
      let ref = 'stock';
      if (input.source === 'grn') {
        if (!input.grnLineId) throw new ValidationError({ grnLineId: 'Pick the receipt line' });
        const rows = await tx.query<{ itemId: string; warehouseId: string; locationId: string | null; batchId: string | null; unitCost: number | null; poId: string; poLineId: string; grnId: string; vendorId: string; number: string; accepted: number; factor: number; status: string }>(
          `SELECT l.item_id AS "itemId", g.warehouse_id AS "warehouseId", l.location_id AS "locationId", l.batch_id AS "batchId", l.unit_cost::float AS "unitCost",
                  g.po_id AS "poId", l.po_line_id AS "poLineId", g.id AS "grnId", g.vendor_id AS "vendorId", g.number, g.status,
                  (l.accepted_qty * pl.conversion_factor)::float AS accepted, pl.conversion_factor::float AS factor
             FROM scm_grn_lines l JOIN scm_goods_receipts g ON g.id = l.grn_id JOIN scm_po_lines pl ON pl.id = l.po_line_id
            WHERE l.id = $1 AND g.workspace_id = $2 FOR UPDATE OF l`,
          [input.grnLineId, workspaceId],
        );
        const g = rows[0];
        if (!g) throw new NotFoundError('Receipt line', input.grnLineId);
        if (g.status !== 'completed' && g.status !== 'pending_inspection') throw new ConflictError('GRN_STATE', 'The receipt has not been posted');
        const already = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM peo_assets WHERE po_line_id = $1 AND grn_id = $2 AND deleted_at IS NULL`, [g.poLineId, g.grnId]);
        const remaining = qty(g.accepted - (already[0]?.n ?? 0));
        const want = input.serialNos?.length ?? input.quantity ?? remaining;
        if (want > remaining + 1e-9) throw new ConflictError('CAPITALIZE_EXCEEDS', `Only ${remaining} accepted unit(s) on this line are not yet registered`);
        itemId = g.itemId; warehouseId = g.warehouseId; locationId = input.locationId ?? g.locationId; batchId = g.batchId; unitCost = g.unitCost;
        poId = g.poId; poLineId = g.poLineId; grnId = g.grnId; vendorId = g.vendorId; ref = g.number;
      }
      if (!itemId || !warehouseId) throw new ValidationError({ itemId: 'Choose the item and warehouse to capitalise from' });
      const item = await itemTracking(tx, workspaceId, itemId);
      const details = await tx.query<{ manufacturer: string | null; model: string | null; warrantyMonths: number | null; categoryId: string | null }>(
        `SELECT manufacturer, model_number AS model, warranty_months AS "warrantyMonths", category_id AS "categoryId" FROM scm_items WHERE id = $1`,
        [itemId],
      );
      const d = details[0]!;
      const serials = input.serialNos ?? [];
      const count = item.trackSerial ? serials.length : (input.quantity ?? (input.source === 'grn' ? 1 : 0));
      if (item.trackSerial && serials.length === 0) throw new ValidationError({ serialNos: `${item.sku} is serial-tracked; scan the serial numbers to register` });
      if (!item.trackSerial && serials.length > 0 && serials.length !== count) throw new ValidationError({ serialNos: 'Serial count must match the quantity' });
      if (count <= 0) throw new ValidationError({ quantity: 'Enter how many units to register' });
      if (unitCost === null) unitCost = item.averageCost || item.standardCost;
      let assetCategoryId = input.assetCategoryId ?? null;
      if (!assetCategoryId && d.categoryId) {
        const c = await tx.query<{ id: string }>(`SELECT id FROM scm_asset_categories WHERE workspace_id = $1 AND item_category_id = $2 AND is_active LIMIT 1`, [workspaceId, d.categoryId]);
        assetCategoryId = c[0]?.id ?? null;
      }
      const ctx = scopePostContext(scope, randomUUID());
      const movement: Movement = {
        itemId, warehouseId, locationId, batchId, bucket: 'on_hand', quantity: -count, movementType: 'asset_capitalization', reasonCode: 'capitalization',
        reason: `Capitalised as fixed asset (${ref})`, sourceType: input.source === 'grn' ? 'grn' : 'asset', sourceId: grnId, sourceRef: ref, serialNos: item.trackSerial ? serials : null,
      };
      const posted = await this.ctx.ledger.post(tx, ctx, [movement]);
      const value = posted[0] && posted[0].quantity !== 0 ? money(Math.abs(posted[0].totalValue / posted[0].quantity)) : money(unitCost ?? 0);
      if (item.trackSerial) await upsertSerials(tx, workspaceId, itemId, serials, { status: 'capitalized', warehouseId: null, sourceRef: ref, expect: ['in_stock'] });
      const created: { id: string; assetTag: string }[] = [];
      const purchaseDate = todayIso();
      const warrantyMonths = input.warrantyMonths ?? d.warrantyMonths;
      for (let i = 0; i < count; i++) {
        const serial = serials[i] ?? null;
        created.push(await this.insertAsset(tx, scope, {
          name: input.namePrefix ? `${input.namePrefix}${count > 1 ? ` #${i + 1}` : ''}` : item.name, assetCategoryId, itemId, serialNumber: serial,
          manufacturer: d.manufacturer, model: d.model, vendorId, poId, purchaseDate, purchaseValue: value, condition: 'new',
          warrantyStart: purchaseDate, warrantyEnd: warrantyMonths ? addMonths(purchaseDate, warrantyMonths) : null,
          workLocationId: input.workLocationId ?? null, warehouseId, storageLocationId: locationId, specifications: {},
        }, { poLineId, grnId }));
      }
      return { assets: created, unitValue: value };
    });
  }

  // --- Assignments -----------------------------------------------------------------------
  async assign(actor: Actor, workspaceId: string, assetId: string, input: z.infer<typeof assignBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const isManager = this.ctx.access.can(scope, S.assets, AccessLevel.WRITE);
      const canRequest = isManager || this.ctx.access.can(scope, S.requisitions, AccessLevel.WRITE);
      if (!canRequest) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You cannot assign assets');
      const asset = await this.lockAsset(tx, workspaceId, assetId);
      if (!['available', 'reserved'].includes(asset.status)) throw new ConflictError('ASSET_NOT_AVAILABLE', `${asset.assetTag} is ${asset.status.replace(/_/g, ' ')}`);
      const open = await tx.query(`SELECT 1 AS x FROM scm_asset_assignments WHERE asset_id = $1 AND status = ANY($2::text[]) LIMIT 1`, [assetId, OPEN_ASSIGNMENT]);
      if (open.length > 0) throw new ConflictError('ASSET_ALREADY_ASSIGNED', `${asset.assetTag} already has an open assignment`);
      if (input.assigneeType === 'employee') {
        if (!input.employeeId) throw new ValidationError({ employeeId: 'Choose the employee' });
        await this.assertAssignable(tx, workspaceId, input.employeeId, asset);
      }
      const ids = { department: input.departmentId, team: input.teamId, location: input.workLocationId, project: input.projectRef } as const;
      if (input.assigneeType !== 'employee' && !ids[input.assigneeType]) throw new ValidationError({ assigneeType: `Choose the ${input.assigneeType}` });
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_asset_assignments (id, workspace_id, asset_id, assignee_type, employee_id, department_id, team_id, work_location_id, project_ref, status,
                                            expected_return_on, condition_out, requisition_id, issued_by, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending_approval',$10,$11,$12,$13,$14)`,
        [id, workspaceId, assetId, input.assigneeType, input.employeeId ?? null, input.departmentId ?? null, input.teamId ?? null, input.workLocationId ?? null,
          input.projectRef ?? null, input.expectedReturnOn ?? null, input.conditionOut ?? asset.condition ?? 'good', input.requisitionId ?? null, actor.userId, input.notes ?? null],
      );
      await tx.query(`UPDATE peo_assets SET status = 'reserved', updated_at = now() WHERE id = $1`, [assetId]);
      const result = await this.ctx.approvals.submit(tx, {
        organizationId: scope.organizationId, workspaceId, entityType: APPROVAL_TYPES.assetAssignment, entityId: id, entityRef: asset.assetTag,
        title: `Assign ${asset.assetTag} · ${asset.name}`, amount: asset.currentValue, currency: scope.settings.baseCurrency,
        context: { requiresApproval: !isManager && !input.requisitionId, assigneeType: input.assigneeType, fromRequisition: Boolean(input.requisitionId) },
        requestedBy: actor.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, workspaceId, `assets/${assetId}`),
      });
      if (result.status === 'pending') await tx.query(`UPDATE scm_asset_assignments SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
      await auditOf(tx, scope, 'asset', assetId, 'assignment_requested', { assignmentId: id, ...input }, asset.assetTag);
      const status = await tx.query<{ status: string }>(`SELECT status FROM scm_asset_assignments WHERE id = $1`, [id]);
      return { id, status: status[0]?.status ?? 'pending_approval' };
    });
  }

  private async assertAssignable(tx: SqlExecutor, workspaceId: string, employeeId: string, asset: AssetRow) {
    const emp = await tx.query<{ status: string; name: string }>(
      `SELECT status, trim(concat_ws(' ', first_name, last_name)) AS name FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [employeeId, workspaceId],
    );
    const e = emp[0];
    if (!e) throw new ValidationError({ employeeId: 'Unknown employee' });
    if (['terminated', 'inactive'].includes(e.status)) throw new ConflictError('EMPLOYEE_INACTIVE', `${e.name} is ${e.status}`);
    const recovering = await tx.query(`SELECT 1 AS x FROM scm_asset_recoveries WHERE employee_id = $1 AND status = 'open' LIMIT 1`, [employeeId]);
    if (recovering.length > 0) throw new ConflictError('EMPLOYEE_OFFBOARDING', `${e.name} is being offboarded; assets cannot be issued`);
    if (asset.assetCategoryId) {
      const cap = await tx.query<{ max: number | null; name: string; held: number }>(
        `SELECT c.max_per_employee AS max, c.name,
                (SELECT count(*)::int FROM scm_asset_assignments s JOIN peo_assets a ON a.id = s.asset_id
                  WHERE s.employee_id = $2 AND a.asset_category_id = c.id AND s.status = ANY($3::text[])) AS held
           FROM scm_asset_categories c WHERE c.id = $1`,
        [asset.assetCategoryId, employeeId, OPEN_ASSIGNMENT],
      );
      const c = cap[0];
      if (c?.max && c.held >= c.max) throw new ConflictError('ASSET_LIMIT_REACHED', `${e.name} already holds ${c.held} ${c.name} asset(s) (limit ${c.max})`);
    }
  }

  readonly onAssignmentDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const rows = await tx.query<{ id: string; assetId: string; employeeId: string | null; assigneeType: string; departmentId: string | null; workLocationId: string | null; status: string; issuedBy: string | null }>(
      `SELECT id, asset_id AS "assetId", employee_id AS "employeeId", assignee_type AS "assigneeType", department_id AS "departmentId",
              work_location_id AS "workLocationId", status, issued_by AS "issuedBy" FROM scm_asset_assignments WHERE id = $1 FOR UPDATE`,
      [request.entityId],
    );
    const a = rows[0];
    if (!a || a.status !== 'pending_approval') return;
    const asset = await this.lockAsset(tx, request.workspaceId, a.assetId);
    if (outcome !== 'approved') {
      await tx.query(`UPDATE scm_asset_assignments SET status = 'cancelled', return_notes = $2, updated_at = now() WHERE id = $1`, [a.id, comment]);
      await tx.query(`UPDATE peo_assets SET status = 'available', updated_at = now() WHERE id = $1 AND status = 'reserved'`, [a.assetId]);
      await this.event(tx, request.workspaceId, a.assetId, 'assignment_rejected', actorId, comment ?? 'Assignment not approved');
      return;
    }
    await this.activate(tx, request.workspaceId, request.organizationId, a, asset, actorId);
  };

  private async activate(tx: SqlExecutor, workspaceId: string, organizationId: string, a: { id: string; assetId: string; employeeId: string | null; assigneeType: string; departmentId: string | null; workLocationId: string | null }, asset: AssetRow, actorId: string | null) {
    let needsAck = false;
    if (a.employeeId && asset.assetCategoryId) {
      const c = await tx.query<{ ack: boolean }>(`SELECT requires_acknowledgement AS ack FROM scm_asset_categories WHERE id = $1`, [asset.assetCategoryId]);
      needsAck = c[0]?.ack ?? true;
    } else if (a.employeeId) {
      needsAck = true;
    }
    await tx.query(`UPDATE scm_asset_assignments SET status = $2, assigned_at = now(), updated_at = now() WHERE id = $1`, [a.id, needsAck ? 'pending_acknowledgement' : 'active']);
    await tx.query(
      `UPDATE peo_assets SET status = 'assigned', assigned_to = $2, assigned_department_id = $3, work_location_id = coalesce($4, work_location_id), updated_at = now() WHERE id = $1`,
      [a.assetId, a.employeeId, a.departmentId, a.workLocationId],
    );
    const userId = await employeeUserId(tx, a.employeeId);
    if (needsAck && a.employeeId) {
      const terms = await tx.query<{ terms: string | null }>(`SELECT extra->>'assetTerms' AS terms FROM scm_settings WHERE workspace_id = $1`, [workspaceId]);
      await tx.query(
        `INSERT INTO scm_asset_acknowledgements (id, workspace_id, assignment_id, employee_id, user_id, status, terms) VALUES ($1,$2,$3,$4,$5,'pending',$6)`,
        [randomUUID(), workspaceId, a.id, a.employeeId, userId, terms[0]?.terms ?? 'I confirm I received this asset in the stated condition and will use it according to company policy and return it on request or when I leave.'],
      );
    }
    await this.event(tx, workspaceId, a.assetId, 'assigned', actorId, `Assigned (${a.assigneeType})`, { assignmentId: a.id, employeeId: a.employeeId });
    await audit(tx, { organizationId, workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId }, entity: 'asset', entityId: a.assetId, entityRef: asset.assetTag, action: 'assigned', data: { assignmentId: a.id } });
    if (userId) {
      await this.ctx.notifier.notify(tx, {
        userId, workspaceId, kind: 'supply.asset.assigned', title: `${asset.name} (${asset.assetTag}) assigned to you`,
        body: needsAck ? 'Please review and acknowledge receipt.' : '', actionUrl: '/people/resources', metadata: { assetId: a.assetId, assignmentId: a.id }, actorId,
      });
    }
    this.ctx.emit(workspaceId, 'scm.asset.assigned', { assetId: a.assetId, assetTag: asset.assetTag, assignmentId: a.id, employeeId: a.employeeId });
  }

  /** Employee self-service: accept or dispute an assignment. */
  async acknowledge(actor: Actor, workspaceId: string, assignmentId: string, input: z.infer<typeof acknowledgeBody>, meta: { ip: string | null; userAgent: string | null }) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.myResources);
      const rows = await tx.query<{ id: string; ackId: string; employeeId: string; assetId: string; status: string; assetTag: string }>(
        `SELECT s.id, k.id AS "ackId", s.employee_id AS "employeeId", s.asset_id AS "assetId", s.status, a.asset_tag AS "assetTag"
           FROM scm_asset_assignments s JOIN scm_asset_acknowledgements k ON k.assignment_id = s.id AND k.status = 'pending'
           JOIN peo_assets a ON a.id = s.asset_id
          WHERE s.id = $1 AND s.workspace_id = $2 FOR UPDATE OF s, k`,
        [assignmentId, workspaceId],
      );
      const a = rows[0];
      if (!a) throw new NotFoundError('Acknowledgement', assignmentId);
      if (a.employeeId !== scope.selfEmployeeId) throw new AuthorizationError('NOT_YOUR_ASSET', 'Only the assignee can acknowledge this asset');
      const accepted = input.decision === 'accept';
      await tx.query(
        `UPDATE scm_asset_acknowledgements SET status = $2, signature_name = $3, condition_confirmed = $4, remarks = $5, accepted_at = now(), ip = $6, user_agent = $7 WHERE id = $1`,
        [a.ackId, accepted ? 'accepted' : 'disputed', input.signatureName, input.conditionConfirmed ?? null, input.remarks ?? null, meta.ip, meta.userAgent?.slice(0, 400) ?? null],
      );
      if (accepted) await tx.query(`UPDATE scm_asset_assignments SET status = 'active', updated_at = now() WHERE id = $1`, [a.id]);
      await this.event(tx, workspaceId, a.assetId, accepted ? 'acknowledged' : 'disputed', actor.userId, accepted ? `Receipt acknowledged by ${input.signatureName}` : `Disputed: ${input.remarks ?? ''}`, { condition: input.conditionConfirmed });
      await auditOf(tx, scope, 'asset', a.assetId, accepted ? 'acknowledged' : 'disputed', input, a.assetTag);
      if (!accepted) {
        const managers = await holdersOf(tx, workspaceId, S.assets, AccessLevel.WRITE);
        await this.ctx.notifier.notifyMany(tx, managers, {
          workspaceId, kind: 'supply.asset.disputed', title: `Assignment of ${a.assetTag} was disputed`, body: input.remarks ?? '',
          actionUrl: pageLink(scope.organizationId, workspaceId, `assets/${a.assetId}`), metadata: { assetId: a.assetId }, actorId: actor.userId,
        });
      }
      return { id: a.id, status: accepted ? 'active' : 'pending_acknowledgement' };
    });
  }

  /** Employee or manager asks to hand an asset back. */
  async requestReturn(actor: Actor, workspaceId: string, assignmentId: string, note: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.myResources);
      const rows = await tx.query<{ employeeId: string | null; assetId: string; status: string; assetTag: string }>(
        `SELECT s.employee_id AS "employeeId", s.asset_id AS "assetId", s.status, a.asset_tag AS "assetTag" FROM scm_asset_assignments s JOIN peo_assets a ON a.id = s.asset_id
          WHERE s.id = $1 AND s.workspace_id = $2 FOR UPDATE OF s`,
        [assignmentId, workspaceId],
      );
      const a = rows[0];
      if (!a) throw new NotFoundError('Assignment', assignmentId);
      const own = a.employeeId !== null && a.employeeId === scope.selfEmployeeId;
      if (!own && !this.ctx.access.can(scope, S.assets, AccessLevel.WRITE)) throw new AuthorizationError('NOT_YOUR_ASSET', 'You cannot return this asset');
      if (!['active', 'pending_acknowledgement'].includes(a.status)) throw new ConflictError('ASSIGNMENT_STATE', `This assignment is ${a.status.replace(/_/g, ' ')}`);
      await tx.query(`UPDATE scm_asset_assignments SET status = 'return_requested', return_notes = $2, updated_at = now() WHERE id = $1`, [assignmentId, note]);
      await this.event(tx, workspaceId, a.assetId, 'return_requested', actor.userId, note ?? 'Return requested');
      const managers = await holdersOf(tx, workspaceId, S.assets, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, managers, {
        workspaceId, kind: 'supply.asset.return_requested', title: `Return requested for ${a.assetTag}`, body: note ?? '',
        actionUrl: pageLink(scope.organizationId, workspaceId, `assets/${a.assetId}`), metadata: { assetId: a.assetId, assignmentId }, actorId: actor.userId,
      });
      return { id: assignmentId, status: 'return_requested' };
    });
  }

  /** Asset desk receives the asset back (also clears the matching offboarding recovery line). */
  async receiveReturn(actor: Actor, workspaceId: string, assignmentId: string, input: z.infer<typeof returnBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      const rows = await tx.query<{ assetId: string; status: string; employeeId: string | null }>(
        `SELECT asset_id AS "assetId", status, employee_id AS "employeeId" FROM scm_asset_assignments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [assignmentId, workspaceId],
      );
      const a = rows[0];
      if (!a) throw new NotFoundError('Assignment', assignmentId);
      if (!['active', 'pending_acknowledgement', 'return_requested'].includes(a.status)) throw new ConflictError('ASSIGNMENT_STATE', `This assignment is ${a.status.replace(/_/g, ' ')}`);
      const asset = await this.lockAsset(tx, workspaceId, a.assetId);
      const broken = input.conditionIn === 'damaged' || input.conditionIn === 'unusable';
      await tx.query(`UPDATE scm_asset_assignments SET status = $2, returned_at = now(), condition_in = $3, return_notes = coalesce($4, return_notes), received_by = $5, updated_at = now() WHERE id = $1`, [assignmentId, broken ? 'damaged' : 'returned', input.conditionIn, input.returnNotes ?? null, actor.userId]);
      await tx.query(`UPDATE scm_asset_acknowledgements SET status = 'void' WHERE assignment_id = $1 AND status = 'pending'`, [assignmentId]);
      await tx.query(
        `UPDATE peo_assets SET status = $2, condition = $3, assigned_to = NULL, assigned_department_id = NULL, warehouse_id = coalesce($4, warehouse_id),
                storage_location_id = coalesce($5, storage_location_id), updated_by = $6, updated_at = now() WHERE id = $1`,
        [a.assetId, broken ? 'damaged' : 'available', input.conditionIn, input.warehouseId ?? null, input.storageLocationId ?? null, actor.userId],
      );
      await this.event(tx, workspaceId, a.assetId, 'returned', actor.userId, `Returned in ${input.conditionIn} condition`, { assignmentId, notes: input.returnNotes });
      await auditOf(tx, scope, 'asset', a.assetId, 'returned', input, asset.assetTag);
      await tx.query(
        `UPDATE scm_asset_recovery_lines SET status = $2, condition_in = $3, charge_amount = $4, resolved_at = now(), resolved_by = $5, note = coalesce($6, note)
          WHERE assignment_id = $1 AND status = 'pending'`,
        [assignmentId, broken ? 'damaged' : 'returned', input.conditionIn, input.chargeAmount ?? null, actor.userId, input.returnNotes ?? null],
      );
      await this.refreshRecoveries(tx, workspaceId, a.employeeId, actor.userId);
      this.ctx.emit(workspaceId, 'scm.asset.returned', { assetId: a.assetId, assetTag: asset.assetTag, assignmentId, condition: input.conditionIn });
      return { id: assignmentId, assetStatus: broken ? 'damaged' : 'available' };
    });
  }

  async cancelAssignment(actor: Actor, workspaceId: string, assignmentId: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      const rows = await tx.query<{ assetId: string; status: string }>(`SELECT asset_id AS "assetId", status FROM scm_asset_assignments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [assignmentId, workspaceId]);
      const a = rows[0];
      if (!a) throw new NotFoundError('Assignment', assignmentId);
      if (a.status !== 'pending_approval' && a.status !== 'pending_acknowledgement') throw new ConflictError('ASSIGNMENT_STATE', 'Only pending assignments can be cancelled; receive the asset back instead');
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.assetAssignment, assignmentId, actor.userId, reason);
      await tx.query(`UPDATE scm_asset_assignments SET status = 'cancelled', return_notes = $2, updated_at = now() WHERE id = $1`, [assignmentId, reason]);
      await tx.query(`UPDATE scm_asset_acknowledgements SET status = 'void' WHERE assignment_id = $1 AND status = 'pending'`, [assignmentId]);
      await tx.query(`UPDATE peo_assets SET status = 'available', assigned_to = NULL, assigned_department_id = NULL, updated_at = now() WHERE id = $1 AND status IN ('reserved','assigned')`, [a.assetId]);
      await this.event(tx, workspaceId, a.assetId, 'assignment_cancelled', actor.userId, reason);
    });
  }

  // --- Incidents -----------------------------------------------------------------------------
  async reportIncident(actor: Actor, workspaceId: string, input: z.infer<typeof incidentBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.myResources);
      const asset = await this.lockAsset(tx, workspaceId, input.assetId);
      const assignment = await tx.query<{ id: string; employeeId: string | null }>(
        `SELECT id, employee_id AS "employeeId" FROM scm_asset_assignments WHERE asset_id = $1 AND status = ANY($2::text[]) LIMIT 1`,
        [input.assetId, OPEN_ASSIGNMENT],
      );
      const holder = assignment[0];
      const own = holder?.employeeId != null && holder.employeeId === scope.selfEmployeeId;
      if (!own && !this.ctx.access.can(scope, S.assets, AccessLevel.WRITE)) throw new AuthorizationError('NOT_YOUR_ASSET', 'You can only report incidents for assets assigned to you');
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'incident', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_asset_incidents (id, organization_id, workspace_id, number, asset_id, assignment_id, employee_id, kind, description, occurred_on, status, reported_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11)`,
        [id, scope.organizationId, workspaceId, number, input.assetId, holder?.id ?? null, holder?.employeeId ?? null, input.kind, input.description, input.occurredOn ?? todayIso(), actor.userId],
      );
      if (input.kind === 'return_request' && holder) {
        await tx.query(`UPDATE scm_asset_assignments SET status = 'return_requested', updated_at = now() WHERE id = $1 AND status IN ('active','pending_acknowledgement')`, [holder.id]);
      }
      await this.event(tx, workspaceId, input.assetId, `incident_${input.kind}`, actor.userId, `${number}: ${input.description.slice(0, 140)}`, { incidentId: id });
      await auditOf(tx, scope, 'asset_incident', id, 'reported', input, number);
      const managers = await holdersOf(tx, workspaceId, S.assets, AccessLevel.WRITE);
      await this.ctx.notifier.notifyMany(tx, managers, {
        workspaceId, kind: 'supply.asset.incident', title: `${number}: ${input.kind.replace(/_/g, ' ')} reported for ${asset.assetTag}`, body: input.description.slice(0, 200),
        actionUrl: pageLink(scope.organizationId, workspaceId, `assets/${input.assetId}`), metadata: { incidentId: id, assetId: input.assetId }, actorId: actor.userId,
      });
      this.ctx.emit(workspaceId, 'scm.asset.incident', { incidentId: id, number, assetId: input.assetId, kind: input.kind });
      return { id, number };
    });
  }

  async listIncidents(actor: Actor, workspaceId: string, status: string | undefined) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets]);
      return tx.query(
        `SELECT i.id, i.number, i.kind, i.status, i.description, i.occurred_on::text AS "occurredOn", i.asset_id AS "assetId", a.asset_tag AS "assetTag",
                a.name AS "assetName", trim(concat_ws(' ', e.first_name, e.last_name)) AS "employeeName", i.resolution, i.maintenance_order_id AS "maintenanceOrderId",
                i.created_at AS "createdAt"
           FROM scm_asset_incidents i JOIN peo_assets a ON a.id = i.asset_id LEFT JOIN peo_employees e ON e.id = i.employee_id
          WHERE i.workspace_id = $1 AND ($2::text IS NULL OR i.status = $2) ORDER BY i.created_at DESC LIMIT 300`,
        [workspaceId, status ?? null],
      );
    });
  }

  async resolveIncident(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof incidentResolveBody> & { createMaintenance?: boolean }) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      const rows = await tx.query<{ assetId: string; status: string; number: string; assignmentId: string | null; reportedBy: string; kind: string }>(
        `SELECT asset_id AS "assetId", status, number, assignment_id AS "assignmentId", reported_by AS "reportedBy", kind FROM scm_asset_incidents WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      const inc = rows[0];
      if (!inc) throw new NotFoundError('Incident', id);
      if (['resolved', 'rejected'].includes(inc.status)) throw new ConflictError('INCIDENT_CLOSED', `${inc.number} is already ${inc.status}`);
      let maintenance: { id: string; number: string } | null = null;
      if (input.createMaintenance) {
        if (!this.maintenanceFromIncident) throw new ConflictError('MAINTENANCE_UNAVAILABLE', 'Maintenance is not available');
        maintenance = await this.maintenanceFromIncident(tx, scope, id);
        await tx.query(`UPDATE scm_asset_incidents SET maintenance_order_id = $2 WHERE id = $1`, [id, maintenance.id]);
      }
      const final = input.status !== 'in_progress';
      await tx.query(
        `UPDATE scm_asset_incidents SET status = $2, resolution = $3, resolved_by = CASE WHEN $4 THEN $5::uuid ELSE resolved_by END,
                resolved_at = CASE WHEN $4 THEN now() ELSE resolved_at END, updated_at = now() WHERE id = $1`,
        [id, input.status, input.resolution, final, actor.userId],
      );
      if (input.markAsset !== 'none') {
        const asset = await this.lockAsset(tx, workspaceId, inc.assetId);
        if (input.markAsset === 'lost') {
          await tx.query(`UPDATE scm_asset_assignments SET status = 'lost', updated_at = now() WHERE asset_id = $1 AND status = ANY($2::text[])`, [inc.assetId, OPEN_ASSIGNMENT]);
          await tx.query(`UPDATE scm_asset_recovery_lines SET status = 'missing', resolved_at = now(), resolved_by = $2, note = $3 WHERE assignment_id = $1 AND status = 'pending'`, [inc.assignmentId, actor.userId, `Lost — ${inc.number}`]);
          await tx.query(`UPDATE peo_assets SET status = 'lost', assigned_to = NULL, updated_at = now() WHERE id = $1`, [inc.assetId]);
        } else {
          await tx.query(`UPDATE peo_assets SET status = $2, condition = CASE WHEN $2 = 'damaged' THEN 'damaged' ELSE condition END, updated_at = now() WHERE id = $1`, [inc.assetId, input.markAsset]);
        }
        await this.event(tx, workspaceId, inc.assetId, `marked_${input.markAsset}`, actor.userId, `${asset.assetTag} marked ${input.markAsset} (${inc.number})`);
      }
      await auditOf(tx, scope, 'asset_incident', id, input.status, input, inc.number);
      await this.ctx.notifier.notify(tx, {
        userId: inc.reportedBy, workspaceId, kind: 'supply.asset.incident_update', title: `${inc.number} is ${input.status.replace(/_/g, ' ')}`, body: input.resolution,
        actionUrl: '/people/resources', metadata: { incidentId: id }, actorId: actor.userId,
      });
      return { id, maintenance };
    });
  }

  // --- Depreciation -------------------------------------------------------------------------
  /** Posts monthly depreciation up to the last completed month (idempotent per asset + period). */
  async runDepreciation(workspaceId: string, throughIso?: string): Promise<number> {
    const through = throughIso ?? lastMonthEnd();
    return this.ctx.sql.run(async (tx) => {
      const assets = await tx.query<{ id: string; cost: number; salvage: number; life: number; method: string; accumulated: number; from: string }>(
        `SELECT id, purchase_value::float AS cost, coalesce(salvage_value, 0)::float AS salvage, useful_life_months AS life, depreciation_method AS method,
                accumulated_depreciation::float AS accumulated, coalesce(depreciated_through, (date_trunc('month', purchase_date) - interval '1 day')::date)::text AS "from"
           FROM peo_assets
          WHERE workspace_id = $1 AND deleted_at IS NULL AND depreciation_method <> 'none' AND purchase_value > 0 AND useful_life_months > 0
            AND purchase_date IS NOT NULL AND status NOT IN ('disposed') AND coalesce(depreciated_through, '1900-01-01') < $2::date
          FOR UPDATE SKIP LOCKED`,
        [workspaceId, through],
      );
      if (assets.length === 0) return 0;
      const rows: unknown[][] = [];
      const schedules = assets.map((a) => {
        const s = depreciationSchedule(a, through);
        for (const p of s.periods) rows.push([randomUUID(), workspaceId, a.id, p.periodEnd, a.method, p.opening, p.amount, p.closing, p.accumulated]);
        return s;
      });
      const inserted = await bulkInsert(
        tx,
        'scm_asset_depreciation',
        ['id', 'workspace_id', 'asset_id', 'period_end', 'method', 'opening_value', 'amount', 'closing_value', 'accumulated'],
        rows,
        'ON CONFLICT (asset_id, period_end) DO NOTHING RETURNING id',
      );
      await tx.query(
        `UPDATE peo_assets a SET accumulated_depreciation = u.acc, current_value = greatest(a.purchase_value - u.acc, 0), depreciated_through = u.through, updated_at = now()
           FROM unnest($1::uuid[], $2::numeric[], $3::date[]) AS u(id, acc, through) WHERE a.id = u.id`,
        [assets.map((a) => a.id), schedules.map((s) => s.accumulated), schedules.map((s) => s.through)],
      );
      return inserted.length;
    });
  }

  // --- Disposal ---------------------------------------------------------------------------------
  async requestDisposal(actor: Actor, workspaceId: string, assetId: string, input: z.infer<typeof disposalBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.UPDATE);
      const asset = await this.lockAsset(tx, workspaceId, assetId);
      if (['disposed', 'pending_disposal'].includes(asset.status)) throw new ConflictError('ASSET_STATE', `${asset.assetTag} is already ${asset.status.replace(/_/g, ' ')}`);
      const open = await tx.query(`SELECT 1 AS x FROM scm_asset_assignments WHERE asset_id = $1 AND status = ANY($2::text[]) LIMIT 1`, [assetId, OPEN_ASSIGNMENT]);
      if (open.length > 0) throw new ConflictError('ASSET_ASSIGNED', 'Recover the asset from its assignee before disposing of it');
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'disposal', scope.settings.prefixes);
      const book = money(asset.currentValue ?? 0);
      await tx.query(
        `INSERT INTO scm_asset_disposals (id, organization_id, workspace_id, number, asset_id, method, reason, book_value, proceeds, gain_loss, buyer, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending_approval',$12)`,
        [id, scope.organizationId, workspaceId, number, assetId, input.method, input.reason, book, input.proceeds, money(input.proceeds - book), input.buyer ?? null, actor.userId],
      );
      await tx.query(`UPDATE peo_assets SET status = 'pending_disposal', notes = concat_ws(E'\\n', notes, $2::text), updated_at = now() WHERE id = $1`, [assetId, `Status before disposal: ${asset.status}`]);
      await this.event(tx, workspaceId, assetId, 'disposal_requested', actor.userId, `${number}: ${input.method}`, { disposalId: id, previousStatus: asset.status });
      const result = await this.ctx.approvals.submit(tx, {
        organizationId: scope.organizationId, workspaceId, entityType: APPROVAL_TYPES.disposal, entityId: id, entityRef: number,
        title: `${number}: dispose ${asset.assetTag} (${input.method})`, amount: book, currency: scope.settings.baseCurrency,
        context: { method: input.method, bookValue: book, proceeds: input.proceeds }, requestedBy: actor.userId, requesterEmployeeId: scope.selfEmployeeId,
        actionUrl: pageLink(scope.organizationId, workspaceId, `assets/${assetId}`),
      });
      if (result.status === 'pending') await tx.query(`UPDATE scm_asset_disposals SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
      await auditOf(tx, scope, 'asset_disposal', id, 'requested', input, number);
      return { id, number };
    });
  }

  readonly onDisposalDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const rows = await tx.query<{ assetId: string; status: string; number: string }>(`SELECT asset_id AS "assetId", status, number FROM scm_asset_disposals WHERE id = $1 FOR UPDATE`, [request.entityId]);
    const d = rows[0];
    if (!d || d.status !== 'pending_approval') return;
    if (outcome === 'approved') {
      await tx.query(`UPDATE scm_asset_disposals SET status = 'approved', approval_request_id = $2, updated_at = now() WHERE id = $1`, [request.entityId, request.id]);
      await this.event(tx, request.workspaceId, d.assetId, 'disposal_approved', actorId, `${d.number} approved`);
      return;
    }
    const prev = await tx.query<{ previous: string | null }>(
      `SELECT data->>'previousStatus' AS previous FROM scm_asset_events WHERE asset_id = $1 AND event = 'disposal_requested' ORDER BY created_at DESC LIMIT 1`,
      [d.assetId],
    );
    await tx.query(`UPDATE scm_asset_disposals SET status = $2, approval_request_id = $3, updated_at = now() WHERE id = $1`, [request.entityId, outcome === 'rejected' ? 'rejected' : 'cancelled', request.id]);
    await tx.query(`UPDATE peo_assets SET status = $2, updated_at = now() WHERE id = $1 AND status = 'pending_disposal'`, [d.assetId, prev[0]?.previous ?? 'available']);
    await this.event(tx, request.workspaceId, d.assetId, 'disposal_rejected', actorId, comment ?? `${d.number} not approved`);
  };

  async completeDisposal(actor: Actor, workspaceId: string, disposalId: string, input: { disposedOn?: string; proceeds?: number; buyer?: string | null }) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.capAssetDispose, AccessLevel.WRITE, 'Completing disposals needs the asset disposal permission');
      const rows = await tx.query<{ assetId: string; status: string; number: string; book: number; proceeds: number }>(
        `SELECT asset_id AS "assetId", status, number, book_value::float AS book, proceeds::float AS proceeds FROM scm_asset_disposals WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [disposalId, workspaceId],
      );
      const d = rows[0];
      if (!d) throw new NotFoundError('Disposal', disposalId);
      if (d.status !== 'approved') throw new ConflictError('DISPOSAL_STATE', 'Only approved disposals can be completed');
      const asset = await this.lockAsset(tx, workspaceId, d.assetId);
      const book = money(asset.currentValue ?? d.book);
      const proceeds = input.proceeds ?? d.proceeds;
      await tx.query(
        `UPDATE scm_asset_disposals SET status = 'completed', disposed_on = $2, book_value = $3, proceeds = $4, gain_loss = $5, buyer = coalesce($6, buyer), updated_at = now() WHERE id = $1`,
        [disposalId, input.disposedOn ?? todayIso(), book, proceeds, money(proceeds - book), input.buyer ?? null],
      );
      await tx.query(`UPDATE peo_assets SET status = 'disposed', current_value = 0, retired_at = now(), assigned_to = NULL, updated_at = now() WHERE id = $1`, [d.assetId]);
      await tx.query(`UPDATE scm_license_seats SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE asset_id = $1 AND status = 'active'`, [d.assetId, actor.userId]);
      await tx.query(`UPDATE scm_maintenance_plans SET is_active = false, updated_at = now() WHERE asset_id = $1`, [d.assetId]);
      await this.event(tx, workspaceId, d.assetId, 'disposed', actor.userId, `${d.number} completed (gain/loss ${money(proceeds - book)})`);
      await auditOf(tx, scope, 'asset_disposal', disposalId, 'completed', { book, proceeds }, d.number);
    });
  }

  // --- Licenses ---------------------------------------------------------------------------------
  async licenses(actor: Actor, workspaceId: string, query: { filter?: string; page?: number; pageSize?: number } = {}) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.licenses);
      this.ctx.access.requireAny(scope, [S.licenses]);
      const cost = this.ctx.access.canSeeCost(scope);
      const used = `(SELECT count(*)::int FROM scm_license_seats s WHERE s.license_id = l.id AND s.status = 'active')`;
      const select = `SELECT l.id, l.name, l.publisher, l.vendor_id AS "vendorId", v.name AS "vendorName", l.license_type AS "licenseType", l.license_key_hint AS "licenseKeyHint",
                l.total_seats AS "totalSeats", ${cost ? 'l.cost::float' : 'NULL::float'} AS cost, l.currency, l.billing_cycle AS "billingCycle",
                l.start_date::text AS "startDate", l.expiry_date::text AS "expiryDate", l.renewal_date::text AS "renewalDate", l.auto_renew AS "autoRenew", l.status,
                ${used} AS "usedSeats",
                (SELECT count(*)::int FROM scm_license_seats s JOIN peo_employees e ON e.id = s.employee_id
                  WHERE s.license_id = l.id AND s.status = 'active' AND (e.status = 'terminated' OR e.deleted_at IS NOT NULL)) AS "leaverSeats"
           FROM scm_software_licenses l LEFT JOIN scm_vendors v ON v.id = l.vendor_id`;
      const filter =
        query.filter === 'renewing'
          ? `AND coalesce(l.renewal_date, l.expiry_date) IS NOT NULL AND coalesce(l.renewal_date, l.expiry_date) <= CURRENT_DATE + 30`
          : query.filter === 'idle'
            ? `AND l.license_type <> 'site' AND ${used} < l.total_seats`
            : query.filter === 'full'
              ? `AND l.license_type <> 'site' AND ${used} >= l.total_seats`
              : '';
      if (query.page === undefined) {
        return tx.query(`${select} WHERE l.workspace_id = $1 AND l.deleted_at IS NULL ${filter} ORDER BY l.name`, [workspaceId]);
      }
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `${select} WHERE l.workspace_id = $1 AND l.deleted_at IS NULL ${filter} ORDER BY l.name LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [workspaceId],
      );
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_software_licenses l WHERE l.workspace_id = $1 AND l.deleted_at IS NULL ${filter}`, [workspaceId]);
      const live = await tx.query<{ licenseType: string; totalSeats: number; usedSeats: number; cost: number | null; billingCycle: string; currency: string; renewalDate: string | null; expiryDate: string | null }>(
        `SELECT l.license_type AS "licenseType", l.total_seats AS "totalSeats", ${used} AS "usedSeats", ${cost ? 'l.cost::float' : 'NULL::float'} AS cost,
                l.billing_cycle AS "billingCycle", l.currency, l.renewal_date::text AS "renewalDate", l.expiry_date::text AS "expiryDate"
           FROM scm_software_licenses l WHERE l.workspace_id = $1 AND l.deleted_at IS NULL AND l.status = 'active'`,
        [workspaceId],
      );
      const perYear: Record<string, number> = { monthly: 12, quarterly: 4, annual: 1, one_time: 0 };
      const counted = live.filter((l) => l.licenseType !== 'site');
      const summary = {
        live: live.length,
        yearly: live.reduce((s, l) => s + (l.cost ?? 0) * (perYear[l.billingCycle] ?? 0), 0),
        seats: counted.reduce((s, l) => s + l.totalSeats, 0),
        used: counted.reduce((s, l) => s + l.usedSeats, 0),
        idleSpend: counted.reduce((s, l) => (l.totalSeats ? s + ((l.cost ?? 0) * (perYear[l.billingCycle] ?? 0) * (l.totalSeats - l.usedSeats)) / l.totalSeats : s), 0),
        renewing: 0,
        currency: live[0]?.currency ?? null,
      };
      const upcoming = await tx.query<Record<string, unknown>>(
        `${select} WHERE l.workspace_id = $1 AND l.deleted_at IS NULL
            AND coalesce(l.renewal_date, l.expiry_date) IS NOT NULL
            AND coalesce(l.renewal_date, l.expiry_date) <= CURRENT_DATE + 30
          ORDER BY coalesce(l.renewal_date, l.expiry_date), l.name LIMIT 24`,
        [workspaceId],
      );
      const [renewing] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM scm_software_licenses l
          WHERE l.workspace_id = $1 AND l.deleted_at IS NULL
            AND coalesce(l.renewal_date, l.expiry_date) IS NOT NULL
            AND coalesce(l.renewal_date, l.expiry_date) <= CURRENT_DATE + 30`,
        [workspaceId],
      );
      return { ...paged(rows, count?.n ?? 0, page), summary: { ...summary, renewing: renewing?.n ?? 0 }, upcoming };
    });
  }

  async license(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.licenses);
      this.ctx.access.requireAny(scope, [S.licenses]);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT l.*, l.cost::float AS cost, l.purchase_date::text AS purchase_date, l.start_date::text AS start_date, l.expiry_date::text AS expiry_date,
                l.renewal_date::text AS renewal_date
           FROM scm_software_licenses l WHERE l.id = $1 AND l.workspace_id = $2 AND l.deleted_at IS NULL`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('License', id);
      const seats = await tx.query(
        `SELECT s.id, s.assignee_type AS "assigneeType", s.employee_id AS "employeeId", trim(concat_ws(' ', e.first_name, e.last_name)) AS "employeeName",
                (e.status = 'terminated' OR e.deleted_at IS NOT NULL) AS "holderLeft",
                s.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName", s.status, s.assigned_at AS "assignedAt", s.revoked_at AS "revokedAt"
           FROM scm_license_seats s LEFT JOIN peo_employees e ON e.id = s.employee_id LEFT JOIN peo_assets a ON a.id = s.asset_id
          WHERE s.license_id = $1 ORDER BY s.status, s.assigned_at DESC`,
        [id],
      );
      return { ...camel(rows[0]), seats };
    });
  }

  async saveLicense(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof licenseBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.licenses);
      this.ctx.access.require(scope, S.licenses, AccessLevel.WRITE);
      if (input.startDate && input.expiryDate && input.expiryDate < input.startDate) throw new ValidationError({ expiryDate: 'Expiry is before the start date' });
      const values = [input.name, input.publisher ?? null, input.vendorId ?? null, input.licenseType, input.licenseKeyHint ?? null, input.totalSeats, input.cost,
        input.currency ?? scope.settings.baseCurrency, input.billingCycle, input.purchaseDate ?? null, input.startDate ?? null, input.expiryDate ?? null,
        input.renewalDate ?? input.expiryDate ?? null, input.autoRenew, input.contractId ?? null, input.poId ?? null, input.notes ?? null];
      if (id) {
        await tx.query(`SELECT id FROM scm_software_licenses WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
        const used = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_license_seats WHERE license_id = $1 AND status = 'active'`, [id]);
        if (['per_seat', 'per_device', 'concurrent'].includes(input.licenseType) && (used[0]?.n ?? 0) > input.totalSeats) {
          throw new ConflictError('LICENSE_SEATS_IN_USE', `${used[0]?.n} seats are assigned; revoke some before reducing the total`);
        }
        const rows = await tx.query(
          `UPDATE scm_software_licenses SET name = $3, publisher = $4, vendor_id = $5, license_type = $6, license_key_hint = $7, total_seats = $8, cost = $9, currency = $10,
                  billing_cycle = $11, purchase_date = $12, start_date = $13, expiry_date = $14, renewal_date = $15, auto_renew = $16, contract_id = $17, po_id = $18, notes = $19,
                  status = CASE WHEN $14::date IS NOT NULL AND $14::date < CURRENT_DATE THEN 'expired' WHEN status = 'expired' THEN 'active' ELSE status END, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
          [id, workspaceId, ...values],
        );
        if (rows.length === 0) throw new NotFoundError('License', id);
      } else {
        id = randomUUID();
        await tx.query(
          `INSERT INTO scm_software_licenses (id, organization_id, workspace_id, name, publisher, vendor_id, license_type, license_key_hint, total_seats, cost, currency,
                                              billing_cycle, purchase_date, start_date, expiry_date, renewal_date, auto_renew, contract_id, po_id, notes, status, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                   CASE WHEN $15::date IS NOT NULL AND $15::date < CURRENT_DATE THEN 'expired' ELSE 'active' END,$21)`,
          [id, scope.organizationId, workspaceId, ...values, actor.userId],
        );
      }
      await auditOf(tx, scope, 'license', id, 'saved', { name: input.name, seats: input.totalSeats }, input.name);
      return { id };
    });
  }

  async assignSeat(actor: Actor, workspaceId: string, licenseId: string, input: z.infer<typeof seatBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.licenses);
      this.ctx.access.require(scope, S.licenses, AccessLevel.WRITE);
      const rows = await tx.query<{ totalSeats: number; status: string; name: string; type: string; expiry: string | null }>(
        `SELECT total_seats AS "totalSeats", status, name, license_type AS type, expiry_date::text AS expiry FROM scm_software_licenses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [licenseId, workspaceId],
      );
      const l = rows[0];
      if (!l) throw new NotFoundError('License', licenseId);
      if (l.status !== 'active' || (l.expiry && l.expiry < todayIso())) throw new ConflictError('LICENSE_INACTIVE', `${l.name} is not active`);
      const used = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_license_seats WHERE license_id = $1 AND status = 'active'`, [licenseId]);
      if (l.type !== 'site' && (used[0]?.n ?? 0) >= l.totalSeats) throw new ConflictError('LICENSE_FULL', `All ${l.totalSeats} seats of ${l.name} are in use`);
      if (input.assigneeType === 'employee') {
        if (!input.employeeId) throw new ValidationError({ employeeId: 'Choose the employee' });
        const emp = await tx.query<{ status: string }>(`SELECT status FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.employeeId, workspaceId]);
        if (!emp[0] || emp[0].status === 'terminated') throw new ValidationError({ employeeId: 'Unknown or departed employee' });
      } else {
        if (!input.assetId) throw new ValidationError({ assetId: 'Choose the device' });
        await this.lockAsset(tx, workspaceId, input.assetId);
      }
      const id = randomUUID();
      try {
        await tx.query(
          `INSERT INTO scm_license_seats (id, workspace_id, license_id, assignee_type, employee_id, asset_id, status, assigned_at, assigned_by) VALUES ($1,$2,$3,$4,$5,$6,'active',now(),$7)`,
          [id, workspaceId, licenseId, input.assigneeType, input.assigneeType === 'employee' ? input.employeeId : null, input.assigneeType === 'asset' ? input.assetId : null, actor.userId],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new ConflictError('SEAT_ALREADY_ASSIGNED', `This ${input.assigneeType} already has a ${l.name} seat`);
        throw error;
      }
      if (input.assetId) await this.event(tx, workspaceId, input.assetId, 'license_assigned', actor.userId, l.name, { licenseId });
      await auditOf(tx, scope, 'license', licenseId, 'seat_assigned', input, l.name);
      return { id };
    });
  }

  async revokeSeat(actor: Actor, workspaceId: string, seatId: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.licenses);
      this.ctx.access.require(scope, S.licenses, AccessLevel.WRITE);
      const rows = await tx.query<{ licenseId: string; employeeId: string | null }>(
        `UPDATE scm_license_seats SET status = 'revoked', revoked_at = now(), revoked_by = $3 WHERE id = $1 AND workspace_id = $2 AND status = 'active'
         RETURNING license_id AS "licenseId", employee_id AS "employeeId"`,
        [seatId, workspaceId, actor.userId],
      );
      if (!rows[0]) throw new ConflictError('SEAT_STATE', 'That seat is not active');
      await tx.query(`UPDATE scm_asset_recovery_lines SET status = 'revoked', resolved_at = now(), resolved_by = $2 WHERE license_seat_id = $1 AND status = 'pending'`, [seatId, actor.userId]);
      await this.refreshRecoveries(tx, workspaceId, rows[0].employeeId, actor.userId);
      await auditOf(tx, scope, 'license', rows[0].licenseId, 'seat_revoked', { seatId });
    });
  }

  // --- Physical asset audits ---------------------------------------------------------------------
  async audits(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets]);
      return tx.query(
        `SELECT a.id, a.number, a.name, a.status, a.started_at AS "startedAt", a.completed_at AS "completedAt",
                count(l.id)::int AS total, count(l.id) FILTER (WHERE l.result = 'found')::int AS found,
                count(l.id) FILTER (WHERE l.result = 'missing')::int AS missing, count(l.id) FILTER (WHERE l.result = 'mismatch')::int AS mismatch
           FROM scm_asset_audits a LEFT JOIN scm_asset_audit_lines l ON l.audit_id = a.id WHERE a.workspace_id = $1 GROUP BY a.id ORDER BY a.started_at DESC`,
        [workspaceId],
      );
    });
  }

  async createAudit(actor: Actor, workspaceId: string, input: z.infer<typeof assetAuditBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'asset_audit', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_asset_audits (id, organization_id, workspace_id, number, name, work_location_id, warehouse_id, asset_category_id, status, started_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'in_progress',now(),$9)`,
        [id, scope.organizationId, workspaceId, number, input.name, input.workLocationId ?? null, input.warehouseId ?? null, input.assetCategoryId ?? null, actor.userId],
      );
      const lines = await tx.query<{ n: number }>(
        `WITH ins AS (
           INSERT INTO scm_asset_audit_lines (id, audit_id, asset_id, expected_where, result)
           SELECT gen_random_uuid(), $1, a.id,
                  concat_ws(' · ', wl.name, w.name, a.physical_location, CASE WHEN e.id IS NOT NULL THEN 'with ' || trim(concat_ws(' ', e.first_name, e.last_name)) END),
                  'pending'
             FROM peo_assets a LEFT JOIN peo_locations wl ON wl.id = a.work_location_id LEFT JOIN scm_warehouses w ON w.id = a.warehouse_id
             LEFT JOIN peo_employees e ON e.id = a.assigned_to
            WHERE a.workspace_id = $2 AND a.deleted_at IS NULL AND a.status NOT IN ('disposed','lost')
              AND ($3::uuid IS NULL OR a.work_location_id = $3) AND ($4::uuid IS NULL OR a.warehouse_id = $4) AND ($5::uuid IS NULL OR a.asset_category_id = $5)
           RETURNING 1)
         SELECT count(*)::int AS n FROM ins`,
        [id, workspaceId, input.workLocationId ?? null, input.warehouseId ?? null, input.assetCategoryId ?? null],
      );
      if ((lines[0]?.n ?? 0) === 0) throw new ValidationError({ scope: 'No assets match this audit scope' });
      await auditOf(tx, scope, 'asset_audit', id, 'started', { assets: lines[0]?.n }, number);
      return { id, number, assets: lines[0]?.n ?? 0 };
    });
  }

  async getAudit(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.requireAny(scope, [S.assets]);
      const rows = await tx.query<Record<string, unknown>>(`SELECT id, number, name, status, started_at AS "startedAt", completed_at AS "completedAt" FROM scm_asset_audits WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Asset audit', id);
      const lines = await tx.query(
        `SELECT l.id, l.asset_id AS "assetId", a.asset_tag AS "assetTag", a.name AS "assetName", l.expected_where AS "expectedWhere", l.result, l.found_where AS "foundWhere",
                l.condition, l.scanned_at AS "scannedAt", l.note
           FROM scm_asset_audit_lines l JOIN peo_assets a ON a.id = l.asset_id WHERE l.audit_id = $1 ORDER BY l.result, a.asset_tag`,
        [id],
      );
      return { ...rows[0], lines };
    });
  }

  async scanAudit(actor: Actor, workspaceId: string, auditId: string, input: z.infer<typeof auditScanBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      const audits = await tx.query<{ status: string }>(`SELECT status FROM scm_asset_audits WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [auditId, workspaceId]);
      if (audits[0]?.status !== 'in_progress') throw new ConflictError('AUDIT_STATE', 'This audit is not in progress');
      const code = this.ctx.integrations.barcode.normalise(input.code);
      const token = /^zinx:asset:(.+)$/.exec(code)?.[1] ?? /\/s\/([A-Za-z0-9_-]+)$/.exec(code)?.[1] ?? code;
      const found = await tx.query<{ id: string; assetTag: string }>(
        `SELECT id, asset_tag AS "assetTag" FROM peo_assets WHERE workspace_id = $1 AND deleted_at IS NULL
            AND (qr_token = $2 OR lower(asset_tag) = lower($2) OR lower(serial_number) = lower($2) OR id::text = $2) LIMIT 1`,
        [workspaceId, token],
      );
      const asset = found[0];
      if (!asset) throw new NotFoundError('Asset', token);
      const line = await tx.query<{ id: string; expected: string | null }>(`SELECT id, expected_where AS expected FROM scm_asset_audit_lines WHERE audit_id = $1 AND asset_id = $2 FOR UPDATE`, [auditId, asset.id]);
      const mismatch = Boolean(input.foundWhere && line[0]?.expected && !line[0].expected.toLowerCase().includes(input.foundWhere.toLowerCase()));
      if (line[0]) {
        await tx.query(
          `UPDATE scm_asset_audit_lines SET result = $2, found_where = $3, condition = $4, scanned_at = now(), scanned_by = $5, note = $6 WHERE id = $1`,
          [line[0].id, mismatch ? 'mismatch' : 'found', input.foundWhere ?? null, input.condition ?? null, actor.userId, input.note ?? null],
        );
      } else {
        await tx.query(
          `INSERT INTO scm_asset_audit_lines (id, audit_id, asset_id, expected_where, result, found_where, condition, scanned_at, scanned_by, note)
           VALUES ($1,$2,$3,'Not expected in this audit','mismatch',$4,$5,now(),$6,$7)`,
          [randomUUID(), auditId, asset.id, input.foundWhere ?? null, input.condition ?? null, actor.userId, input.note ?? null],
        );
      }
      if (input.condition) await tx.query(`UPDATE peo_assets SET condition = $2, updated_at = now() WHERE id = $1`, [asset.id, input.condition]);
      await this.event(tx, workspaceId, asset.id, 'audited', actor.userId, `Verified in audit${input.foundWhere ? ` at ${input.foundWhere}` : ''}`, { auditId });
      return { assetId: asset.id, assetTag: asset.assetTag, result: mismatch || !line[0] ? 'mismatch' : 'found' };
    });
  }

  async completeAudit(actor: Actor, workspaceId: string, auditId: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.WRITE);
      const rows = await tx.query<{ number: string }>(`UPDATE scm_asset_audits SET status = 'completed', completed_at = now() WHERE id = $1 AND workspace_id = $2 AND status = 'in_progress' RETURNING number`, [auditId, workspaceId]);
      if (!rows[0]) throw new ConflictError('AUDIT_STATE', 'This audit is not in progress');
      const missing = await tx.query<{ n: number }>(`WITH u AS (UPDATE scm_asset_audit_lines SET result = 'missing' WHERE audit_id = $1 AND result = 'pending' RETURNING 1) SELECT count(*)::int AS n FROM u`, [auditId]);
      await auditOf(tx, scope, 'asset_audit', auditId, 'completed', { missing: missing[0]?.n ?? 0 }, rows[0].number);
      if ((missing[0]?.n ?? 0) > 0) {
        const managers = await holdersOf(tx, workspaceId, S.assets, AccessLevel.UPDATE);
        await this.ctx.notifier.notifyMany(tx, managers, {
          workspaceId, kind: 'supply.asset_audit.missing', title: `Audit ${rows[0].number}: ${missing[0]?.n} asset(s) not found`, body: 'Investigate and resolve the missing assets.',
          actionUrl: pageLink(scope.organizationId, workspaceId, `assets/audits/${auditId}`), metadata: { auditId }, actorId: actor.userId,
        });
      }
      return { id: auditId, missing: missing[0]?.n ?? 0 };
    });
  }

  // --- Employee self-service ------------------------------------------------------------------------
  async myResources(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.myResources);
      const emp = scope.selfEmployeeId;
      if (!emp) return { employeeId: null, assets: [], pendingAcknowledgements: [], licenses: [], incidents: [], requisitions: [], issues: [], recovery: null };
      const [assets, acks, licenses, incidents, requisitions, issues, recovery] = await Promise.all([
        tx.query(
          `SELECT s.id AS "assignmentId", s.status, s.assigned_at AS "assignedAt", s.expected_return_on::text AS "expectedReturnOn", s.condition_out AS "conditionOut",
                  a.id AS "assetId", a.asset_tag AS "assetTag", a.name, a.category, c.name AS "categoryName", a.serial_number AS "serialNumber", a.manufacturer, a.model,
                  a.warranty_end::text AS "warrantyEnd", a.condition, a.qr_token AS "qrToken"
             FROM scm_asset_assignments s JOIN peo_assets a ON a.id = s.asset_id LEFT JOIN scm_asset_categories c ON c.id = a.asset_category_id
            WHERE s.employee_id = $1 AND s.status IN ('pending_acknowledgement','active','return_requested') ORDER BY s.assigned_at DESC`,
          [emp],
        ),
        tx.query(
          `SELECT k.id, k.assignment_id AS "assignmentId", k.terms, a.asset_tag AS "assetTag", a.name, s.condition_out AS "conditionOut", k.created_at AS "createdAt"
             FROM scm_asset_acknowledgements k JOIN scm_asset_assignments s ON s.id = k.assignment_id JOIN peo_assets a ON a.id = s.asset_id
            WHERE k.employee_id = $1 AND k.status = 'pending'`,
          [emp],
        ),
        tx.query(
          `SELECT s.id, l.name, l.publisher, l.expiry_date::text AS "expiryDate", s.assigned_at AS "assignedAt"
             FROM scm_license_seats s JOIN scm_software_licenses l ON l.id = s.license_id WHERE s.employee_id = $1 AND s.status = 'active' ORDER BY l.name`,
          [emp],
        ),
        tx.query(
          `SELECT i.id, i.number, i.kind, i.status, i.description, i.resolution, a.asset_tag AS "assetTag", i.created_at AS "createdAt"
             FROM scm_asset_incidents i JOIN peo_assets a ON a.id = i.asset_id WHERE i.reported_by = $1 OR i.employee_id = $2 ORDER BY i.created_at DESC LIMIT 50`,
          [scope.userId, emp],
        ),
        tx.query(
          `SELECT r.id, r.number, r.title, r.kind, r.status, r.priority, r.estimated_total::float AS "estimatedTotal", r.currency, r.created_at AS "createdAt",
                  r.required_by::text AS "requiredBy"
             FROM scm_requisitions r WHERE (r.requester_user_id = $1 OR r.requester_employee_id = $2) AND r.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 50`,
          [scope.userId, emp],
        ),
        tx.query(
          `SELECT i.id, i.number, i.status, i.source_ref AS "sourceRef", i.issued_at AS "issuedAt", w.name AS "warehouseName"
             FROM scm_stock_issues i JOIN scm_warehouses w ON w.id = i.warehouse_id WHERE i.recipient_employee_id = $1 ORDER BY i.created_at DESC LIMIT 30`,
          [emp],
        ),
        tx.query(
          `SELECT r.id, r.status, (SELECT json_agg(json_build_object('id', l.id, 'label', l.label, 'type', l.line_type, 'status', l.status) ORDER BY l.label)
                                     FROM scm_asset_recovery_lines l WHERE l.recovery_id = r.id) AS lines
             FROM scm_asset_recoveries r WHERE r.employee_id = $1 AND r.status = 'open' LIMIT 1`,
          [emp],
        ),
      ]);
      return { employeeId: emp, assets, pendingAcknowledgements: acks, licenses, incidents, requisitions, issues, recovery: recovery[0] ?? null };
    });
  }

  /** Read-only list of assets an HR or manager user can see for an employee (used by offboarding UIs). */
  async employeeHoldings(actor: Actor, workspaceId: string, employeeId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, 'people.offboarding');
      if (!scope.isHr && !this.ctx.access.can(scope, S.assets, AccessLevel.READ)) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You cannot view employee assets');
      return this.holdingsTx(tx, employeeId);
    });
  }

  private holdingsTx(tx: SqlExecutor, employeeId: string) {
    return tx.query<{ kind: 'asset' | 'license'; id: string; assignmentId: string | null; seatId: string | null; label: string; status: string }>(
      `SELECT 'asset' AS kind, a.id, s.id AS "assignmentId", NULL::uuid AS "seatId", a.asset_tag || ' · ' || a.name AS label, s.status
         FROM scm_asset_assignments s JOIN peo_assets a ON a.id = s.asset_id WHERE s.employee_id = $1 AND s.status = ANY($2::text[])
       UNION ALL
       SELECT 'asset', a.id, NULL, NULL, a.asset_tag || ' · ' || a.name, 'legacy'
         FROM peo_assets a WHERE a.assigned_to = $1 AND a.deleted_at IS NULL AND a.status = 'assigned'
          AND NOT EXISTS (SELECT 1 FROM scm_asset_assignments s WHERE s.asset_id = a.id AND s.status = ANY($2::text[]))
       UNION ALL
       SELECT 'license', l.id, NULL, s.id, l.name || ' (licence seat)', s.status
         FROM scm_license_seats s JOIN scm_software_licenses l ON l.id = s.license_id WHERE s.employee_id = $1 AND s.status = 'active'`,
      [employeeId, OPEN_ASSIGNMENT],
    );
  }

  // --- Offboarding asset recovery --------------------------------------------------------------------
  /**
   * Opens (or refreshes) the recovery checklist for an offboarding: every asset assignment
   * (including assets assigned through the legacy People asset register) and licence seat.
   */
  async syncRecovery(tx: SqlExecutor, workspaceId: string, workflowId: string, employeeId: string, actorUserId: string | null): Promise<{ id: string; pending: number; labels: string[] }> {
    // Create-or-get, then lock: concurrent syncs for one workflow serialise on this row instead of racing the unique key.
    await tx.query(
      `INSERT INTO scm_asset_recoveries (id, workspace_id, workflow_id, employee_id, status) VALUES ($1,$2,$3,$4,'open') ON CONFLICT (workflow_id) DO NOTHING`,
      [randomUUID(), workspaceId, workflowId, employeeId],
    );
    const [recovery] = await tx.query<{ id: string; status: string }>(`SELECT id, status FROM scm_asset_recoveries WHERE workflow_id = $1 FOR UPDATE`, [workflowId]);
    const recoveryId = recovery!.id;
    if (recovery!.status === 'cancelled') await tx.query(`UPDATE scm_asset_recoveries SET status = 'open', updated_at = now() WHERE id = $1`, [recoveryId]);

    const holdings = await this.holdingsTx(tx, employeeId);
    const lines = await tx.query<{ assignmentId: string | null; seatId: string | null }>(
      `SELECT assignment_id AS "assignmentId", license_seat_id AS "seatId" FROM scm_asset_recovery_lines WHERE recovery_id = $1`,
      [recoveryId],
    );
    const tracked = new Set(lines.flatMap((l) => [l.assignmentId, l.seatId].filter((x): x is string => x !== null)));
    const adopted: unknown[][] = [];
    const newLines: unknown[][] = [];
    const toRequest: string[] = [];
    for (const h of holdings) {
      let assignmentId = h.assignmentId;
      if (h.kind === 'asset' && !assignmentId) {
        // Legacy People-register assignment: adopt it so it can be tracked and returned.
        assignmentId = randomUUID();
        adopted.push([assignmentId, workspaceId, h.id, 'employee', employeeId, 'active', 'Adopted from the People asset register for offboarding']);
      }
      if ((assignmentId && tracked.has(assignmentId)) || (h.seatId && tracked.has(h.seatId))) continue;
      newLines.push([randomUUID(), recoveryId, h.kind, h.kind === 'asset' ? assignmentId : null, h.seatId, h.label, 'pending']);
      if (h.kind === 'asset' && assignmentId) toRequest.push(assignmentId);
    }
    if (adopted.length) {
      await tx.query(
        `INSERT INTO scm_asset_assignments (id, workspace_id, asset_id, assignee_type, employee_id, status, assigned_at, notes)
         SELECT u.id, u.ws, u.asset, u.kind, u.emp, u.status, now(), u.notes
           FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::uuid[], $6::text[], $7::text[]) AS u(id, ws, asset, kind, emp, status, notes)`,
        [0, 1, 2, 3, 4, 5, 6].map((i) => adopted.map((r) => r[i])),
      );
    }
    await bulkInsert(tx, 'scm_asset_recovery_lines', ['id', 'recovery_id', 'line_type', 'assignment_id', 'license_seat_id', 'label', 'status'], newLines);
    if (toRequest.length) {
      await tx.query(
        `UPDATE scm_asset_assignments SET status = 'return_requested', return_notes = coalesce(return_notes, 'Offboarding'), updated_at = now()
          WHERE id = ANY($1::uuid[]) AND status IN ('active','pending_acknowledgement')`,
        [toRequest],
      );
    }
    return this.recomputeRecovery(tx, recoveryId, actorUserId);
  }

  private async recomputeRecovery(tx: SqlExecutor, recoveryId: string, actorUserId: string | null) {
    const lines = await tx.query<{ status: string; label: string }>(`SELECT status, label FROM scm_asset_recovery_lines WHERE recovery_id = $1`, [recoveryId]);
    const pending = lines.filter((l) => l.status === 'pending');
    const exceptions = lines.some((l) => ['missing', 'damaged', 'written_off', 'waived'].includes(l.status));
    const status = pending.length > 0 ? 'open' : exceptions ? 'cleared_with_exceptions' : 'cleared';
    await tx.query(
      `UPDATE scm_asset_recoveries SET status = $2, cleared_by = CASE WHEN $2 <> 'open' THEN coalesce(cleared_by, $3::uuid) ELSE NULL END,
              cleared_at = CASE WHEN $2 <> 'open' THEN coalesce(cleared_at, now()) ELSE NULL END, updated_at = now()
        WHERE id = $1 AND status <> 'cancelled'`,
      [recoveryId, status, actorUserId],
    );
    return { id: recoveryId, pending: pending.length, labels: pending.map((l) => l.label) };
  }

  private async refreshRecoveries(tx: SqlExecutor, workspaceId: string, employeeId: string | null, actorUserId: string) {
    if (!employeeId) return;
    const rows = await tx.query<{ id: string; workflowId: string; before: string }>(
      `SELECT id, workflow_id AS "workflowId", status AS before FROM scm_asset_recoveries WHERE employee_id = $1 AND workspace_id = $2 AND status = 'open'`,
      [employeeId, workspaceId],
    );
    for (const r of rows) {
      const after = await this.recomputeRecovery(tx, r.id, actorUserId);
      if (after.pending === 0) {
        const hr = await holdersOf(tx, workspaceId, 'people.offboarding', AccessLevel.WRITE);
        await this.ctx.notifier.notifyMany(tx, hr, {
          workspaceId, kind: 'supply.recovery.cleared', title: 'Offboarding assets recovered', body: 'All company assets and licences have been returned or resolved.',
          metadata: { workflowId: r.workflowId, recoveryId: r.id },
        });
      }
    }
  }

  async recoveries(actor: Actor, workspaceId: string, status: string | undefined) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.assets);
      if (!this.ctx.access.can(scope, S.assets, AccessLevel.READ) && !scope.isHr) throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You cannot view asset recoveries');
      return tx.query(
        `SELECT r.id, r.workflow_id AS "workflowId", r.employee_id AS "employeeId", trim(concat_ws(' ', e.first_name, e.last_name)) AS "employeeName", r.status,
                r.created_at AS "createdAt", r.cleared_at AS "clearedAt", w.last_working_day::text AS "lastWorkingDay",
                (SELECT json_agg(json_build_object('id', l.id, 'type', l.line_type, 'label', l.label, 'status', l.status, 'assignmentId', l.assignment_id,
                                                   'seatId', l.license_seat_id, 'conditionIn', l.condition_in, 'chargeAmount', l.charge_amount, 'note', l.note) ORDER BY l.label)
                   FROM scm_asset_recovery_lines l WHERE l.recovery_id = r.id) AS lines
           FROM scm_asset_recoveries r JOIN peo_employees e ON e.id = r.employee_id LEFT JOIN peo_workflows w ON w.id = r.workflow_id
          WHERE r.workspace_id = $1 AND ($2::text IS NULL OR r.status = $2) ORDER BY r.created_at DESC LIMIT 200`,
        [workspaceId, status ?? null],
      );
    });
  }

  /** Asset desk resolves a line that will not come back as a normal return. */
  async resolveRecoveryLine(actor: Actor, workspaceId: string, lineId: string, input: z.infer<typeof recoveryLineBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.assets, AccessLevel.UPDATE, 'Resolving recovery exceptions needs asset update rights');
      const rows = await tx.query<{ recoveryId: string; lineType: string; assignmentId: string | null; seatId: string | null; status: string; employeeId: string }>(
        `SELECT l.recovery_id AS "recoveryId", l.line_type AS "lineType", l.assignment_id AS "assignmentId", l.license_seat_id AS "seatId", l.status, r.employee_id AS "employeeId"
           FROM scm_asset_recovery_lines l JOIN scm_asset_recoveries r ON r.id = l.recovery_id WHERE l.id = $1 AND r.workspace_id = $2 FOR UPDATE OF l`,
        [lineId, workspaceId],
      );
      const l = rows[0];
      if (!l) throw new NotFoundError('Recovery line', lineId);
      if (l.status !== 'pending') throw new ConflictError('RECOVERY_LINE_RESOLVED', 'This line is already resolved');
      if (input.status === 'revoked' && l.lineType !== 'license') throw new ValidationError({ status: 'Only licence seats can be revoked; receive assets through a return' });
      if (input.status === 'waived') this.ctx.access.require(scope, S.assets, AccessLevel.ALL, 'Waiving an unreturned asset needs full asset rights');
      if (l.lineType === 'license' && l.seatId) {
        await tx.query(`UPDATE scm_license_seats SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1 AND status = 'active'`, [l.seatId, actor.userId]);
      }
      if (l.lineType === 'asset' && l.assignmentId) {
        const asset = await tx.query<{ assetId: string }>(`SELECT asset_id AS "assetId" FROM scm_asset_assignments WHERE id = $1 FOR UPDATE`, [l.assignmentId]);
        const assetId = asset[0]?.assetId;
        if (input.status === 'missing' || input.status === 'written_off') {
          await tx.query(`UPDATE scm_asset_assignments SET status = $2, return_notes = $3, updated_at = now() WHERE id = $1`, [l.assignmentId, input.status === 'missing' ? 'lost' : 'written_off', input.note]);
          if (assetId) await tx.query(`UPDATE peo_assets SET status = 'lost', assigned_to = NULL, updated_at = now() WHERE id = $1`, [assetId]);
        } else if (input.status === 'damaged') {
          await tx.query(`UPDATE scm_asset_assignments SET status = 'damaged', return_notes = $2, returned_at = now(), updated_at = now() WHERE id = $1`, [l.assignmentId, input.note]);
          if (assetId) await tx.query(`UPDATE peo_assets SET status = 'damaged', condition = 'damaged', assigned_to = NULL, updated_at = now() WHERE id = $1`, [assetId]);
        }
        if (assetId) await this.event(tx, workspaceId, assetId, `recovery_${input.status}`, actor.userId, input.note, { chargeAmount: input.chargeAmount });
      }
      await tx.query(
        `UPDATE scm_asset_recovery_lines SET status = $2, charge_amount = $3, note = $4, resolved_at = now(), resolved_by = $5 WHERE id = $1`,
        [lineId, input.status, input.chargeAmount ?? null, input.note, actor.userId],
      );
      await auditOf(tx, scope, 'asset_recovery', l.recoveryId, `line_${input.status}`, input);
      await this.refreshRecoveries(tx, workspaceId, l.employeeId, actor.userId);
      return { id: lineId };
    });
  }

  /** People workflow integration: offboarding cannot finish while company assets are outstanding. */
  workflowHooks(): WorkflowHooks {
    const enabled = async (tx: SqlExecutor, workspaceId: string) => {
      const rows = await tx.query(
        `SELECT 1 AS x FROM core_workspace_products p WHERE p.workspace_id = $1 AND p.product_key = 'scm' LIMIT 1`,
        [workspaceId],
      );
      return rows.length > 0;
    };
    const guard = async (tx: SqlExecutor, ctx: WorkflowHookContext) => {
      if (ctx.kind !== 'offboarding' || !(await enabled(tx, ctx.workspaceId))) return;
      const result = await this.syncRecovery(tx, ctx.workspaceId, ctx.workflowId, ctx.employeeId, ctx.actorUserId);
      if (result.pending > 0) {
        throw new ConflictError(
          'ASSETS_OUTSTANDING',
          `${result.pending} company asset(s) or licence(s) are still outstanding: ${result.labels.slice(0, 5).join('; ')}${result.labels.length > 5 ? '…' : ''}. Return them or have the asset desk resolve them first.`,
          { recoveryId: result.id, outstanding: result.labels },
        );
      }
    };
    return {
      name: 'supply.asset-recovery',
      afterStart: async (tx, ctx) => {
        if (ctx.kind !== 'offboarding' || !(await enabled(tx, ctx.workspaceId))) return;
        const result = await this.syncRecovery(tx, ctx.workspaceId, ctx.workflowId, ctx.employeeId, ctx.actorUserId);
        if (result.pending === 0) return;
        const managers = await holdersOf(tx, ctx.workspaceId, S.assets, AccessLevel.WRITE);
        await this.ctx.notifier.notifyMany(tx, managers, {
          workspaceId: ctx.workspaceId, kind: 'supply.recovery.opened', title: `Offboarding: recover ${result.pending} item(s)`, body: result.labels.slice(0, 5).join('; '),
          actionUrl: ctx.organizationId ? pageLink(ctx.organizationId, ctx.workspaceId, 'assets?tab=recoveries') : null, metadata: { recoveryId: result.id, workflowId: ctx.workflowId },
          actorId: ctx.actorUserId,
        });
        const userId = await employeeUserId(tx, ctx.employeeId);
        if (userId) {
          await this.ctx.notifier.notify(tx, {
            userId, workspaceId: ctx.workspaceId, kind: 'supply.recovery.opened', title: 'Please return your company assets',
            body: `${result.pending} item(s) are assigned to you: ${result.labels.slice(0, 5).join('; ')}`, actionUrl: '/people/resources', metadata: { recoveryId: result.id },
          });
        }
      },
      beforeTaskDone: async (tx, ctx: WorkflowTaskHookContext) => {
        if (ctx.taskType !== 'equipment_return') return;
        await guard(tx, ctx);
      },
      beforeComplete: guard,
      holdCompletion: async (tx, ctx) => {
        if (ctx.kind !== 'offboarding') return null;
        const rows = await tx.query<{ n: number }>(
          `SELECT count(l.id)::int AS n FROM scm_asset_recoveries r JOIN scm_asset_recovery_lines l ON l.recovery_id = r.id
            WHERE r.workflow_id = $1 AND r.status = 'open' AND l.status = 'pending'`,
          [ctx.workflowId],
        );
        return (rows[0]?.n ?? 0) > 0 ? `${rows[0]!.n} company asset(s) still outstanding` : null;
      },
      afterCancel: async (tx, ctx) => {
        if (ctx.kind !== 'offboarding') return;
        const rows = await tx.query<{ id: string }>(`UPDATE scm_asset_recoveries SET status = 'cancelled', updated_at = now() WHERE workflow_id = $1 AND status = 'open' RETURNING id`, [ctx.workflowId]);
        if (!rows[0]) return;
        await tx.query(
          `UPDATE scm_asset_assignments s SET status = 'active', updated_at = now()
             FROM scm_asset_recovery_lines l WHERE l.recovery_id = $1 AND l.assignment_id = s.id AND l.status = 'pending' AND s.status = 'return_requested'`,
          [rows[0].id],
        );
      },
    };
  }

  // --- Background ------------------------------------------------------------------------------------
  /** Reminds employees with pending acknowledgements older than two days. */
  async acknowledgementReminders(workspaceId: string): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const rows = await tx.query<{ userId: string; assetTag: string; id: string }>(
        `SELECT k.user_id AS "userId", a.asset_tag AS "assetTag", k.id FROM scm_asset_acknowledgements k
           JOIN scm_asset_assignments s ON s.id = k.assignment_id JOIN peo_assets a ON a.id = s.asset_id
          WHERE k.workspace_id = $1 AND k.status = 'pending' AND k.user_id IS NOT NULL AND k.created_at < now() - interval '2 days'
            AND NOT EXISTS (SELECT 1 FROM scm_reminder_log r WHERE r.rule_key = 'asset_ack' AND r.entity_id = k.id AND r.bucket = CURRENT_DATE::text)`,
        [workspaceId],
      );
      const tagsByUser = new Map<string, string[]>();
      for (const r of rows) tagsByUser.set(r.userId, [...(tagsByUser.get(r.userId) ?? []), r.assetTag]);
      for (const [userId, tags] of tagsByUser) {
        const title = tags.length === 1 ? `Please acknowledge ${tags[0]}` : `Please acknowledge ${tags.length} assets`;
        const body = tags.length === 1 ? 'Confirm you received this asset.' : `Confirm you received ${tags.slice(0, 5).join(', ')}${tags.length > 5 ? ', …' : ''}.`;
        await this.ctx.notifier.notify(tx, { userId, workspaceId, kind: 'supply.asset.ack_reminder', title, body, actionUrl: '/people/resources' });
      }
      if (rows.length) {
        await tx.query(
          `INSERT INTO scm_reminder_log (id, workspace_id, rule_key, entity_id, bucket)
           SELECT gen_random_uuid(), $1, 'asset_ack', e, CURRENT_DATE::text FROM unnest($2::uuid[]) AS e ON CONFLICT DO NOTHING`,
          [workspaceId, rows.map((r) => r.id)],
        );
      }
      return rows.length;
    });
  }

  actorFor(userId: string | null): AuditActor {
    return { type: userId ? 'user' : 'system', id: userId };
  }
}

function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function monthEndAfter(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0));
  // When `iso` is already a month end, the answer is the following month's end.
  const sameMonthEnd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return (d.getTime() < sameMonthEnd.getTime() ? sameMonthEnd : end).toISOString().slice(0, 10);
}

export type DepreciationPeriod = { periodEnd: string; opening: number; amount: number; closing: number; accumulated: number };

/**
 * Month-end depreciation from the day after `from` through `through`. Straight-line spreads
 * (cost - salvage) over the life; declining balance applies 2/life to the opening value. Never
 * depreciates below salvage; once fully depreciated the asset is considered current through `through`.
 */
export function depreciationSchedule(
  a: { cost: number; salvage: number; life: number; method: string; accumulated: number; from: string },
  through: string,
): { periods: DepreciationPeriod[]; accumulated: number; through: string } {
  const periods: DepreciationPeriod[] = [];
  const base = Math.max(a.cost - a.salvage, 0);
  let accumulated = a.accumulated;
  let cursor = a.from;
  while (true) {
    const next = monthEndAfter(cursor);
    if (next > through) break;
    const opening = money(a.cost - accumulated);
    let amount = a.method === 'declining_balance' ? money(opening * (2 / a.life)) : money(base / a.life);
    amount = Math.max(0, Math.min(amount, money(opening - a.salvage)));
    if (amount <= 0) return { periods, accumulated, through };
    accumulated = money(accumulated + amount);
    periods.push({ periodEnd: next, opening, amount, closing: money(opening - amount), accumulated });
    cursor = next;
  }
  return { periods, accumulated, through: cursor };
}

function lastMonthEnd(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
}

function camel(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase()), v]));
}
