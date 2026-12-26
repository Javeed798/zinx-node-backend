import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { addDaysIso, money, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, SLS_SLUGS as S, slsAudit } from '../common.js';
import { addMonthsIso } from './subscriptions.service.js';

export const COMMISSION_BASES = ['invoiced', 'collected'] as const;
export const COMMISSION_PERIODS = ['month', 'quarter'] as const;
type Basis = (typeof COMMISSION_BASES)[number];
type Period = (typeof COMMISSION_PERIODS)[number];

const rate = z.coerce.number().min(0).max(100);
export const planBody = z.object({
  name: z.string().trim().min(1).max(120),
  basis: z.enum(COMMISSION_BASES).default('collected'),
  period: z.enum(COMMISSION_PERIODS).default('month'),
  baseRate: rate,
  quota: z.coerce.number().gt(0).max(1e12).nullable().optional(),
  acceleratorRate: rate.nullable().optional(),
  active: z.boolean().default(true),
  notes: z.string().trim().max(2000).nullable().optional(),
  userIds: z.array(z.string().uuid()).max(500).optional(),
});
export const planPatch = planBody.partial();
export const planMembersBody = z.object({ userIds: z.array(z.string().uuid()).max(500) });
export const statementsQuery = z.object({ date: z.string().regex(ISO_DATE).optional() });
export const statementQuery = z.object({ userId: z.string().uuid(), date: z.string().regex(ISO_DATE).optional() });
export const approveBody = z.object({ userId: z.string().uuid(), date: z.string().regex(ISO_DATE).optional() });
export const payBody = z.object({ reference: z.string().trim().max(200).nullable().optional() });

type Plan = { id: string; name: string; basis: Basis; period: Period; baseRate: number; quota: number | null; acceleratorRate: number | null };
type Line = { kind: 'invoice' | 'credit_note' | 'payment'; id: string; ref: string; customer: string | null; date: string; amount: number };

/** The rep a customer invoice counts for: the subscription's owner, else the sales order's, else the deal's, else whoever raised it. */
export const CREDITED_REP = (v: string) => `coalesce(
  (SELECT s.owner_user_id FROM sls_subscription_invoices si JOIN sls_subscriptions s ON s.id = si.subscription_id WHERE si.invoice_id = ${v}.id),
  (SELECT o.owner_user_id FROM sls_orders o WHERE o.id = ${v}.sales_order_id),
  (SELECT d.owner_user_id FROM crm_deals d WHERE d.id = ${v}.deal_id),
  ${v}.owner_user_id)`;
const USER_NAME = (u: string) => `coalesce(nullif(trim(concat_ws(' ', ${u}.first_name, ${u}.last_name)), ''), ${u}.email)`;

export function periodOf(period: Period, dateIso: string): { start: string; end: string; label: string } {
  const [y, m] = dateIso.split('-').map(Number) as [number, number];
  const startMonth = period === 'quarter' ? Math.floor((m - 1) / 3) * 3 + 1 : m;
  const start = `${y}-${String(startMonth).padStart(2, '0')}-01`;
  const end = addDaysIso(addMonthsIso(start, period === 'quarter' ? 3 : 1), -1);
  const label = period === 'quarter' ? `Q${Math.floor((startMonth - 1) / 3) + 1} ${y}` : new Date(`${start}T00:00:00Z`).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { start, end, label };
}

/** Base rate up to quota, accelerator rate on everything above it; credit notes can take the total below zero. */
export function commissionOf(plan: Pick<Plan, 'baseRate' | 'quota' | 'acceleratorRate'>, revenue: number): number {
  if (plan.quota && plan.acceleratorRate !== null && revenue > plan.quota) {
    return money((plan.quota * plan.baseRate) / 100 + ((revenue - plan.quota) * plan.acceleratorRate) / 100);
  }
  return money((revenue * plan.baseRate) / 100);
}

/**
 * Sales commissions: plans pay reps a rate on invoiced or collected revenue (net of tax) with an accelerator
 * above quota and clawbacks for credit notes. Reps see their own statement; managers approve and mark payouts,
 * which freezes the figures even if invoices change later.
 */
