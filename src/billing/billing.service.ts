import { randomBytes, randomUUID } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import type { AppConfig } from '../config/app-config.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { Actor } from '../types/actor.js';
import {
  BILLING_PLANS,
  invoiceTotal,
  planById,
  planRank,
  type PlanId,
} from './catalog.js';
import type { EntitlementService } from './entitlement.service.js';
import {
  formatPayuAmount,
  type PayuCallbackPayload,
  PayuClient,
  verifyReverseHash,
} from './payu.js';

export type CheckoutInput = {
  planId: string;
  method?: 'hosted' | 'upi' | 'nb' | 'card';
  phone?: string;
};

function asRecord(body: unknown): PayuCallbackPayload {
  if (!body || typeof body !== 'object') return {};
  const out: PayuCallbackPayload = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    out[key] = Array.isArray(value) ? String(value[0] ?? '') : String(value);
  }
  return out;
}

function amountsMatch(expected: number, actual: number): boolean {
  return Math.abs(expected - actual) < 0.02;
}

export class BillingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly entitlements: EntitlementService,
    private readonly payu: PayuClient,
  ) {}

  catalog() {
    return {
      currency: 'INR',
      gstPercent: this.config.billingGstPercent,
      trialDays: 7,
      plans: BILLING_PLANS.map((plan) => ({
        ...plan,
        gst: invoiceTotal(plan.amountInr, this.config.billingGstPercent),
      })),
    };
  }

  async subscription(actor: Actor) {
    return this.entitlements.snapshotForActor(actor);
  }

  async invoices(actor: Actor, page?: PageQuery) {
    const organizationId = this.requireOrg(actor);
    return this.sql.read(async (tx) => {
      const count = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM billing_invoices WHERE organization_id = $1`,
        [organizationId],
      );
      const total = count[0]?.n ?? 0;
      const rows = page
        ? await tx.query(
            `SELECT id, number, plan_id AS "planId", status, currency, subtotal_inr AS "subtotalInr",
                    gst_percent AS "gstPercent", gst_inr AS "gstInr", total_inr AS "totalInr",
                    period_start AS "periodStart", period_end AS "periodEnd", paid_at AS "paidAt", created_at AS "createdAt"
               FROM billing_invoices WHERE organization_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
            [organizationId, page.pageSize, page.offset],
          )
        : await tx.query(
            `SELECT id, number, plan_id AS "planId", status, currency, subtotal_inr AS "subtotalInr",
                    gst_percent AS "gstPercent", gst_inr AS "gstInr", total_inr AS "totalInr",
                    period_start AS "periodStart", period_end AS "periodEnd", paid_at AS "paidAt", created_at AS "createdAt"
               FROM billing_invoices WHERE organization_id = $1 ORDER BY created_at DESC`,
            [organizationId],
          );
      return page ? pageOf(rows, total, page) : { items: rows, total };
    });
  }

  async payment(actor: Actor, txnid: string) {
    const organizationId = this.requireOrg(actor);
    return this.sql.read(async (tx) => {
      const rows = await tx.query(
        `SELECT p.txnid, p.mihpayid, p.amount_inr AS "amountInr", p.status, p.method, p.failure_reason AS "failureReason",
                p.created_at AS "createdAt", i.plan_id AS "planId", i.number AS "invoiceNumber"
           FROM billing_payments p
           JOIN billing_invoices i ON i.id = p.invoice_id
          WHERE p.txnid = $1 AND p.organization_id = $2`,
        [txnid, organizationId],
      );
      if (!rows[0]) throw new NotFoundError('Payment', txnid);
      return rows[0];
    });
  }

  async checkout(actor: Actor, input: CheckoutInput) {
    this.assertCanManage(actor);
    const organizationId = this.requireOrg(actor);
    const plan = planById(input.planId);
    if (!plan) throw new DomainError('UNKNOWN_PLAN', 'That plan is not available');
    const snap = await this.entitlements.snapshot(organizationId, actor);

    if (snap.access && snap.status === 'active' && planRank(plan.id) < planRank(snap.planId) && snap.source === 'payu') {
      await this.entitlements.scheduleDowngrade(organizationId, plan.id, actor.userId);
      return { scheduled: true, planId: plan.id, subscription: await this.entitlements.snapshot(organizationId, actor) };
    }

    const totals = invoiceTotal(plan.amountInr, this.config.billingGstPercent);
    const invoiceId = randomUUID();
    const paymentId = randomUUID();
    const txnid = `HLQ${Date.now().toString(36)}${randomBytes(4).toString('hex')}`.slice(0, 25);
    const number = `HLQ-${this.clock.now().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex').toUpperCase()}`;
    const buyer = await this.buyer(actor.userId);
    const phone = (input.phone ?? buyer.phone ?? '9999999999').replace(/[^\d]/g, '').slice(-10) || '9999999999';

    await this.sql.run(async (tx) => {
      const sub = await tx.query<{ id: string }>(`SELECT id FROM billing_subscriptions WHERE organization_id = $1`, [organizationId]);
      await tx.query(
        `INSERT INTO billing_invoices (
           id, organization_id, subscription_id, plan_id, number, status, subtotal_inr, gst_percent, gst_inr, total_inr, created_by
         ) VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8,$9,$10)`,
        [
          invoiceId,
          organizationId,
          sub[0]?.id ?? null,
          plan.id,
          number,
          totals.subtotal,
          this.config.billingGstPercent,
          totals.gst,
          totals.total,
          actor.userId,
        ],
      );
      await tx.query(
        `INSERT INTO billing_payments (id, organization_id, invoice_id, txnid, amount_inr, status, method)
         VALUES ($1,$2,$3,$4,$5,'created',$6)`,
        [paymentId, organizationId, invoiceId, txnid, totals.total, input.method ?? 'hosted'],
      );
    });

    const callback = `${this.config.apiPublicUrl}/api/v1/public/billing/payu/callback`;
    const fields = this.payu.hostedFields({
      txnid,
      amount: formatPayuAmount(totals.total),
      productinfo: `Holqen ${plan.name} monthly`,
      firstname: buyer.firstName || 'Holqen',
      email: buyer.email,
      phone,
      surl: callback,
      furl: callback,
      udf1: organizationId,
      udf2: plan.id,
      udf3: invoiceId,
      udf4: actor.userId,
      udf5: '',
    });

    const method = input.method ?? 'hosted';
    if (this.payu && this.config.payu.stub) {
      return {
        scheduled: false,
        mode: 'stub' as const,
        txnid,
        invoiceId,
        amount: totals,
        planId: plan.id,
        action: this.payu.paymentAction(),
        fields,
      };
    }

    if (method === 'upi' || method === 'nb' || (method === 'card' && this.config.payu.s2sCards)) {
      const extra: Record<string, string> =
        method === 'upi'
          ? { pg: 'UPI', bankcode: 'UPI', txn_s2s_flow: '4' }
          : method === 'nb'
            ? { pg: 'NB', txn_s2s_flow: '4' }
            : { pg: 'CC', txn_s2s_flow: '4' };
      const initiated = await this.payu.initiateS2s(fields, extra);
      return {
        scheduled: false,
        mode: 's2s' as const,
        txnid,
        invoiceId,
        amount: totals,
        planId: plan.id,
        action: this.payu.paymentAction(),
        fields,
        redirectUrl: initiated.redirectUrl,
        acsHtml: initiated.acsHtml,
      };
    }

    return {
      scheduled: false,
      mode: 'hosted' as const,
      txnid,
      invoiceId,
      amount: totals,
      planId: plan.id,
      action: this.payu.paymentAction(),
      fields,
    };
  }

  async completeStub(actor: Actor, txnid: string) {
    if (!this.config.payu.stub) throw new AuthorizationError('FORBIDDEN', 'Stub payments are disabled');
    this.assertCanManage(actor);
    const payment = await this.payment(actor, txnid);
    if ((payment as { status: string }).status === 'paid') return this.payment(actor, txnid);
    await this.settle(txnid, { status: 'success', amount: String((payment as { amountInr: string | number }).amountInr), txnid }, true);
    return this.payment(actor, txnid);
  }

  async handleCallback(body: unknown): Promise<{ ok: boolean; txnid: string; status: string }> {
    const payload = asRecord(body);
    const txnid = payload.txnid ?? '';
    if (!txnid) throw new DomainError('PAYU_CALLBACK_INVALID', 'PayU callback is missing a transaction id');
    if (!this.config.payu.stub && !verifyReverseHash(payload, this.config.payu.merchantSalt)) {
      throw new AuthorizationError('PAYU_HASH_INVALID', 'PayU response hash could not be verified');
    }
    const settled = await this.settle(txnid, payload, this.config.payu.stub);
    return { ok: settled.status === 'paid', txnid, status: settled.status };
  }

  async handleWebhook(body: unknown): Promise<{ ok: boolean; txnid: string; status: string }> {
    return this.handleCallback(body);
  }

  private async settle(txnid: string, payload: PayuCallbackPayload, stub: boolean): Promise<{ status: string }> {
    const payment = await this.sql.read(async (tx) => {
      const rows = await tx.query<{
        id: string;
        organizationId: string;
        invoiceId: string;
        amountInr: string;
        status: string;
        planId: PlanId;
        createdBy: string | null;
      }>(
        `SELECT p.id, p.organization_id AS "organizationId", p.invoice_id AS "invoiceId", p.amount_inr AS "amountInr",
                p.status, i.plan_id AS "planId", i.created_by AS "createdBy"
           FROM billing_payments p
           JOIN billing_invoices i ON i.id = p.invoice_id
          WHERE p.txnid = $1`,
        [txnid],
      );
      return rows[0] ?? null;
    });
    if (!payment) throw new NotFoundError('Payment', txnid);
    if (payment.status === 'paid') return { status: 'paid' };

    if (!stub) {
      const verified = await this.payu.verifyPayment(txnid);
      if (verified.status === 'pending') {
        await this.markPayment(payment.id, 'pending', payload.hash ?? null, null, null);
        return { status: 'pending' };
      }
      if (verified.status !== 'paid') {
        await this.fail(payment, verified.reason);
        return { status: 'failed' };
      }
      if (!amountsMatch(Number(payment.amountInr), verified.amount)) {
        await this.fail(payment, 'PayU captured a different amount than the invoice');
        throw new DomainError('PAYU_AMOUNT_MISMATCH', 'Captured amount does not match the invoice');
      }
      await this.markPaid(payment, verified.mihpayid, payload.hash ?? null, payload.mode ?? payload.pg ?? null);
      return { status: 'paid' };
    }

    const posted = Number(payload.amount ?? payment.amountInr);
    if (!amountsMatch(Number(payment.amountInr), posted)) {
      await this.fail(payment, 'Posted amount does not match the invoice');
      throw new DomainError('PAYU_AMOUNT_MISMATCH', 'Posted amount does not match the invoice');
    }
    if ((payload.status ?? 'success').toLowerCase() !== 'success') {
      await this.fail(payment, payload.error_Message ?? 'Payment failed');
      return { status: 'failed' };
    }
    await this.markPaid(payment, payload.mihpayid ?? `stub-${txnid}`, payload.hash ?? 'stub', 'stub');
    return { status: 'paid' };
  }

  private async markPaid(
    payment: { id: string; invoiceId: string; organizationId: string; planId: PlanId; createdBy: string | null },
    mihpayid: string,
    hash: string | null,
    method: string | null,
  ): Promise<void> {
    const now = this.clock.now().toISOString();
    await this.sql.run(async (tx) => {
      await tx.query(
        `UPDATE billing_payments SET status = 'paid', mihpayid = $2, verified_hash = $3, method = COALESCE($4, method), updated_at = now()
          WHERE id = $1 AND status <> 'paid'`,
        [payment.id, mihpayid, hash, method],
      );
      await tx.query(
        `UPDATE billing_invoices SET status = 'paid', paid_at = $2, period_start = $2, period_end = $2::timestamptz + interval '30 days', updated_at = now()
          WHERE id = $1`,
        [payment.invoiceId, now],
      );
    });
    await this.entitlements.activatePaidPlan(payment.organizationId, payment.planId, payment.createdBy);
  }

  private async fail(
    payment: { id: string; invoiceId: string },
    reason: string,
  ): Promise<void> {
    await this.sql.run(async (tx) => {
      await tx.query(
        `UPDATE billing_payments SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1 AND status <> 'paid'`,
        [payment.id, reason],
      );
      await tx.query(`UPDATE billing_invoices SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'open'`, [
        payment.invoiceId,
      ]);
    });
  }

  private async markPayment(id: string, status: string, hash: string | null, mihpayid: string | null, reason: string | null) {
    await this.sql.run(async (tx) => {
      await tx.query(
        `UPDATE billing_payments SET status = $2, verified_hash = COALESCE($3, verified_hash), mihpayid = COALESCE($4, mihpayid),
                failure_reason = $5, updated_at = now() WHERE id = $1 AND status <> 'paid'`,
        [id, status, hash, mihpayid, reason],
      );
    });
  }

  private async buyer(userId: string): Promise<{ email: string; firstName: string; phone: string | null }> {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<{ email: string; firstName: string; phone: string | null }>(
        `SELECT email, first_name AS "firstName", phone FROM core_users WHERE id = $1`,
        [userId],
      );
      if (!rows[0]) throw new NotFoundError('User', userId);
      return rows[0];
    });
  }

  private requireOrg(actor: Actor): string {
    if (!actor.organizationId) throw new NotFoundError('Organization');
    return actor.organizationId;
  }

  private assertCanManage(actor: Actor): void {
    if (!actor.isOrgAdmin && !actor.isSuper) {
      throw new AuthorizationError('FORBIDDEN', 'Only organization admins can manage billing');
    }
  }
}
