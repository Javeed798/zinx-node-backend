import { randomUUID } from 'node:crypto';

import type { ProductKey } from '../catalog/product-modules.js';
import type { Clock } from '../common/clock.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { Actor } from '../types/actor.js';
import {
  EXISTING_ORG_COMPLIMENTARY_DAYS,
  PAID_GRACE_DAYS,
  PAID_PERIOD_DAYS,
  TRIAL_DAYS,
  TRIAL_PLAN_ID,
  planById,
  requirePlan,
  type PlanId,
  type SubscriptionStatus,
} from './catalog.js';
import { publicStatus, subscriptionIsLive } from './lifecycle.js';

export type EntitlementSnapshot = {
  organizationId: string;
  status: SubscriptionStatus;
  source: string;
  planId: PlanId;
  planName: string;
  pendingPlanId: PlanId | null;
  products: ProductKey[];
  seatLimit: number;
  seatsUsed: number;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  graceEndsAt: string | null;
  access: boolean;
  canManageBilling: boolean;
};

type SubscriptionRow = {
  id: string;
  organizationId: string;
  planId: PlanId;
  pendingPlanId: PlanId | null;
  status: SubscriptionStatus;
  source: string;
  trialEndsAt: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  graceEndsAt: string | null;
  complimentaryUntil: string | null;
};