export class CommissionsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.access.scope(tx, actor, workspaceId, S.commissions, [S.commissions]);
  }

  private manages(scope: SupplyScope) {
    return this.access.can(scope, S.commissions, AccessLevel.UPDATE);
  }

  // ---- plans

  async plans(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const plans = await tx.query(
        `SELECT p.id, p.name, p.basis, p.period, p.base_rate::float AS "baseRate", p.quota::float AS quota,
                p.accelerator_rate::float AS "acceleratorRate", p.active, p.notes,
                coalesce((SELECT json_agg(json_build_object('userId', u.id, 'name', ${USER_NAME('u')}) ORDER BY u.first_name)
                            FROM sls_commission_plan_members m JOIN core_users u ON u.id = m.user_id WHERE m.plan_id = p.id), '[]'::json) AS members
           FROM sls_commission_plans p
          WHERE p.workspace_id = $1 AND p.deleted_at IS NULL ${this.manages(scope) ? '' : `AND EXISTS (SELECT 1 FROM sls_commission_plan_members m WHERE m.plan_id = p.id AND m.user_id = $2)`}
          ORDER BY p.active DESC, p.name`,
        this.manages(scope) ? [workspaceId] : [workspaceId, actor.userId],
      );
      return { items: plans, canManage: this.manages(scope) };
    });
  }

  async people(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can list reps');
      return tx.query(
        `SELECT u.id, ${USER_NAME('u')} AS name, u.email, pm.plan_id AS "planId", p.name AS "planName"
           FROM core_members m JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
           LEFT JOIN sls_commission_plan_members pm ON pm.workspace_id = m.workspace_id AND pm.user_id = u.id
           LEFT JOIN sls_commission_plans p ON p.id = pm.plan_id
          WHERE m.workspace_id = $1 AND m.deleted_at IS NULL ORDER BY u.first_name, u.last_name LIMIT 500`,
        [workspaceId],
      );
    });
  }

  async createPlan(actor: Actor, workspaceId: string, body: z.infer<typeof planBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can create plans');
      this.checkAccelerator(body.quota ?? null, body.acceleratorRate ?? null);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO sls_commission_plans (id, workspace_id, name, basis, period, base_rate, quota, accelerator_rate, active, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, workspaceId, body.name, body.basis, body.period, body.baseRate, body.quota ?? null, body.acceleratorRate ?? null, body.active, body.notes ?? null, actor.userId],
      );
      if (body.userIds) await this.setMembers(tx, workspaceId, id, body.userIds);
      await slsAudit(tx, scope, 'sls_commission_plan', id, 'created', { ...body });
      return this.plan(tx, workspaceId, id);
    });
  }

  async updatePlan(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof planPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can change plans');
      const current = await this.plan(tx, workspaceId, id);
      this.checkAccelerator(body.quota === undefined ? current.quota : body.quota, body.acceleratorRate === undefined ? current.acceleratorRate : body.acceleratorRate);
      await tx.query(
        `UPDATE sls_commission_plans SET name = $2, basis = $3, period = $4, base_rate = $5, quota = $6, accelerator_rate = $7,
                active = $8, notes = $9, updated_at = now() WHERE id = $1`,
        [
          id, body.name ?? current.name, body.basis ?? current.basis, body.period ?? current.period, body.baseRate ?? current.baseRate,
          body.quota === undefined ? current.quota : body.quota, body.acceleratorRate === undefined ? current.acceleratorRate : body.acceleratorRate,
          body.active ?? current.active, body.notes === undefined ? current.notes : body.notes,
        ],
      );
      if (body.userIds) await this.setMembers(tx, workspaceId, id, body.userIds);
      await slsAudit(tx, scope, 'sls_commission_plan', id, 'updated', { ...body });
      return this.plan(tx, workspaceId, id);
    });
  }

  async setPlanMembers(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof planMembersBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can assign reps');
      await this.plan(tx, workspaceId, id);
      await this.setMembers(tx, workspaceId, id, body.userIds);
      await slsAudit(tx, scope, 'sls_commission_plan', id, 'members', { userIds: body.userIds });
      return this.plan(tx, workspaceId, id);
    });
  }

  async deletePlan(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can delete plans');
      await this.plan(tx, workspaceId, id);
      await tx.query(`DELETE FROM sls_commission_plan_members WHERE plan_id = $1`, [id]);
      await tx.query(`UPDATE sls_commission_plans SET deleted_at = now(), active = false, updated_at = now() WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_commission_plan', id, 'deleted', {});
      return { id, deleted: true };
    });
  }

  private checkAccelerator(quota: number | null, accelerator: number | null) {
    if (accelerator !== null && !quota) throw new ValidationError({ acceleratorRate: 'Set a quota for the accelerator to start from' });
  }

  private async setMembers(tx: SqlExecutor, workspaceId: string, planId: string, userIds: readonly string[]) {
    const unique = [...new Set(userIds)];
    if (unique.length) {
      const members = await tx.query<{ userId: string }>(
        `SELECT user_id AS "userId" FROM core_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, unique],
      );
      if (members.length !== unique.length) throw new ValidationError({ userIds: 'Every rep must be a member of this workspace' });
      const taken = await tx.query<{ name: string; plan: string }>(
        `SELECT ${USER_NAME('u')} AS name, p.name AS plan FROM sls_commission_plan_members m
           JOIN core_users u ON u.id = m.user_id JOIN sls_commission_plans p ON p.id = m.plan_id
          WHERE m.workspace_id = $1 AND m.user_id = ANY($2::uuid[]) AND m.plan_id <> $3 LIMIT 1`,
        [workspaceId, unique, planId],
      );
      if (taken[0]) throw new ConflictError('SLS_REP_ON_PLAN', `${taken[0].name} is already on ${taken[0].plan}; a rep can be on one plan`);
    }
    await tx.query(`DELETE FROM sls_commission_plan_members WHERE plan_id = $1 AND NOT (user_id = ANY($2::uuid[]))`, [planId, unique]);
    for (const userId of unique) {
      await tx.query(
        `INSERT INTO sls_commission_plan_members (plan_id, workspace_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [planId, workspaceId, userId],
      );
    }
  }

  private async plan(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<Plan & { active: boolean; notes: string | null; members: { userId: string; name: string }[] }>(
      `SELECT p.id, p.name, p.basis, p.period, p.base_rate::float AS "baseRate", p.quota::float AS quota,
              p.accelerator_rate::float AS "acceleratorRate", p.active, p.notes,
              coalesce((SELECT json_agg(json_build_object('userId', u.id, 'name', ${USER_NAME('u')}) ORDER BY u.first_name)
                          FROM sls_commission_plan_members m JOIN core_users u ON u.id = m.user_id WHERE m.plan_id = p.id), '[]'::json) AS members
         FROM sls_commission_plans p WHERE p.id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Commission plan', id);
    return rows[0];
  }

  // ---- statements

  /** Every rep's statement for the period containing `date` (reps without manage rights see only their own). */
  async statements(actor: Actor, workspaceId: string, query: z.infer<typeof statementsQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const date = query.date ?? todayIso();
      const manages = this.manages(scope);
      const reps = await tx.query<{ userId: string; name: string; planId: string }>(
        `SELECT m.user_id AS "userId", ${USER_NAME('u')} AS name, m.plan_id AS "planId"
           FROM sls_commission_plan_members m JOIN sls_commission_plans p ON p.id = m.plan_id AND p.deleted_at IS NULL AND p.active
           JOIN core_users u ON u.id = m.user_id
          WHERE m.workspace_id = $1 ${manages ? '' : 'AND m.user_id = $2'} ORDER BY u.first_name, u.last_name`,
        manages ? [workspaceId] : [workspaceId, actor.userId],
      );
      const items: Awaited<ReturnType<CommissionsService['statementFor']>>[] = [];
      for (const rep of reps) items.push(await this.statementFor(tx, workspaceId, rep.userId, rep.planId, date, false));
      const sum = (k: 'revenue' | 'commission') => money(items.reduce((s, i) => s + i[k], 0));
      return {
        date,
        currency: scope.settings.baseCurrency.toUpperCase(),
        canManage: manages,
        items: items.map(({ lines: _lines, ...rest }) => rest),
        totals: { revenue: sum('revenue'), commission: sum('commission'), unpaid: money(items.filter((i) => i.status !== 'paid').reduce((s, i) => s + i.commission, 0)) },
      };
    });
  }

  async statement(actor: Actor, workspaceId: string, query: z.infer<typeof statementQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      if (query.userId !== actor.userId && !this.manages(scope)) throw new AuthorizationError('SLS_COMMISSION_PRIVATE', 'You can only see your own commission statement');
      const planId = await this.planOf(tx, workspaceId, query.userId);
      return { currency: scope.settings.baseCurrency.toUpperCase(), ...(await this.statementFor(tx, workspaceId, query.userId, planId, query.date ?? todayIso(), true)) };
    });
  }

  async approve(actor: Actor, workspaceId: string, body: z.infer<typeof approveBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can approve statements');
      if (body.userId === actor.userId && !scope.privileged) throw new AuthorizationError('SLS_SELF_APPROVAL', 'Someone else has to approve your own commission');
      const planId = await this.planOf(tx, workspaceId, body.userId);
      const s = await this.statementFor(tx, workspaceId, body.userId, planId, body.date ?? todayIso(), true);
      if (s.status !== 'open') throw new ConflictError('SLS_STATEMENT_CLOSED', `This statement is already ${s.status}`);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO sls_commission_statements (id, workspace_id, plan_id, user_id, period_start, period_end, revenue, commission, attainment, lines, approved_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, workspaceId, planId, body.userId, s.periodStart, s.periodEnd, s.revenue, s.commission, s.attainment, JSON.stringify(s.lines), actor.userId],
      );
      await slsAudit(tx, scope, 'sls_commission_statement', id, 'approved', { userId: body.userId, periodStart: s.periodStart, commission: s.commission });
      return this.statementFor(tx, workspaceId, body.userId, planId, s.periodStart, true);
    });
  }

  async pay(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof payBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can record payouts');
      const row = await this.stored(tx, workspaceId, id);
      if (row.status !== 'approved') throw new ConflictError('SLS_STATEMENT_PAID', 'This statement is already paid');
      await tx.query(
        `UPDATE sls_commission_statements SET status = 'paid', paid_by = $2, paid_at = now(), payout_reference = $3 WHERE id = $1`,
        [id, actor.userId, body.reference ?? null],
      );
      await slsAudit(tx, scope, 'sls_commission_statement', id, 'paid', { reference: body.reference ?? null });
      return this.statementFor(tx, workspaceId, row.userId, row.planId, row.periodStart, true);
    });
  }

  async reopen(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, S.commissions, AccessLevel.UPDATE, 'Only commission managers can reopen statements');
      const row = await this.stored(tx, workspaceId, id);
      if (row.status === 'paid') throw new ConflictError('SLS_STATEMENT_PAID', 'A paid statement cannot be reopened');
      await tx.query(`DELETE FROM sls_commission_statements WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_commission_statement', id, 'reopened', {});
      return { id, reopened: true };
    });
  }

  private async stored(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ status: string; userId: string; planId: string; periodStart: string }>(
      `SELECT status, user_id AS "userId", plan_id AS "planId", period_start::text AS "periodStart"
         FROM sls_commission_statements WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Commission statement', id);
    return rows[0];
  }

  private async planOf(tx: SqlExecutor, workspaceId: string, userId: string) {
    const [row] = await tx.query<{ planId: string }>(
      `SELECT m.plan_id AS "planId" FROM sls_commission_plan_members m JOIN sls_commission_plans p ON p.id = m.plan_id AND p.deleted_at IS NULL
        WHERE m.workspace_id = $1 AND m.user_id = $2`,
      [workspaceId, userId],
    );
    if (!row) throw new NotFoundError('Commission plan for this rep');
    return row.planId;
  }

  private async statementFor(tx: SqlExecutor, workspaceId: string, userId: string, planId: string, date: string, withLines: boolean) {
    const [plan] = await tx.query<Plan>(
      `SELECT id, name, basis, period, base_rate::float AS "baseRate", quota::float AS quota, accelerator_rate::float AS "acceleratorRate"
         FROM sls_commission_plans WHERE id = $1`,
      [planId],
    );
    if (!plan) throw new NotFoundError('Commission plan', planId);
    const period = periodOf(plan.period, date);
    const [user] = await tx.query<{ name: string }>(`SELECT ${USER_NAME('u')} AS name FROM core_users u WHERE u.id = $1`, [userId]);
    const [saved] = await tx.query<{ id: string; status: 'approved' | 'paid'; revenue: number; commission: number; attainment: number | null; lines: Line[]; approvedAt: string; paidAt: string | null; reference: string | null; approvedBy: string | null }>(
      `SELECT s.id, s.status, s.revenue::float AS revenue, s.commission::float AS commission, s.attainment::float AS attainment, s.lines,
              s.approved_at AS "approvedAt", s.paid_at AS "paidAt", s.payout_reference AS reference, ${USER_NAME('a')} AS "approvedBy"
         FROM sls_commission_statements s LEFT JOIN core_users a ON a.id = s.approved_by
        WHERE s.workspace_id = $1 AND s.user_id = $2 AND s.period_start = $3`,
      [workspaceId, userId, period.start],
    );
    const head = {
      userId, name: user?.name ?? null, planId, planName: plan.name, basis: plan.basis, baseRate: plan.baseRate, quota: plan.quota,
      acceleratorRate: plan.acceleratorRate, periodStart: period.start, periodEnd: period.end, periodLabel: period.label,
    };
    if (saved) {
      return {
        ...head, statementId: saved.id, status: saved.status, revenue: saved.revenue, commission: saved.commission, attainment: saved.attainment,
        approvedAt: saved.approvedAt, approvedBy: saved.approvedBy, paidAt: saved.paidAt, reference: saved.reference, lines: withLines ? saved.lines : [],
      };
    }
    const lines = await this.revenueLines(tx, workspaceId, userId, plan.basis, period.start, period.end);
    const revenue = money(lines.reduce((s, l) => s + l.amount, 0));
    return {
      ...head, statementId: null, status: 'open' as const, revenue, commission: commissionOf(plan, revenue),
      attainment: plan.quota ? money((revenue / plan.quota) * 100) : null, approvedAt: null, approvedBy: null, paidAt: null, reference: null,
      lines: withLines ? lines : [],
    };
  }

  private revenueLines(tx: SqlExecutor, workspaceId: string, userId: string, basis: Basis, start: string, end: string) {
    if (basis === 'collected') {
      return tx.query<Line>(
        `SELECT 'payment' AS kind, p.id, p.number || ' · ' || v.invoice_number AS ref, c.name AS customer, p.received_on::text AS date,
                round(p.amount * coalesce(v.subtotal, v.amount) / nullif(v.amount, 0), 2)::float AS amount
           FROM sls_payments p JOIN crm_invoices v ON v.id = p.invoice_id LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE p.workspace_id = $1 AND p.status = 'recorded' AND p.received_on BETWEEN $3 AND $4 AND v.amount > 0
            AND ${CREDITED_REP('v')} = $2
          ORDER BY p.received_on, p.number`,
        [workspaceId, userId, start, end],
      );
    }
    return tx.query<Line>(
      `SELECT * FROM (
         SELECT 'invoice' AS kind, v.id, v.invoice_number AS ref, c.name AS customer, v.issued_on::text AS date,
                coalesce(v.subtotal, v.amount)::float AS amount
           FROM crm_invoices v LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE v.workspace_id = $1 AND v.status IN ('sent','paid') AND v.deleted_at IS NULL AND v.issued_on BETWEEN $3 AND $4
            AND ${CREDITED_REP('v')} = $2
         UNION ALL
         SELECT 'credit_note', n.id, n.number, c.name, n.issued_on::text, (-n.subtotal)::float
           FROM sls_credit_notes n JOIN crm_invoices v ON v.id = n.invoice_id LEFT JOIN crm_companies c ON c.id = n.company_id
          WHERE n.workspace_id = $1 AND n.status = 'issued' AND n.issued_on BETWEEN $3 AND $4 AND ${CREDITED_REP('v')} = $2
       ) x ORDER BY date, ref`,
      [workspaceId, userId, start, end],
    );
  }
}
