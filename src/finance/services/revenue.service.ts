import { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { audit, contains, money, pageFrom, paged, Params, todayIso } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { type FinanceAccess, type FinanceScope, loadFinanceSettings } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';
import { openDate } from '../journal.js';
import { cancelRevenueSchedule, createRevenueSchedule, REV_METHODS, runRecognition, splitSchedule } from '../revenue.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const revScheduleBody = z.object({
  invoiceId: z.string().uuid(),
  startDate: date,
  endDate: date,
  method: z.enum(REV_METHODS).default('daily'),
  revenueAccountId: z.string().uuid().nullable().optional(),
});
export const revPreviewBody = z.object({
  amount: z.coerce.number().refine((n) => n !== 0, 'Enter an amount').refine((n) => Math.abs(n) <= 1e12),
  startDate: date,
  endDate: date,
  method: z.enum(REV_METHODS).default('daily'),
});
export const revListQuery = z.object({
  status: z.enum(['active', 'completed', 'cancelled', 'all']).optional(),
  q: z.string().trim().max(200).optional(),
  subscriptionId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const revCancelBody = z.object({ reason: z.string().trim().min(3).max(500) });
export const revRunBody = z.object({ asOf: date.optional() });
export const revInvoiceQuery = z.object({ q: z.string().trim().max(200).optional() });

const BASE_SELECT = `
  SELECT s.id, s.number, s.source_kind AS "sourceKind", s.status, s.description, s.amount::float AS amount, s.currency,
         s.start_date::text AS "startDate", s.end_date::text AS "endDate", s.method, s.document_date::text AS "documentDate",
         s.invoice_id AS "invoiceId", v.invoice_number AS "invoiceNumber", s.credit_note_id AS "creditNoteId", n.number AS "creditNoteNumber",
         s.subscription_id AS "subscriptionId", sub.number AS "subscriptionNumber", s.company_id AS "companyId", c.name AS "customerName",
         s.revenue_account_id AS "revenueAccountId", a.code AS "revenueAccountCode", a.name AS "revenueAccountName",
         coalesce((SELECT sum(l.amount) FROM fin_rev_schedule_lines l WHERE l.schedule_id = s.id AND l.recognized_on IS NOT NULL), 0)::float AS recognized,
         s.deferral_entry_id IS NOT NULL AS "deferralPosted", s.cancel_reason AS "cancelReason", s.created_at AS "createdAt"
    FROM fin_rev_schedules s
    LEFT JOIN crm_invoices v ON v.id = s.invoice_id
    LEFT JOIN sls_credit_notes n ON n.id = s.credit_note_id
    LEFT JOIN sls_subscriptions sub ON sub.id = s.subscription_id
    LEFT JOIN crm_companies c ON c.id = s.company_id
    LEFT JOIN fin_accounts a ON a.id = s.revenue_account_id`;

/**
 * Revenue recognition: invoices for a service period (subscriptions, support contracts, prepaid retainers) are deferred
 * on issue and released month by month as the service is delivered. Credit notes carry negative schedules.
 */
export class RevenueService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
    private readonly logger: Logger,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<FinanceScope> {
    return this.access.scope(tx, actor, workspaceId, F.revenue);
  }

  /** Deferred balance, what releases in each coming month, what was recognized lately and what the next run will post. */
  async summary(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const today = todayIso();
      const [head] = await tx.query<{ deferred: number; active: number; toDefer: number; toRecognize: number; recognizedThisMonth: number }>(
        `SELECT coalesce(sum(l.amount) FILTER (WHERE l.recognized_on IS NULL AND s.status = 'active'), 0)::float AS deferred,
                count(DISTINCT s.id) FILTER (WHERE s.status = 'active')::int AS active,
                count(DISTINCT s.id) FILTER (WHERE s.status = 'active' AND s.deferral_entry_id IS NULL AND s.document_date <= $2)::int AS "toDefer",
                count(*) FILTER (WHERE s.status = 'active' AND l.recognized_on IS NULL AND l.period_end <= $2)::int AS "toRecognize",
                coalesce(sum(l.amount) FILTER (WHERE l.recognized_on >= date_trunc('month', $2::date)), 0)::float AS "recognizedThisMonth"
           FROM fin_rev_schedules s JOIN fin_rev_schedule_lines l ON l.schedule_id = s.id
          WHERE s.workspace_id = $1 AND s.status <> 'cancelled'`,
        [workspaceId, today],
      );
      const waterfall = await tx.query<{ month: string; amount: number }>(
        `SELECT to_char(m.month, 'YYYY-MM') AS month, coalesce(sum(l.amount), 0)::float AS amount
           FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $2::date) + interval '11 months', interval '1 month') m(month)
           LEFT JOIN fin_rev_schedule_lines l ON l.workspace_id = $1 AND l.recognized_on IS NULL AND date_trunc('month', l.period_end) = m.month
                 AND EXISTS (SELECT 1 FROM fin_rev_schedules s WHERE s.id = l.schedule_id AND s.status = 'active')
          GROUP BY m.month ORDER BY m.month`,
        [workspaceId, today],
      );
      const [later] = await tx.query<{ amount: number }>(
        `SELECT coalesce(sum(l.amount), 0)::float AS amount FROM fin_rev_schedule_lines l JOIN fin_rev_schedules s ON s.id = l.schedule_id
          WHERE l.workspace_id = $1 AND s.status = 'active' AND l.recognized_on IS NULL AND l.period_end >= date_trunc('month', $2::date) + interval '12 months'`,
        [workspaceId, today],
      );
      const history = await tx.query<{ month: string; amount: number }>(
        `SELECT to_char(m.month, 'YYYY-MM') AS month, coalesce(sum(l.amount), 0)::float AS amount
           FROM generate_series(date_trunc('month', $2::date) - interval '5 months', date_trunc('month', $2::date), interval '1 month') m(month)
           LEFT JOIN fin_rev_schedule_lines l ON l.workspace_id = $1 AND l.recognized_on IS NOT NULL AND date_trunc('month', l.recognized_on) = m.month
                 AND EXISTS (SELECT 1 FROM fin_rev_schedules s WHERE s.id = l.schedule_id AND s.status <> 'cancelled')
          GROUP BY m.month ORDER BY m.month`,
        [workspaceId, today],
      );
      const [ledger] = await tx.query<{ balance: number | null }>(
        `SELECT sum(jl.credit - jl.debit)::float AS balance FROM fin_journal_lines jl
           JOIN fin_journal_entries j ON j.id = jl.entry_id AND j.status IN ('posted','reversed')
           JOIN fin_accounts a ON a.id = jl.account_id AND a.system_key = 'deferred_revenue'
          WHERE jl.workspace_id = $1`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        deferredBalance: head?.deferred ?? 0,
        ledgerBalance: money(ledger?.balance ?? 0),
        activeSchedules: head?.active ?? 0,
        recognizedThisMonth: head?.recognizedThisMonth ?? 0,
        pending: { toDefer: head?.toDefer ?? 0, toRecognize: head?.toRecognize ?? 0 },
        waterfall,
        beyond: later?.amount ?? 0,
        history,
        lockDate: scope.settings.lockDate,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof revListQuery>) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['s.workspace_id = $1'];
      const status = query.status ?? 'active';
      if (status !== 'all') where.push(`s.status = ${p.add(status)}`);
      if (query.subscriptionId) where.push(`s.subscription_id = ${p.add(query.subscriptionId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(s.number ILIKE ${t} OR s.description ILIKE ${t} OR v.invoice_number ILIKE ${t} OR n.number ILIKE ${t} OR c.name ILIKE ${t})`);
      }
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM fin_rev_schedules s LEFT JOIN crm_invoices v ON v.id = s.invoice_id
           LEFT JOIN sls_credit_notes n ON n.id = s.credit_note_id LEFT JOIN crm_companies c ON c.id = s.company_id WHERE ${clause}`,
        p.values,
      );
      const items = await tx.query(`${BASE_SELECT} WHERE ${clause} ORDER BY s.start_date DESC, s.number DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`, p.values);
      return paged(items, count?.total ?? 0, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      return this.load(tx, workspaceId, id);
    });
  }

  private async load(tx: SqlExecutor, workspaceId: string, id: string) {
    const [schedule] = await tx.query<Record<string, unknown>>(`${BASE_SELECT} WHERE s.id = $1 AND s.workspace_id = $2`, [id, workspaceId]);
    if (!schedule) throw new NotFoundError('Revenue schedule', id);
    const lines = await tx.query(
      `SELECT l.id, l.line_no AS "lineNo", l.period_start::text AS "periodStart", l.period_end::text AS "periodEnd", l.amount::float AS amount,
              l.recognized_on::text AS "recognizedOn", l.entry_id AS "entryId", j.number AS "entryNumber"
         FROM fin_rev_schedule_lines l LEFT JOIN fin_journal_entries j ON j.id = l.entry_id
        WHERE l.schedule_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const [deferral] = await tx.query<{ id: string; number: string }>(
      `SELECT j.id, j.number FROM fin_rev_schedules s JOIN fin_journal_entries j ON j.id = s.deferral_entry_id WHERE s.id = $1`,
      [id],
    );
    return { ...schedule, lines, deferralEntry: deferral ?? null };
  }

  /** Sent or paid invoices with no live schedule yet, for deferring by hand. */
  async invoices(actor: Actor, workspaceId: string, query: z.infer<typeof revInvoiceQuery>) {
    return this.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId);
      const p = new Params([workspaceId]);
      const where = [`v.workspace_id = $1`, `v.deleted_at IS NULL`, `v.status IN ('sent','paid')`, `v.amount > v.tax_total`,
        `NOT EXISTS (SELECT 1 FROM fin_rev_schedules s WHERE s.invoice_id = v.id AND s.status <> 'cancelled')`];
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(v.invoice_number ILIKE ${t} OR c.name ILIKE ${t})`);
      }
      return tx.query(
        `SELECT v.id, v.invoice_number AS number, c.name AS "customerName", (v.amount - v.tax_total)::float AS net, v.currency,
                coalesce(v.issued_on, v.created_at::date)::text AS "issuedOn"
           FROM crm_invoices v LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE ${where.join(' AND ')} ORDER BY coalesce(v.issued_on, v.created_at::date) DESC LIMIT 50`,
        p.values,
      );
    });
  }

  /** What a schedule would release each month — shown before saving. */
  preview(body: z.infer<typeof revPreviewBody>) {
    return { lines: splitSchedule(body.amount, body.startDate, body.endDate, body.method) };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof revScheduleBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [invoice] = await tx.query<{ id: string; number: string; status: string; net: number; currency: string; companyId: string | null; issuedOn: string; customer: string | null }>(
        `SELECT v.id, v.invoice_number AS number, v.status, (v.amount - v.tax_total)::float AS net, upper(v.currency) AS currency,
                v.company_id AS "companyId", coalesce(v.issued_on, v.created_at::date)::text AS "issuedOn", c.name AS customer
           FROM crm_invoices v LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE v.id = $1 AND v.workspace_id = $2 AND v.deleted_at IS NULL FOR UPDATE OF v`,
        [body.invoiceId, workspaceId],
      );
      if (!invoice) throw new NotFoundError('Invoice', body.invoiceId);
      if (!['sent', 'paid'].includes(invoice.status)) throw new ConflictError('FIN_REV_INVOICE_STATE', `A ${invoice.status} invoice cannot be deferred`);
      if (invoice.net <= 0) throw new ValidationError({ invoiceId: 'This invoice has no net revenue to defer' });
      const taken = await tx.query(`SELECT 1 FROM fin_rev_schedules WHERE invoice_id = $1 AND status <> 'cancelled'`, [invoice.id]);
      if (taken[0]) throw new ConflictError('FIN_REV_EXISTS', 'This invoice already has a revenue schedule');
      if (body.revenueAccountId) {
        const [acc] = await tx.query<{ type: string; active: boolean }>(
          `SELECT account_type AS type, is_active AS active FROM fin_accounts WHERE id = $1 AND workspace_id = $2`,
          [body.revenueAccountId, workspaceId],
        );
        if (!acc || acc.type !== 'revenue' || !acc.active) throw new ValidationError({ revenueAccountId: 'Pick an active revenue account' });
      }
      const created = await createRevenueSchedule(tx, {
        organizationId: scope.organizationId, workspaceId, sourceKind: 'invoice', invoiceId: invoice.id, companyId: invoice.companyId,
        description: `Invoice ${invoice.number}${invoice.customer ? ` · ${invoice.customer}` : ''}`, amount: invoice.net, currency: invoice.currency,
        startDate: body.startDate, endDate: body.endDate, method: body.method, revenueAccountId: body.revenueAccountId ?? null,
        documentDate: invoice.issuedOn, userId: actor.userId,
      });
      await this.audit(tx, scope, created.id, 'created', { invoiceId: invoice.id, amount: invoice.net }, created.number);
      return this.load(tx, workspaceId, created.id);
    });
  }

  /** Stops deferring: reverses what the schedule posted, so the invoice's revenue counts in full on its own date. */
  async cancel(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof revCancelBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [row] = await tx.query<{ status: string; number: string }>(
        `SELECT status, number FROM fin_rev_schedules WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (!row) throw new NotFoundError('Revenue schedule', id);
      if (row.status !== 'active') throw new ConflictError('FIN_REV_STATE', `A ${row.status} schedule cannot be cancelled`);
      await cancelRevenueSchedule(tx, workspaceId, id, openDate(todayIso(), scope.settings.lockDate), actor.userId, body.reason);
      await this.audit(tx, scope, id, 'cancelled', { reason: body.reason }, row.number);
      return this.load(tx, workspaceId, id);
    });
  }

  async run(actor: Actor, workspaceId: string, body: z.infer<typeof revRunBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const asOf = body.asOf ?? todayIso();
      if (asOf > todayIso()) throw new ValidationError({ asOf: 'Revenue cannot be recognized ahead of time' });
      const result = await runRecognition(tx, scope.organizationId, workspaceId, scope.settings, asOf, actor.userId);
      await this.audit(tx, scope, null, 'recognition_run', { asOf, ...result }, null);
      return { asOf, ...result };
    });
  }

  /** Scheduler pass: every workspace with automatic posting on and something left to defer or release. */
  async tick(): Promise<void> {
    const workspaces = await this.sql.read((tx) =>
      tx.query<{ workspaceId: string; organizationId: string }>(
        `SELECT fs.workspace_id AS "workspaceId", fs.organization_id AS "organizationId"
           FROM fin_settings fs JOIN core_workspaces w ON w.id = fs.workspace_id AND w.deleted_at IS NULL
          WHERE fs.auto_post AND EXISTS (SELECT 1 FROM fin_rev_schedules s WHERE s.workspace_id = fs.workspace_id AND s.status = 'active')`,
      ),
    );
    for (const ws of workspaces) {
      try {
        await this.sql.run(async (tx) => {
          const settings = await loadFinanceSettings(tx, ws.workspaceId);
          await runRecognition(tx, ws.organizationId, ws.workspaceId, settings, todayIso(), null);
        });
      } catch (error) {
        this.logger.warn({ workspaceId: ws.workspaceId, error: error instanceof Error ? error.message : String(error) }, 'revenue recognition failed');
      }
    }
  }

  private audit(tx: SqlExecutor, scope: FinanceScope, entityId: string | null, action: string, data: Record<string, unknown>, ref: string | null) {
    return audit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor,
      entity: 'fin_rev_schedule', entityId, entityRef: ref, action, data,
    });
  }
}