function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class EntitlementService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async startTrial(organizationId: string, actorUserId: string | null = null): Promise<void> {
    await this.sql.run(async (tx) => {
      const existing = await this.subscriptionRow(tx, organizationId);
      if (existing) return;
      const now = this.clock.now();
      const ends = addDays(now, TRIAL_DAYS);
      await tx.query(
        `INSERT INTO billing_subscriptions (
           id, organization_id, plan_id, status, source, trial_ends_at, current_period_start, current_period_end
         ) VALUES ($1,$2,$3,'trialing','trial',$4,$5,$4)`,
        [randomUUID(), organizationId, TRIAL_PLAN_ID, ends.toISOString(), now.toISOString()],
      );
      await this.event(tx, organizationId, actorUserId, 'trial.started', { planId: TRIAL_PLAN_ID, trialEndsAt: ends.toISOString() });
      await this.syncProductsTx(tx, organizationId);
    });
  }

  async ensureExistingOrg(organizationId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const existing = await this.subscriptionRow(tx, organizationId);
      if (existing) return;
      const now = this.clock.now();
      const ends = addDays(now, EXISTING_ORG_COMPLIMENTARY_DAYS);
      await tx.query(
        `INSERT INTO billing_subscriptions (
           id, organization_id, plan_id, status, source, trial_ends_at, complimentary_until, current_period_start, current_period_end
         ) VALUES ($1,$2,'enterprise','trialing','complimentary',$3,$3,$4,$3)`,
        [randomUUID(), organizationId, ends.toISOString(), now.toISOString()],
      );
      await this.syncProductsTx(tx, organizationId);
    });
  }

  async snapshotForActor(actor: Actor): Promise<EntitlementSnapshot> {
    if (!actor.organizationId) throw new NotFoundError('Organization');
    return this.snapshot(actor.organizationId, actor);
  }

  async snapshot(organizationId: string, actor?: Actor): Promise<EntitlementSnapshot> {
    return this.sql.read(async (tx) => this.snapshotTx(tx, organizationId, actor));
  }

  async snapshotTx(tx: SqlExecutor, organizationId: string, actor?: Actor): Promise<EntitlementSnapshot> {
    const row = await this.subscriptionRow(tx, organizationId);
    const seatsUsed = await this.seatsUsed(tx, organizationId);
    if (!row) {
      return {
        organizationId,
        status: 'expired',
        source: 'none',
        planId: TRIAL_PLAN_ID,
        planName: requirePlan(TRIAL_PLAN_ID).name,
        pendingPlanId: null,
        products: [],
        seatLimit: requirePlan(TRIAL_PLAN_ID).seatLimit,
        seatsUsed,
        trialEndsAt: null,
        currentPeriodEnd: null,
        graceEndsAt: null,
        access: false,
        canManageBilling: Boolean(actor?.isOrgAdmin || actor?.isSuper),
      };
    }
    const plan = requirePlan(row.planId);
    const products = await this.planProducts(tx, row.planId);
    const access = this.isLive(row);
    return {
      organizationId,
      status: publicStatus(row, this.clock.now()),
      source: row.source,
      planId: row.planId,
      planName: plan.name,
      pendingPlanId: row.pendingPlanId,
      products: access ? products : [],
      seatLimit: plan.seatLimit,
      seatsUsed,
      trialEndsAt: iso(row.trialEndsAt),
      currentPeriodEnd: iso(row.currentPeriodEnd),
      graceEndsAt: iso(row.graceEndsAt),
      access,
      canManageBilling: Boolean(actor?.isOrgAdmin || actor?.isSuper),
    };
  }

  async requireAccess(organizationId: string): Promise<EntitlementSnapshot> {
    const snap = await this.snapshot(organizationId);
    if (!snap.access) {
      throw new AuthorizationError('SUBSCRIPTION_REQUIRED', 'Subscribe to a plan to keep using this organization', {
        status: snap.status,
        planId: snap.planId,
      });
    }
    return snap;
  }

  async requireWorkspaceAccess(workspaceId: string): Promise<EntitlementSnapshot> {
    const organizationId = await this.organizationIdForWorkspace(workspaceId);
    return this.requireAccess(organizationId);
  }

  async requireWorkspaceProduct(workspaceId: string, productKey: string): Promise<void> {
    const snap = await this.requireWorkspaceAccess(workspaceId);
    if (!snap.products.includes(productKey as ProductKey)) {
      throw new AuthorizationError('PRODUCT_DISABLED', 'This module is not included in the current plan', {
        productKey,
        planId: snap.planId,
      });
    }
  }

  async isWorkspaceLicensed(workspaceId: string, productKey: string): Promise<boolean> {
    try {
      await this.requireWorkspaceProduct(workspaceId, productKey);
      return true;
    } catch {
      return false;
    }
  }

  async organizationIdForWorkspace(workspaceId: string): Promise<string> {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<{ organizationId: string }>(
        `SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`,
        [workspaceId],
      );
      if (!rows[0]?.organizationId) throw new NotFoundError('Workspace', workspaceId);
      return rows[0].organizationId;
    });
  }

  async productsForWorkspace(workspaceId: string): Promise<ProductKey[]> {
    const organizationId = await this.organizationIdForWorkspace(workspaceId);
    const snap = await this.snapshot(organizationId);
    return snap.products;
  }

  async seedWorkspace(workspaceId: string): Promise<void> {
    const organizationId = await this.organizationIdForWorkspace(workspaceId);
    await this.sql.run(async (tx) => {
      await this.syncWorkspaceTx(tx, workspaceId, organizationId);
    });
  }

  async syncOrganization(organizationId: string): Promise<void> {
    await this.sql.run(async (tx) => this.syncProductsTx(tx, organizationId));
  }

  async requireSeat(organizationId: string): Promise<void> {
    const snap = await this.requireAccess(organizationId);
    if (snap.seatsUsed >= snap.seatLimit) {
      throw new AuthorizationError('SEAT_LIMIT', `This plan includes ${snap.seatLimit} seats`, {
        seatLimit: snap.seatLimit,
        seatsUsed: snap.seatsUsed,
      });
    }
  }

  async activatePaidPlan(organizationId: string, planId: PlanId, actorUserId: string | null): Promise<void> {
    await this.sql.run(async (tx) => {
      const row = await this.requireLiveOrExpired(tx, organizationId);
      const now = this.clock.now();
      const end = addDays(now, PAID_PERIOD_DAYS);
      await tx.query(
        `UPDATE billing_subscriptions
            SET plan_id = $2, pending_plan_id = NULL, status = 'active', source = 'payu',
                trial_ends_at = NULL, complimentary_until = NULL,
                current_period_start = $3, current_period_end = $4, grace_ends_at = NULL,
                canceled_at = NULL, updated_at = now()
          WHERE id = $1`,
        [row.id, planId, now.toISOString(), end.toISOString()],
      );
      await this.event(tx, organizationId, actorUserId, 'subscription.activated', { planId, periodEnd: end.toISOString() });
      await this.syncProductsTx(tx, organizationId);
    });
  }

  async scheduleDowngrade(organizationId: string, planId: PlanId, actorUserId: string | null): Promise<void> {
    await this.sql.run(async (tx) => {
      const row = await this.requireLiveOrExpired(tx, organizationId);
      await tx.query(`UPDATE billing_subscriptions SET pending_plan_id = $2, updated_at = now() WHERE id = $1`, [row.id, planId]);
      await this.event(tx, organizationId, actorUserId, 'subscription.downgrade_scheduled', { planId });
    });
  }

  async grantComplimentary(organizationId: string, planId: PlanId, days: number, actorUserId: string | null): Promise<void> {
    requirePlan(planId);
    await this.sql.run(async (tx) => {
      const now = this.clock.now();
      const end = addDays(now, days);
      const existing = await this.subscriptionRow(tx, organizationId);
      if (existing) {
        await tx.query(
          `UPDATE billing_subscriptions
              SET plan_id = $2, pending_plan_id = NULL, status = 'active', source = 'complimentary',
                  complimentary_until = $3, current_period_start = $4, current_period_end = $3,
                  trial_ends_at = NULL, grace_ends_at = NULL, updated_at = now()
            WHERE id = $1`,
          [existing.id, planId, end.toISOString(), now.toISOString()],
        );
      } else {
        await tx.query(
          `INSERT INTO billing_subscriptions (
             id, organization_id, plan_id, status, source, complimentary_until, current_period_start, current_period_end
           ) VALUES ($1,$2,$3,'active','complimentary',$4,$5,$4)`,
          [randomUUID(), organizationId, planId, end.toISOString(), now.toISOString()],
        );
      }
      await this.event(tx, organizationId, actorUserId, 'subscription.complimentary', { planId, days });
      await this.syncProductsTx(tx, organizationId);
    });
  }

  async extendTrial(organizationId: string, days: number, actorUserId: string | null): Promise<void> {
    await this.sql.run(async (tx) => {
      const row = await this.requireLiveOrExpired(tx, organizationId);
      const base = row.trialEndsAt ? new Date(row.trialEndsAt) : this.clock.now();
      const from = base.getTime() > this.clock.now().getTime() ? base : this.clock.now();
      const end = addDays(from, days);
      await tx.query(
        `UPDATE billing_subscriptions
            SET status = 'trialing', trial_ends_at = $2, current_period_end = $2, grace_ends_at = NULL, updated_at = now()
          WHERE id = $1`,
        [row.id, end.toISOString()],
      );
      await this.event(tx, organizationId, actorUserId, 'trial.extended', { days, trialEndsAt: end.toISOString() });
      await this.syncProductsTx(tx, organizationId);
    });
  }

  async expireDue(): Promise<{ expired: number; grace: number; downgraded: number }> {
    return this.sql.run(async (tx) => {
      const now = this.clock.now().toISOString();
      let expired = 0;
      let grace = 0;
      let downgraded = 0;

      const trials = await tx.query<{ id: string; organizationId: string }>(
        `SELECT id, organization_id AS "organizationId"
           FROM billing_subscriptions
          WHERE status = 'trialing' AND COALESCE(complimentary_until, trial_ends_at) < $1`,
        [now],
      );
      for (const row of trials) {
        await tx.query(`UPDATE billing_subscriptions SET status = 'expired', updated_at = now() WHERE id = $1`, [row.id]);
        await this.event(tx, row.organizationId, null, 'trial.expired', {});
        await this.syncProductsTx(tx, row.organizationId);
        expired += 1;
      }

      const due = await tx.query<{ id: string; organizationId: string; pendingPlanId: PlanId | null }>(
        `SELECT id, organization_id AS "organizationId", pending_plan_id AS "pendingPlanId"
           FROM billing_subscriptions
          WHERE status = 'active' AND current_period_end < $1`,
        [now],
      );
      for (const row of due) {
        if (row.pendingPlanId) {
          await tx.query(
            `UPDATE billing_subscriptions
                SET plan_id = pending_plan_id, pending_plan_id = NULL, status = 'past_due',
                    grace_ends_at = $2, updated_at = now()
              WHERE id = $1`,
            [row.id, addDays(this.clock.now(), PAID_GRACE_DAYS).toISOString()],
          );
          downgraded += 1;
        } else {
          await tx.query(
            `UPDATE billing_subscriptions SET status = 'past_due', grace_ends_at = $2, updated_at = now() WHERE id = $1`,
            [row.id, addDays(this.clock.now(), PAID_GRACE_DAYS).toISOString()],
          );
        }
        await this.event(tx, row.organizationId, null, 'subscription.grace', {});
        grace += 1;
      }

      const lapsed = await tx.query<{ id: string; organizationId: string }>(
        `SELECT id, organization_id AS "organizationId"
           FROM billing_subscriptions
          WHERE status = 'past_due' AND grace_ends_at < $1`,
        [now],
      );
      for (const row of lapsed) {
        await tx.query(`UPDATE billing_subscriptions SET status = 'expired', updated_at = now() WHERE id = $1`, [row.id]);
        await this.event(tx, row.organizationId, null, 'subscription.expired', {});
        await this.syncProductsTx(tx, row.organizationId);
        expired += 1;
      }

      return { expired, grace, downgraded };
    });
  }

  async listOrganizations(): Promise<Array<EntitlementSnapshot & { organizationName: string }>> {
    return this.sql.read(async (tx) => {
      const orgs = await tx.query<{ id: string; name: string }>(
        `SELECT id, name FROM core_organizations WHERE deleted_at IS NULL ORDER BY created_at DESC`,
      );
      const out: Array<EntitlementSnapshot & { organizationName: string }> = [];
      for (const org of orgs) {
        const snap = await this.snapshotTx(tx, org.id);
        out.push({ ...snap, organizationName: org.name });
      }
      return out;
    });
  }

  async ensureAllOrganizations(): Promise<void> {
    const ids = await this.sql.read(async (tx) => {
      const rows = await tx.query<{ id: string }>(`SELECT id FROM core_organizations WHERE deleted_at IS NULL`);
      return rows.map((row) => row.id);
    });
    for (const id of ids) {
      await this.ensureExistingOrg(id);
      await this.syncOrganization(id);
    }
  }

  private isLive(row: SubscriptionRow): boolean {
    return subscriptionIsLive(row, this.clock.now());
  }

  private async requireLiveOrExpired(tx: SqlExecutor, organizationId: string): Promise<SubscriptionRow> {
    const row = await this.subscriptionRow(tx, organizationId);
    if (!row) {
      throw new AuthorizationError('SUBSCRIPTION_REQUIRED', 'This organization does not have a subscription');
    }
    return row;
  }

  private async subscriptionRow(tx: SqlExecutor, organizationId: string): Promise<SubscriptionRow | null> {
    const rows = await tx.query<SubscriptionRow>(
      `SELECT id, organization_id AS "organizationId", plan_id AS "planId", pending_plan_id AS "pendingPlanId",
              status, source, trial_ends_at AS "trialEndsAt", current_period_start AS "currentPeriodStart",
              current_period_end AS "currentPeriodEnd", grace_ends_at AS "graceEndsAt",
              complimentary_until AS "complimentaryUntil"
         FROM billing_subscriptions WHERE organization_id = $1`,
      [organizationId],
    );
    return rows[0] ?? null;
  }

  private async planProducts(tx: SqlExecutor, planId: string): Promise<ProductKey[]> {
    const rows = await tx.query<{ productKey: ProductKey }>(
      `SELECT product_key AS "productKey" FROM billing_plan_products WHERE plan_id = $1 ORDER BY product_key`,
      [planId],
    );
    if (rows.length) return rows.map((r) => r.productKey);
    return [...(planById(planId)?.products ?? [])];
  }

  private async seatsUsed(tx: SqlExecutor, organizationId: string): Promise<number> {
    const users = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM core_users WHERE organization_id = $1 AND deleted_at IS NULL`,
      [organizationId],
    );
    return Number(users[0]?.n ?? 0);
  }

  private async syncProductsTx(tx: SqlExecutor, organizationId: string): Promise<void> {
    const workspaces = await tx.query<{ id: string }>(
      `SELECT id FROM core_workspaces WHERE organization_id = $1 AND deleted_at IS NULL`,
      [organizationId],
    );
    for (const workspace of workspaces) {
      await this.syncWorkspaceTx(tx, workspace.id, organizationId);
    }
  }

  private async syncWorkspaceTx(tx: SqlExecutor, workspaceId: string, organizationId: string): Promise<void> {
    const snap = await this.snapshotTx(tx, organizationId);
    const products = snap.access ? snap.products : [];
    await tx.query(`DELETE FROM core_workspace_products WHERE workspace_id = $1`, [workspaceId]);
    for (const key of products) {
      const limits = key === 'aut' ? JSON.stringify({ runsPerMonth: snap.planId === 'enterprise' ? 100_000 : 25_000 }) : '{}';
      await tx.query(
        `INSERT INTO core_workspace_products (workspace_id, product_key, tier, limits)
         VALUES ($1,$2,$3,$4::jsonb)
         ON CONFLICT (workspace_id, product_key) DO UPDATE
           SET tier = EXCLUDED.tier, limits = EXCLUDED.limits`,
        [workspaceId, key, snap.planId, limits],
      );
    }
  }

  private async event(
    tx: SqlExecutor,
    organizationId: string,
    actorUserId: string | null,
    kind: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO billing_events (id, organization_id, actor_user_id, kind, payload) VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [randomUUID(), organizationId, actorUserId, kind, JSON.stringify(payload)],
    );
  }
}
