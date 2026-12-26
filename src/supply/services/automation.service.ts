import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalEngine } from '../../approvals/engine.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { DEFAULT_AUTOMATION_RULES, ensureSupplyDefaults } from '../access.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';
import { DOC_PREFIXES, json, randomToken, SUPPLY_SLUGS } from '../common.js';
import type { AssetService } from './asset.service.js';
import type { CycleCountService } from './cycle-count.service.js';
import type { FinanceService } from './finance.service.js';
import type { InternalReplenishmentService } from './internal-replenishment.service.js';
import type { WarehouseTaskService } from './warehouse-task.service.js';
import type { LogisticsService } from './logistics.service.js';
import type { MaintenanceService } from './maintenance.service.js';
import type { PlanningService } from './planning.service.js';
import type { PurchaseOrderService } from './po.service.js';
import type { ProcurementService } from './procurement.service.js';
import type { StockService } from './stock.service.js';
import type { VendorService } from './vendor.service.js';

const S = SUPPLY_SLUGS;

export const ruleUpdateBody = z.object({
  isEnabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const settingsBody = z.object({
  baseCurrency: z.string().trim().length(3).toUpperCase().optional(),
  valuationMethod: z.enum(['fifo', 'weighted_average', 'standard']).optional(),
  allowNegativeStock: z.boolean().optional(),
  requireInspection: z.boolean().optional(),
  qtyTolerancePct: z.coerce.number().min(0).max(100).optional(),
  priceTolerancePct: z.coerce.number().min(0).max(100).optional(),
  reservationTtlDays: z.number().int().min(1).max(365).optional(),
  budgetControl: z.enum(['none', 'warn', 'block']).optional(),
  vendorRegistrationOpen: z.boolean().optional(),
  prefixes: z.record(z.string().regex(/^[a-z_]+$/), z.string().trim().min(1).max(12).regex(/^[A-Z0-9-]+$/)).optional(),
  extra: z
    .object({
      assetTerms: z.string().max(20000).optional(),
      allowNonPoInvoices: z.boolean().optional(),
      requisitionAutoFulfil: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});

/** Minimum minutes between runs of each rule (ticks fire every few minutes). */
const CADENCE_MIN: Record<string, number> = {
  reorder: 60,
  reservation_expiry: 15,
  warranty_expiry: 24 * 60,
  contract_renewal: 12 * 60,
  license_renewal: 24 * 60,
  maintenance_due: 60,
  po_overdue: 6 * 60,
  invoice_due: 12 * 60,
  vendor_documents: 24 * 60,
  expiry_stock: 24 * 60,
  recurring_requisitions: 60,
  depreciation: 24 * 60,
  vendor_scores: 24 * 60,
  demand_planning: 7 * 24 * 60,
  shipment_late: 6 * 60,
  cycle_counts: 24 * 60,
  internal_replenishment: 2 * 60,
  warehouse_tasks: 30,
};

type Services = {
  approvals: ApprovalEngine;
  stock: StockService;
  procurement: ProcurementService;
  pos: PurchaseOrderService;
  assets: AssetService;
  maintenance: MaintenanceService;
  finance: FinanceService;
  vendors: VendorService;
  planning?: PlanningService;
  logistics?: LogisticsService;
  cycles?: CycleCountService;
  internalReplenishment?: InternalReplenishmentService;
  warehouseTasks?: WarehouseTaskService;
};

/** Configurable background automation (one row per rule per workspace in `scm_automation_rules`). */
export class SupplyAutomation {
  private running = false;

  constructor(
    private readonly ctx: SupplyContext,
    private readonly svc: Services,
  ) {}

  // --------------------------------------------------------------- admin
  async rules(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.automation);
      this.ctx.access.requireAny(scope, [S.automation]);
      return tx.query(
        `SELECT id, rule_key AS "ruleKey", name, description, is_enabled AS "isEnabled", config, last_run_at AS "lastRunAt", last_result AS "lastResult", updated_at AS "updatedAt"
           FROM scm_automation_rules WHERE workspace_id = $1 ORDER BY name`,
        [workspaceId],
      );
    });
  }

  async updateRule(actor: Actor, workspaceId: string, ruleKey: string, input: z.infer<typeof ruleUpdateBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.automation);
      this.ctx.access.require(scope, S.automation, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE scm_automation_rules SET is_enabled = coalesce($3, is_enabled), config = CASE WHEN $4::jsonb IS NULL THEN config ELSE config || $4::jsonb END,
                updated_by = $5, updated_at = now()
          WHERE workspace_id = $1 AND rule_key = $2 RETURNING id`,
        [workspaceId, ruleKey, input.isEnabled ?? null, input.config ? json(input.config) : null, actor.userId],
      );
      if (rows.length === 0) throw new NotFoundError('Automation rule', ruleKey);
      await auditOf(tx, scope, 'automation_rule', null, 'updated', { ruleKey, ...input }, ruleKey);
    });
  }

  async runNow(actor: Actor, workspaceId: string, ruleKey: string) {
    await this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.automation);
      this.ctx.access.require(scope, S.automation, AccessLevel.UPDATE);
    });
    if (!DEFAULT_AUTOMATION_RULES.some((r) => r.key === ruleKey)) throw new NotFoundError('Automation rule', ruleKey);
    return this.runRule(workspaceId, ruleKey, await this.config(workspaceId, ruleKey));
  }

  async settings(actor: Actor, workspaceId: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.settings);
      const admin = this.ctx.access.can(scope, S.settings, AccessLevel.UPDATE);
      const seq = await tx.query<{ docType: string; next: number }>(
        `SELECT doc_type AS "docType", next_value::int AS next FROM scm_sequences WHERE organization_id = $1`,
        [scope.organizationId],
      );
      const nextOf = new Map(seq.map((s) => [s.docType, s.next]));
      return {
        ...scope.settings,
        numbering: Object.entries(DOC_PREFIXES).map(([docType, prefix]) => ({
          docType, defaultPrefix: prefix, prefix: scope.settings.prefixes[docType] ?? prefix, next: nextOf.get(docType) ?? 1,
        })),
        vendorRegistrationKey: admin ? scope.settings.vendorRegistrationKey : null,
        vendorRegistrationUrl: admin && scope.settings.vendorRegistrationOpen ? `${this.ctx.frontendUrl.replace(/\/$/, '')}/vendor/register/${scope.settings.vendorRegistrationKey}` : null,
        integrations: this.ctx.integrations.describe(),
      };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, input: z.infer<typeof settingsBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.settings);
      this.ctx.access.require(scope, S.settings, AccessLevel.UPDATE);
      const map: Record<string, string> = {
        baseCurrency: 'base_currency', valuationMethod: 'valuation_method', allowNegativeStock: 'allow_negative_stock', requireInspection: 'require_inspection',
        qtyTolerancePct: 'qty_tolerance_pct', priceTolerancePct: 'price_tolerance_pct', reservationTtlDays: 'reservation_ttl_days', budgetControl: 'budget_control',
        vendorRegistrationOpen: 'vendor_registration_open',
      };
      const values: unknown[] = [workspaceId, actor.userId];
      const sets: string[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (input as Record<string, unknown>)[k];
        if (v === undefined) continue;
        values.push(v);
        sets.push(`${col} = $${values.length}`);
      }
      if (input.prefixes) {
        values.push(json(input.prefixes));
        sets.push(`prefixes = prefixes || $${values.length}::jsonb`);
      }
      if (input.extra) {
        values.push(json(input.extra));
        sets.push(`extra = extra || $${values.length}::jsonb`);
      }
      if (input.valuationMethod && input.valuationMethod !== scope.settings.valuationMethod) {
        // Items without an explicit method inherit the workspace default; existing cost layers and history are untouched.
        await auditOf(tx, scope, 'settings', null, 'valuation_method_changed', { from: scope.settings.valuationMethod, to: input.valuationMethod });
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_settings SET ${sets.join(', ')}, updated_by = $2, updated_at = now() WHERE workspace_id = $1`, values);
      await auditOf(tx, scope, 'settings', null, 'updated', input);
    });
  }

  async rotateRegistrationKey(actor: Actor, workspaceId: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.ctx.access.scope(tx, actor, workspaceId, S.settings);
      this.ctx.access.require(scope, S.settings, AccessLevel.ALL, 'Rotating the supplier registration link needs full settings rights');
      const key = randomToken().slice(0, 24);
      await tx.query(`UPDATE scm_settings SET vendor_registration_key = $2, updated_by = $3, updated_at = now() WHERE workspace_id = $1`, [workspaceId, key, actor.userId]);
      await auditOf(tx, scope, 'settings', null, 'registration_key_rotated', {});
      return { vendorRegistrationKey: key };
    });
  }

  // --------------------------------------------------------------- ticks
  /** One pass over every workspace with Supply Chain enabled (or just `only`). Never throws; failures are logged per rule. */
  async tick(only: readonly string[] | null = null): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!only) await this.global('approval-escalation', () => this.svc.approvals.escalateOverdue());
      const workspaces = await this.ctx.sql.read((tx) =>
        tx.query<{ workspaceId: string; organizationId: string }>(
          `SELECT p.workspace_id AS "workspaceId", w.organization_id AS "organizationId" FROM core_workspace_products p
             JOIN core_workspaces w ON w.id = p.workspace_id AND w.deleted_at IS NULL
            WHERE p.product_key = 'scm' AND ($1::uuid[] IS NULL OR p.workspace_id = ANY($1::uuid[]))`,
          [only],
        ),
      );
      for (const ws of workspaces) {
        await this.ctx.sql.run((tx) => ensureSupplyDefaults(tx, ws.organizationId, ws.workspaceId)).catch(() => undefined);
        const due = await this.ctx.sql.read((tx) =>
          tx.query<{ ruleKey: string; config: Record<string, unknown>; lastRunAt: Date | null }>(
            `SELECT rule_key AS "ruleKey", config, last_run_at AS "lastRunAt" FROM scm_automation_rules WHERE workspace_id = $1 AND is_enabled`,
            [ws.workspaceId],
          ),
        );
        for (const rule of due) {
          const cadence = (CADENCE_MIN[rule.ruleKey] ?? 60) * 60_000;
          if (rule.lastRunAt && Date.now() - new Date(rule.lastRunAt).getTime() < cadence) continue;
          if (!(await this.claim(ws.workspaceId, rule.ruleKey, cadence))) continue;
          await this.runRule(ws.workspaceId, rule.ruleKey, rule.config ?? {});
        }
        await this.global(`ack-reminders:${ws.workspaceId}`, () => this.svc.assets.acknowledgementReminders(ws.workspaceId));
      }
    } finally {
      this.running = false;
    }
  }

  /** Atomically takes a scheduled run so concurrent instances never execute the same rule twice per cadence. */
  private async claim(workspaceId: string, ruleKey: string, cadenceMs: number): Promise<boolean> {
    const rows = await this.ctx.sql.run((tx) =>
      tx.query(
        `UPDATE scm_automation_rules SET last_run_at = now()
          WHERE workspace_id = $1 AND rule_key = $2 AND is_enabled
            AND (last_run_at IS NULL OR last_run_at <= now() - make_interval(secs => $3::float / 1000))
          RETURNING 1 AS x`,
        [workspaceId, ruleKey, cadenceMs],
      ),
    );
    return rows.length > 0;
  }

  private async global(name: string, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (error) {
      this.ctx.logger.error({ err: error, job: name }, 'supply job failed');
    }
  }

  private async config(workspaceId: string, ruleKey: string): Promise<Record<string, unknown>> {
    const rows = await this.ctx.sql.read((tx) =>
      tx.query<{ config: Record<string, unknown> }>(`SELECT config FROM scm_automation_rules WHERE workspace_id = $1 AND rule_key = $2`, [workspaceId, ruleKey]),
    );
    return rows[0]?.config ?? {};
  }

  private async runRule(workspaceId: string, ruleKey: string, config: Record<string, unknown>) {
    const started = Date.now();
    let result: Record<string, unknown>;
    try {
      result = { ok: true, ...(await this.execute(workspaceId, ruleKey, config)) };
    } catch (error) {
      this.ctx.logger.error({ err: error, ruleKey, workspaceId }, 'supply automation rule failed');
      result = { ok: false, error: error instanceof Error ? error.message : 'failed' };
    }
    result.ms = Date.now() - started;
    await this.ctx.sql
      .run((tx) => tx.query(`UPDATE scm_automation_rules SET last_run_at = now(), last_result = $3 WHERE workspace_id = $1 AND rule_key = $2`, [workspaceId, ruleKey, json(result)]))
      .catch((error: unknown) => this.ctx.logger.warn({ err: error, ruleKey }, 'could not record automation result'));
    return result;
  }

  private async execute(workspaceId: string, ruleKey: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const days = (fallback: number[]) => (Array.isArray(config.daysBefore) ? config.daysBefore.map(Number).filter((n) => Number.isFinite(n) && n >= 0) : fallback);
    switch (ruleKey) {
      case 'reorder': {
        const r = await this.svc.stock.reorderScan(workspaceId);
        for (const itemId of r.itemIds) this.ctx.emit(workspaceId, 'scm.stock.low', { itemId });
        return { created: r.created };
      }
      case 'reservation_expiry':
        return { released: await this.svc.stock.expireReservations(workspaceId) };
      case 'recurring_requisitions':
        return { raised: await this.svc.procurement.recurringTick(workspaceId) };
      case 'contract_renewal':
        return await this.svc.finance.contractTick(workspaceId);
      case 'invoice_due':
        return { reminded: await this.svc.finance.invoiceDueTick(workspaceId) };
      case 'maintenance_due':
        return { created: await this.svc.maintenance.dueTick(workspaceId, Number.isFinite(Number(config.daysAhead)) ? Math.max(0, Math.min(90, Number(config.daysAhead))) : 7) };
      case 'po_overdue':
        return { reminded: await this.svc.pos.overdueReminders(workspaceId) };
      case 'vendor_documents':
        return { expired: await this.svc.vendors.expireDocuments(workspaceId) };
      case 'vendor_scores':
        return { scored: await this.svc.vendors.computeScores(workspaceId) };
      case 'depreciation':
        return { posted: await this.svc.assets.runDepreciation(workspaceId) };
      case 'warranty_expiry':
        return { reminded: await this.dateReminders(workspaceId, 'warranty_expiry', days([30, 7]), S.assets, 'supply.asset.warranty',
          `SELECT a.id, a.asset_tag || ' · ' || a.name AS label, a.warranty_end AS due FROM peo_assets a
            WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND a.status NOT IN ('disposed','retired') AND a.warranty_end BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int`,
          (r) => `Warranty for ${r.label} ends ${r.due}`, (r) => `assets/${r.id}`) };
      case 'license_renewal':
        return { reminded: await this.dateReminders(workspaceId, 'license_renewal', days([30, 7]), S.licenses, 'supply.license.expiring',
          `SELECT l.id, l.name AS label, coalesce(l.renewal_date, l.expiry_date) AS due FROM scm_software_licenses l
            WHERE l.workspace_id = $1 AND l.deleted_at IS NULL AND l.status = 'active' AND coalesce(l.renewal_date, l.expiry_date) BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int`,
          (r) => `License ${r.label} renews or expires ${r.due}`, (r) => `licenses/${r.id}`, 'scm.license.expiring') };
      case 'demand_planning': {
        if (!this.svc.planning) return { skipped: true };
        const r = await this.svc.planning.scheduledRun(workspaceId);
        if (r.runId) this.ctx.emit(workspaceId, 'scm.planning.completed', { runId: r.runId, items: r.items });
        return r;
      }
      case 'shipment_late':
        return this.svc.logistics ? { reminded: await this.svc.logistics.lateShipmentTick(workspaceId) } : { skipped: true };
      case 'cycle_counts':
        return this.svc.cycles ? await this.svc.cycles.scheduledTick(workspaceId) : { skipped: true };
      case 'internal_replenishment':
        return this.svc.internalReplenishment ? await this.svc.internalReplenishment.scheduledTick(workspaceId) : { skipped: true };
      case 'warehouse_tasks':
        return this.svc.warehouseTasks ? await this.svc.warehouseTasks.scheduledTick(workspaceId) : { skipped: true };
      case 'expiry_stock':
        return { reminded: await this.dateReminders(workspaceId, 'expiry_stock', days([30]), S.stock, 'supply.stock.expiring',
          `SELECT bt.id, i.sku || ' batch ' || bt.batch_no AS label, bt.expiry_date AS due FROM scm_batches bt JOIN scm_items i ON i.id = bt.item_id
            WHERE bt.workspace_id = $1 AND bt.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int
              AND EXISTS (SELECT 1 FROM scm_stock_balances b WHERE b.batch_id = bt.id AND (b.on_hand + b.quarantined) > 0)`,
          (r) => `${r.label} expires ${r.due}`, () => 'reports/expiring_batches') };
      default:
        return { skipped: true };
    }
  }

  /** Threshold reminders ("N days before"), each threshold sent once per record via the reminder log. */
  private async dateReminders(
    workspaceId: string,
    ruleKey: string,
    thresholds: number[],
    slug: string,
    kind: string,
    sql: string,
    title: (r: { id: string; label: string; due: string }) => string,
    path: (r: { id: string }) => string,
    eventKey?: string,
  ): Promise<number> {
    if (thresholds.length === 0) return 0;
    const sorted = [...thresholds].sort((a, b) => b - a);
    return this.ctx.sql.run(async (tx) => {
      const org = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
      const organizationId = org[0]?.organizationId;
      if (!organizationId) return 0;
      const records = await tx.query<{ id: string; label: string; due: string; daysLeft: number }>(
        `SELECT x.id, x.label, x.due::text AS due, (x.due::date - CURRENT_DATE)::int AS "daysLeft" FROM (${sql}) x`,
        [workspaceId, sorted[0]],
      );
      if (records.length === 0) return 0;
      const recipients = await holdersOf(tx, workspaceId, slug, AccessLevel.UPDATE);
      const due = records.flatMap((r) => {
        const bucket = sorted.filter((d) => r.daysLeft <= d).pop();
        return bucket === undefined ? [] : [{ r, bucket: `d${bucket}` }];
      });
      const fresh = new Set(
        (await bulkInsert<{ entityId: string }>(
          tx,
          'scm_reminder_log',
          ['id', 'workspace_id', 'rule_key', 'entity_id', 'bucket'],
          due.map(({ r, bucket }) => [randomUUID(), workspaceId, ruleKey, r.id, bucket]),
          'ON CONFLICT DO NOTHING RETURNING entity_id AS "entityId"',
        )).map((x) => x.entityId),
      );
      let sent = 0;
      for (const { r } of due) {
        if (!fresh.has(r.id)) continue;
        await this.ctx.notifier.notifyMany(tx, recipients, {
          workspaceId, kind, title: title(r), body: r.daysLeft === 0 ? 'Due today' : `${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'} left`,
          actionUrl: pageLink(organizationId, workspaceId, path(r)), metadata: { entityId: r.id, ruleKey },
        });
        if (eventKey) this.ctx.emit(workspaceId, eventKey, { entityId: r.id, label: r.label, due: r.due });
        sent += 1;
      }
      return sent;
    });
  }
}
