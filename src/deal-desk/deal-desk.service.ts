import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { ISO_DATE } from '../sales/common.js';
import type { SupplyAccess, SupplyScope } from '../supply/access.js';
import { addDaysIso, contains, money, nextNumber, pageFrom, paged, Params, todayIso } from '../supply/common.js';
import { auditOf } from '../supply/context.js';
import type { Actor } from '../types/actor.js';
import { refreshQuoteTotals } from './quote-totals.js';

export const DD_SLUGS = { quotes: 'crm.revenue.quotes', approvals: 'crm.revenue.approvals' } as const;
const PREFIXES = { crm_quote: 'QT' };

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const uuid = z.string().uuid().nullable().optional();
const date = z.string().regex(ISO_DATE);

const lineInput = z.object({
  productId: uuid,
  description: z.string().trim().min(1).max(500),
  quantity: z.coerce.number().gt(0).max(1e9),
  unitPrice: z.coerce.number().min(0).max(1e12),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  optional: z.boolean().default(false),
});
export const quoteBody = z.object({
  name: z.string().trim().min(1).max(200),
  dealId: uuid,
  companyId: uuid,
  contactId: uuid,
  validUntil: date.nullable().optional(),
  taxRate: z.coerce.number().min(0).max(100).optional(),
  terms: text(8000),
  notes: text(8000),
  lines: z.array(lineInput).min(1).max(200),
});
export const quotePatch = quoteBody.partial();
export const quoteListQuery = z.object({
  view: z.enum(['draft', 'approval', 'sent', 'accepted', 'declined', 'all']).optional(),
  q: z.string().trim().max(200).optional(),
  dealId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});
export const decisionBody = z.object({ note: text(1000) });
export const cpqSettingsBody = z.object({
  approvalDiscountPct: z.coerce.number().min(0).max(100),
  approvalTotal: z.coerce.number().gt(0).max(1e12).nullable().optional(),
  defaultValidDays: z.coerce.number().int().min(1).max(365),
  defaultTaxRate: z.coerce.number().min(0).max(100),
  defaultTerms: text(8000),
});
export const acceptBody = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(200),
  title: text(120),
  signature: z.string().trim().min(2).max(120),
  agree: z.literal(true),
  optionalLineIds: z.array(z.string().uuid()).max(200).default([]),
});
export const declineBody = z.object({ reason: text(1000), name: text(120) });
export const manualAcceptBody = z.object({ signerName: z.string().trim().min(2).max(120), note: text(1000) });
export const tokenParam = z.string().uuid();

type QuoteInput = z.infer<typeof quoteBody>;
type Settings = { approvalDiscountPct: number; approvalTotal: number | null; defaultValidDays: number; defaultTaxRate: number; defaultTerms: string | null };
type QuoteRow = {
  id: string;
  number: string | null;
  name: string;
  status: 'draft' | 'sent' | 'accepted' | 'rejected' | 'superseded';
  approvalStatus: 'not_required' | 'pending' | 'approved' | 'rejected';
  dealId: string | null;
  companyId: string | null;
  contactId: string | null;
  validUntil: string | null;
  submittedBy: string | null;
  publicToken: string | null;
  version: number;
  total: number;
  workspaceId: string;
};
export type ClientMeta = { ip: string | null; userAgent: string | null };

const DEFAULTS: Settings = { approvalDiscountPct: 20, approvalTotal: null, defaultValidDays: 30, defaultTaxRate: 0, defaultTerms: null };
const USER_NAME = (u: string) => `nullif(trim(concat_ws(' ', ${u}.first_name, ${u}.last_name)), '')`;
const EXPIRED = (q: string) => `(${q}.status = 'sent' AND ${q}.valid_until IS NOT NULL AND ${q}.valid_until < current_date)`;

/**
 * Deal desk (CPQ): priced quotes with line discounts and optional add-ons, discount/total approval routing,
 * a public link the customer opens to accept with a typed signature, revisions, and a full event trail.
 * An accepted quote wins its deal and can become a sales order or a subscription in Sales.
 */
export class DealDeskService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string = DD_SLUGS.quotes) {
    return this.access.scope(tx, actor, workspaceId, slug, [DD_SLUGS.quotes, DD_SLUGS.approvals]);
  }

  // ---- settings

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      return { ...(await this.loadSettings(tx, workspaceId)), canEdit: this.access.can(scope, DD_SLUGS.approvals, AccessLevel.UPDATE) };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof cpqSettingsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.approvals, AccessLevel.UPDATE, 'Only quote approvers can change the approval policy');
      await tx.query(
        `INSERT INTO crm_cpq_settings (workspace_id, approval_discount_pct, approval_total, default_valid_days, default_tax_rate, default_terms, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (workspace_id) DO UPDATE SET approval_discount_pct = $2, approval_total = $3, default_valid_days = $4,
           default_tax_rate = $5, default_terms = $6, updated_by = $7, updated_at = now()`,
        [workspaceId, body.approvalDiscountPct, body.approvalTotal ?? null, body.defaultValidDays, body.defaultTaxRate, body.defaultTerms ?? null, actor.userId],
      );
      await auditOf(tx, scope, 'crm_cpq_settings', null, 'updated', body);
      return { ...(await this.loadSettings(tx, workspaceId)), canEdit: true };
    });
  }

  private async loadSettings(tx: SqlExecutor, workspaceId: string): Promise<Settings> {
    const rows = await tx.query<Settings>(
      `SELECT approval_discount_pct::float AS "approvalDiscountPct", approval_total::float AS "approvalTotal",
              default_valid_days AS "defaultValidDays", default_tax_rate::float AS "defaultTaxRate", default_terms AS "defaultTerms"
         FROM crm_cpq_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    return rows[0] ?? DEFAULTS;
  }

  // ---- reads

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof quoteListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['q.workspace_id = $1', 'q.deleted_at IS NULL'];
      const view = query.view ?? 'all';
      if (view === 'draft') where.push(`q.status = 'draft' AND q.approval_status <> 'pending'`);
      else if (view === 'approval') where.push(`q.status = 'draft' AND q.approval_status = 'pending'`);
      else if (view === 'declined') where.push(`q.status = 'rejected'`);
      else if (view === 'all') where.push(`q.status <> 'superseded'`);
      else where.push(`q.status = ${p.add(view)}`);
      if (query.dealId) where.push(`q.deal_id = ${p.add(query.dealId)}`);
      if (query.q) {
        const t = p.add(contains(query.q));
        where.push(`(q.name ILIKE ${t} OR q.number ILIKE ${t} OR c.name ILIKE ${t} OR d.name ILIKE ${t})`);
      }
      const from = `FROM crm_quotes q LEFT JOIN crm_companies c ON c.id = q.company_id LEFT JOIN crm_deals d ON d.id = q.deal_id
                    LEFT JOIN crm_contacts ct ON ct.id = q.contact_id LEFT JOIN core_users u ON u.id = q.owner_user_id`;
      const clause = where.join(' AND ');
      const [count] = await tx.query<{ total: number }>(`SELECT count(*)::int AS total ${from} WHERE ${clause}`, p.values);
      const items = await tx.query(
        `SELECT q.id, q.number, q.version, q.name, q.status, q.approval_status AS "approvalStatus", ${EXPIRED('q')} AS expired,
                q.company_id AS "companyId", c.name AS "companyName", q.deal_id AS "dealId", d.name AS "dealName",
                ${USER_NAME('ct')} AS "contactName", ${USER_NAME('u')} AS "ownerName", q.currency,
                q.total::float AS total, q.subtotal::float AS subtotal, q.discount_total::float AS "discountTotal",
                CASE WHEN q.subtotal + q.discount_total > 0 THEN round(q.discount_total * 100 / (q.subtotal + q.discount_total), 1) ELSE 0 END::float AS "discountPct",
                to_char(q.valid_until, 'YYYY-MM-DD') AS "validUntil", q.sent_at AS "sentAt", q.view_count AS "viewCount",
                q.last_viewed_at AS "lastViewedAt", q.signed_at AS "signedAt", q.updated_at AS "updatedAt"
           ${from} WHERE ${clause}
          ORDER BY q.updated_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [stats] = await tx.query(
        `SELECT count(*) FILTER (WHERE status = 'draft' AND approval_status <> 'pending')::int AS drafts,
                count(*) FILTER (WHERE status = 'draft' AND approval_status = 'pending')::int AS "awaitingApproval",
                count(*) FILTER (WHERE status = 'sent' AND NOT ${EXPIRED('q')})::int AS open,
                coalesce(sum(total) FILTER (WHERE status = 'sent' AND NOT ${EXPIRED('q')}), 0)::float AS "openValue",
                count(*) FILTER (WHERE status = 'sent' AND first_viewed_at IS NULL)::int AS unopened,
                count(*) FILTER (WHERE ${EXPIRED('q')})::int AS expired,
                count(*) FILTER (WHERE status = 'accepted' AND coalesce(signed_at, updated_at) >= now() - interval '90 days')::int AS "won90",
                coalesce(sum(total) FILTER (WHERE status = 'accepted' AND coalesce(signed_at, updated_at) >= now() - interval '90 days'), 0)::float AS "wonValue90",
                count(*) FILTER (WHERE status = 'rejected' AND updated_at >= now() - interval '90 days')::int AS "lost90",
                round(coalesce(avg(discount_total * 100 / nullif(subtotal + discount_total, 0)) FILTER (WHERE status IN ('sent','accepted')), 0), 1)::float AS "avgDiscountPct",
                round((avg(extract(epoch FROM signed_at - sent_at) / 86400) FILTER (WHERE signed_at IS NOT NULL AND sent_at IS NOT NULL))::numeric, 1)::float AS "daysToSign"
           FROM crm_quotes q WHERE workspace_id = $1 AND deleted_at IS NULL`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        stats,
        canApprove: this.access.can(scope, DD_SLUGS.approvals, AccessLevel.UPDATE),
        canCreate: this.access.can(scope, DD_SLUGS.quotes, AccessLevel.WRITE),
        ...paged(items, count?.total ?? 0, page),
      };
    });
  }

  async quote(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => this.load(tx, await this.scope(tx, actor, workspaceId), id));
  }

  private async load(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown> & { submittedBy: string | null; status: string; approvalStatus: string; publicToken: string | null }>(
      `SELECT q.id, q.number, q.version, q.name, q.status, q.approval_status AS "approvalStatus", ${EXPIRED('q')} AS expired,
              q.approval_reasons AS "approvalReasons", q.approval_note AS "approvalNote",
              q.submitted_by AS "submittedBy", ${USER_NAME('su')} AS "submittedByName", q.submitted_at AS "submittedAt",
              ${USER_NAME('du')} AS "decidedByName", q.decided_at AS "decidedAt",
              q.deal_id AS "dealId", d.name AS "dealName", d.status AS "dealStatus",
              q.company_id AS "companyId", c.name AS "companyName", q.contact_id AS "contactId", ${USER_NAME('ct')} AS "contactName",
              ct.email AS "contactEmail", q.owner_user_id AS "ownerUserId", ${USER_NAME('u')} AS "ownerName",
              q.currency, q.subtotal::float AS subtotal, q.discount_total::float AS "discountTotal", q.tax_rate::float AS "taxRate",
              q.tax_total::float AS "taxTotal", q.total::float AS total, to_char(q.valid_until, 'YYYY-MM-DD') AS "validUntil",
              q.terms, q.notes, q.public_token AS "publicToken", q.sent_at AS "sentAt", q.first_viewed_at AS "firstViewedAt",
              q.last_viewed_at AS "lastViewedAt", q.view_count AS "viewCount", q.signer_name AS "signerName", q.signer_email AS "signerEmail",
              q.signer_title AS "signerTitle", q.signature, q.signed_at AS "signedAt", q.decline_reason AS "declineReason",
              q.revision_of AS "revisionOf",
              (SELECT r.id FROM crm_quotes r WHERE r.revision_of = q.id AND r.deleted_at IS NULL ORDER BY r.version DESC LIMIT 1) AS "revisedBy",
              (SELECT json_build_object('id', o.id, 'number', o.number, 'status', o.status) FROM sls_orders o
                WHERE o.quote_id = q.id AND o.status <> 'cancelled' ORDER BY o.created_at DESC LIMIT 1) AS "salesOrder",
              (SELECT json_build_object('id', s.id, 'number', s.number, 'status', s.status) FROM sls_subscriptions s
                WHERE s.quote_id = q.id ORDER BY s.created_at DESC LIMIT 1) AS subscription,
              q.created_at AS "createdAt", q.updated_at AS "updatedAt"
         FROM crm_quotes q
         LEFT JOIN crm_companies c ON c.id = q.company_id
         LEFT JOIN crm_deals d ON d.id = q.deal_id
         LEFT JOIN crm_contacts ct ON ct.id = q.contact_id
         LEFT JOIN core_users u ON u.id = q.owner_user_id
         LEFT JOIN core_users su ON su.id = q.submitted_by
         LEFT JOIN core_users du ON du.id = q.decided_by
        WHERE q.id = $1 AND q.workspace_id = $2 AND q.deleted_at IS NULL`,
      [id, scope.workspaceId],
    );
    const quote = rows[0];
    if (!quote) throw new NotFoundError('Quote', id);
    const lines = await this.lines(tx, id);
    const events = await tx.query(
      `SELECT e.id, e.kind, e.note, e.data, e.created_at AS "createdAt", coalesce(${USER_NAME('u')}, e.actor_label) AS actor
         FROM crm_quote_events e LEFT JOIN core_users u ON u.id = e.actor_user_id
        WHERE e.quote_id = $1 ORDER BY e.created_at DESC, e.id LIMIT 200`,
      [id],
    );
    const settings = await this.loadSettings(tx, scope.workspaceId);
    const canApprove = this.access.can(scope, DD_SLUGS.approvals, AccessLevel.UPDATE);
    const { publicToken, ...rest } = quote;
    return {
      ...rest,
      publicPath: publicToken && quote.status !== 'superseded' ? `/quote/${publicToken}` : null,
      lines,
      events,
      policy: { ...settings, reasons: await this.reasons(tx, id, settings) },
      canEdit: quote.status === 'draft' && quote.approvalStatus !== 'pending' && this.access.can(scope, DD_SLUGS.quotes, AccessLevel.WRITE),
      canApprove: canApprove && quote.approvalStatus === 'pending' && (scope.privileged || quote.submittedBy !== scope.actor.userId),
    };
  }

  private lines(tx: SqlExecutor, quoteId: string) {
    return tx.query<{ id: string; optional: boolean; selected: boolean; discountPct: number; net: number }>(
      `SELECT l.id, l.product_id AS "productId", p.name AS "productName", p.sku, l.description, l.quantity::float AS quantity,
              l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", l.optional, l.selected,
              round(l.quantity * l.unit_price, 2)::float AS gross,
              round(l.quantity * l.unit_price * (1 - l.discount_pct / 100), 2)::float AS net
         FROM crm_quote_lines l LEFT JOIN crm_products p ON p.id = l.product_id
        WHERE l.quote_id = $1 ORDER BY l.sort_order, l.created_at`,
      [quoteId],
    );
  }

  /** Why this quote needs sign-off under the workspace policy; empty when a rep can send it straight away. */
  private async reasons(tx: SqlExecutor, quoteId: string, settings: Settings): Promise<string[]> {
    const [row] = await tx.query<{ maxDiscount: number; fullTotal: number; currency: string }>(
      `SELECT coalesce(max(l.discount_pct), 0)::float AS "maxDiscount",
              (coalesce(sum(round(l.quantity * l.unit_price * (1 - l.discount_pct / 100), 2)), 0) * (1 + q.tax_rate / 100))::float AS "fullTotal",
              q.currency
         FROM crm_quotes q LEFT JOIN crm_quote_lines l ON l.quote_id = q.id WHERE q.id = $1 GROUP BY q.id`,
      [quoteId],
    );
    if (!row) return [];
    const reasons: string[] = [];
    if (row.maxDiscount > settings.approvalDiscountPct) {
      reasons.push(`A line is discounted ${row.maxDiscount}%, above the ${settings.approvalDiscountPct}% a rep can give`);
    }
    if (settings.approvalTotal !== null && money(row.fullTotal) > settings.approvalTotal) {
      reasons.push(`The quote is worth ${money(row.fullTotal)} ${row.currency}, above the ${settings.approvalTotal} ${row.currency} auto-approval limit`);
    }
    return reasons;
  }

  // ---- writes

  async create(actor: Actor, workspaceId: string, body: QuoteInput) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.WRITE, 'You cannot create quotes');
      const settings = await this.loadSettings(tx, workspaceId);
      const parties = await this.parties(tx, workspaceId, body);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'crm_quote', { ...PREFIXES, ...scope.settings.prefixes });
      await tx.query(
        `INSERT INTO crm_quotes (id, workspace_id, number, deal_id, contact_id, company_id, name, status, currency, valid_until,
                                 tax_rate, terms, notes, owner_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11,$12,$13)`,
        [
          id, workspaceId, number, parties.dealId, parties.contactId, parties.companyId, body.name, scope.settings.baseCurrency.toUpperCase(),
          body.validUntil ?? addDaysIso(todayIso(), settings.defaultValidDays), body.taxRate ?? settings.defaultTaxRate,
          body.terms === undefined ? settings.defaultTerms : body.terms, body.notes ?? null, actor.userId,
        ],
      );
      await this.writeLines(tx, workspaceId, id, body.lines);
      await this.syncDeal(tx, id);
      await this.event(tx, workspaceId, id, 'created', { actorUserId: actor.userId });
      await auditOf(tx, scope, 'crm_quote', id, 'created', {}, number);
      return this.load(tx, scope, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof quotePatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.WRITE, 'You cannot edit quotes');
      const quote = await this.lock(tx, workspaceId, id);
      if (quote.status !== 'draft') throw new ConflictError('DD_QUOTE_LOCKED', 'Only draft quotes can be edited; withdraw or revise it first');
      if (quote.approvalStatus === 'pending') throw new ConflictError('DD_APPROVAL_PENDING', 'This quote is waiting for approval');
      const p = new Params([id]);
      const sets: string[] = [];
      const set = (column: string, value: unknown) => sets.push(`${column} = ${p.add(value)}`);
      if (body.dealId !== undefined || body.companyId !== undefined || body.contactId !== undefined) {
        const parties = await this.parties(tx, workspaceId, {
          dealId: body.dealId === undefined ? quote.dealId : body.dealId,
          companyId: body.companyId === undefined ? quote.companyId : body.companyId,
          contactId: body.contactId === undefined ? quote.contactId : body.contactId,
        });
        set('deal_id', parties.dealId);
        set('company_id', parties.companyId);
        set('contact_id', parties.contactId);
      }
      if (body.name !== undefined) set('name', body.name);
      if (body.validUntil !== undefined) set('valid_until', body.validUntil);
      if (body.taxRate !== undefined) set('tax_rate', body.taxRate);
      if (body.terms !== undefined) set('terms', body.terms);
      if (body.notes !== undefined) set('notes', body.notes);
      const priced = body.lines !== undefined || body.taxRate !== undefined;
      if (priced && quote.approvalStatus !== 'not_required') {
        sets.push(`approval_status = 'not_required'`, `approval_reasons = '[]'::jsonb`, `approval_note = NULL`, `decided_by = NULL`, `decided_at = NULL`);
      }
      if (sets.length) await tx.query(`UPDATE crm_quotes SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      if (body.lines) {
        await tx.query(`DELETE FROM crm_quote_lines WHERE quote_id = $1`, [id]);
        await this.writeLines(tx, workspaceId, id, body.lines);
      } else if (body.taxRate !== undefined) {
        await refreshQuoteTotals(tx, id);
      }
      if (priced) await this.syncDeal(tx, id);
      if (priced && quote.approvalStatus === 'approved') await this.event(tx, workspaceId, id, 'approval_reset', { actorUserId: actor.userId, note: 'Pricing changed after approval' });
      return this.load(tx, scope, id);
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.UPDATE, 'You cannot delete quotes');
      const quote = await this.lock(tx, workspaceId, id);
      if (quote.status !== 'draft') throw new ConflictError('DD_QUOTE_LOCKED', 'Only draft quotes can be deleted');
      await tx.query(`UPDATE crm_quotes SET deleted_at = now(), public_token = NULL WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'crm_quote', id, 'deleted', {}, quote.number);
      return { id, deleted: true };
    });
  }

  /**
   * Sends a draft to the customer, or routes it for approval first when it breaks the discount/total policy.
   * An approved quote goes straight out; editing prices afterwards needs a fresh approval.
   */
  async send(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof decisionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.WRITE, 'You cannot send quotes');
      const quote = await this.lock(tx, workspaceId, id);
      if (quote.status !== 'draft') throw new ConflictError('DD_QUOTE_STATE', `A ${quote.status} quote cannot be sent`);
      if (quote.approvalStatus === 'pending') throw new ConflictError('DD_APPROVAL_PENDING', 'This quote is waiting for approval');
      if (!quote.companyId && !quote.contactId) throw new ValidationError({ companyId: 'Add the customer before sending the quote' });
      if (quote.validUntil && quote.validUntil < todayIso()) throw new ValidationError({ validUntil: 'The expiry date is in the past' });
      const reasons = await this.reasons(tx, id, await this.loadSettings(tx, workspaceId));
      if (reasons.length && quote.approvalStatus !== 'approved') {
        await tx.query(
          `UPDATE crm_quotes SET approval_status = 'pending', approval_reasons = $2::jsonb, approval_note = NULL, submitted_by = $3,
                  submitted_at = now(), decided_by = NULL, decided_at = NULL, updated_at = now() WHERE id = $1`,
          [id, JSON.stringify(reasons), actor.userId],
        );
        await this.event(tx, workspaceId, id, 'submitted', { actorUserId: actor.userId, note: body.note ?? null, data: { reasons } });
        await auditOf(tx, scope, 'crm_quote', id, 'submitted', { reasons }, quote.number);
        return { outcome: 'approval_requested' as const, quote: await this.load(tx, scope, id) };
      }
      const number = quote.number ?? (await nextNumber(tx, scope.organizationId, 'crm_quote', { ...PREFIXES, ...scope.settings.prefixes }));
      await tx.query(
        `UPDATE crm_quotes SET status = 'sent', number = $2, public_token = coalesce(public_token, gen_random_uuid()), sent_at = now(),
                first_viewed_at = NULL, last_viewed_at = NULL, view_count = 0, updated_at = now() WHERE id = $1`,
        [id, number],
      );
      await this.event(tx, workspaceId, id, 'sent', { actorUserId: actor.userId, note: body.note ?? null });
      await auditOf(tx, scope, 'crm_quote', id, 'sent', {}, number);
      return { outcome: 'sent' as const, quote: await this.load(tx, scope, id) };
    });
  }

  async decide(actor: Actor, workspaceId: string, id: string, decision: 'approve' | 'reject', body: z.infer<typeof decisionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.approvals, AccessLevel.UPDATE, 'Only quote approvers can decide on discounts');
      const quote = await this.lock(tx, workspaceId, id);
      if (quote.approvalStatus !== 'pending') throw new ConflictError('DD_NOT_PENDING', 'This quote is not waiting for approval');
      if (quote.submittedBy === actor.userId && !scope.privileged) {
        throw new AuthorizationError('DD_SELF_APPROVAL', 'Someone else has to approve a quote you submitted');
      }
      if (decision === 'reject' && !body.note) throw new ValidationError({ note: 'Say why so the rep can rework the quote' });
      await tx.query(
        `UPDATE crm_quotes SET approval_status = $2, approval_note = $3, decided_by = $4, decided_at = now(), updated_at = now() WHERE id = $1`,
        [id, decision === 'approve' ? 'approved' : 'rejected', body.note ?? null, actor.userId],
      );
      await this.event(tx, workspaceId, id, decision === 'approve' ? 'approved' : 'approval_rejected', { actorUserId: actor.userId, note: body.note ?? null });
      await auditOf(tx, scope, 'crm_quote', id, decision === 'approve' ? 'approved' : 'approval_rejected', { note: body.note ?? null }, quote.number);
      return this.load(tx, scope, id);
    });
  }

  /** Pulls a sent quote back to draft; the old link stops working. */
  async withdraw(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.WRITE, 'You cannot withdraw quotes');
      const quote = await this.lock(tx, workspaceId, id);
      if (quote.status !== 'sent') throw new ConflictError('DD_QUOTE_STATE', 'Only a sent quote can be withdrawn');
      await tx.query(`UPDATE crm_quotes SET status = 'draft', public_token = NULL, updated_at = now() WHERE id = $1`, [id]);
      await this.event(tx, workspaceId, id, 'withdrawn', { actorUserId: actor.userId });
      return this.load(tx, scope, id);
    });
  }

  /** Copies a sent or declined quote into a new draft version; the old one is superseded and its link closed. */
  async revise(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.WRITE, 'You cannot revise quotes');
      const quote = await this.lock(tx, workspaceId, id);
      if (!['sent', 'rejected'].includes(quote.status)) throw new ConflictError('DD_QUOTE_STATE', 'Only a sent or declined quote can be revised');
      const next = randomUUID();
      await tx.query(
        `INSERT INTO crm_quotes (id, workspace_id, number, deal_id, contact_id, company_id, name, status, currency, valid_until,
                                 tax_rate, terms, notes, owner_user_id, version, revision_of)
         SELECT $2, workspace_id, number, deal_id, contact_id, company_id, name, 'draft', currency,
                greatest(valid_until, current_date + 1), tax_rate, terms, notes, $3, version + 1, id
           FROM crm_quotes WHERE id = $1`,
        [id, next, actor.userId],
      );
      await tx.query(
        `INSERT INTO crm_quote_lines (id, quote_id, product_id, description, quantity, unit_price, discount_pct, optional, selected, sort_order)
         SELECT gen_random_uuid(), $2, product_id, description, quantity, unit_price, discount_pct, optional, NOT optional, sort_order
           FROM crm_quote_lines WHERE quote_id = $1`,
        [id, next],
      );
      await refreshQuoteTotals(tx, next);
      await tx.query(`UPDATE crm_quotes SET status = 'superseded', public_token = NULL, updated_at = now() WHERE id = $1`, [id]);
      await this.event(tx, workspaceId, id, 'superseded', { actorUserId: actor.userId, data: { revisionId: next, version: quote.version + 1 } });
      await this.event(tx, workspaceId, next, 'revised', { actorUserId: actor.userId, data: { fromId: id, version: quote.version + 1 } });
      await auditOf(tx, scope, 'crm_quote', next, 'revised', { from: id }, quote.number);
      return this.load(tx, scope, next);
    });
  }

  /** Records an acceptance that arrived outside the link (signed PDF, purchase order by email). */
  async markAccepted(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof manualAcceptBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.access.require(scope, DD_SLUGS.quotes, AccessLevel.UPDATE, 'You cannot record acceptances');
      const quote = await this.lock(tx, workspaceId, id);
      if (quote.status !== 'sent') throw new ConflictError('DD_QUOTE_STATE', 'Send the quote before recording its acceptance');
      await this.acceptIn(tx, quote, { name: body.signerName, email: null, title: null, signature: null, ip: null }, null, {
        actorUserId: actor.userId,
        note: body.note ?? null,
      });
      await auditOf(tx, scope, 'crm_quote', id, 'accepted', { manual: true }, quote.number);
      return this.load(tx, scope, id);
    });
  }

  // ---- customer link

  async publicView(token: string, meta: ClientMeta) {
    return this.sql.run(async (tx) => {
      const quote = await this.byToken(tx, token, false);
      if (quote.status === 'sent') {
        const [seen] = await tx.query<{ first: boolean }>(
          `UPDATE crm_quotes SET view_count = view_count + 1, last_viewed_at = now(), first_viewed_at = coalesce(first_viewed_at, now())
            WHERE id = $1 RETURNING (view_count = 1) AS first`,
          [quote.id],
        );
        if (seen?.first) await this.event(tx, quote.workspaceId, quote.id, 'viewed', { actorLabel: 'Customer', data: { ip: meta.ip } });
      }
      return this.publicShape(tx, quote.id);
    });
  }

  async publicAccept(token: string, body: z.infer<typeof acceptBody>, meta: ClientMeta) {
    return this.sql.run(async (tx) => {
      const quote = await this.byToken(tx, token, true);
      this.assertOpen(quote);
      await this.acceptIn(tx, quote, { name: body.name, email: body.email, title: body.title ?? null, signature: body.signature, ip: meta.ip }, body.optionalLineIds, {
        actorLabel: body.name,
        data: { email: body.email, ip: meta.ip, userAgent: meta.userAgent },
      });
      return this.publicShape(tx, quote.id);
    });
  }

  async publicDecline(token: string, body: z.infer<typeof declineBody>, meta: ClientMeta) {
    return this.sql.run(async (tx) => {
      const quote = await this.byToken(tx, token, true);
      this.assertOpen(quote);
      await tx.query(
        `UPDATE crm_quotes SET status = 'rejected', decline_reason = $2, signer_name = $3, updated_at = now() WHERE id = $1`,
        [quote.id, body.reason ?? null, body.name ?? null],
      );
      await this.event(tx, quote.workspaceId, quote.id, 'declined', { actorLabel: body.name ?? 'Customer', note: body.reason ?? null, data: { ip: meta.ip } });
      return this.publicShape(tx, quote.id);
    });
  }

  private assertOpen(quote: QuoteRow) {
    if (quote.status !== 'sent') throw new ConflictError('DD_QUOTE_CLOSED', `This quote was already ${quote.status === 'rejected' ? 'declined' : quote.status}`);
    if (quote.validUntil && quote.validUntil < todayIso()) {
      throw new ConflictError('DD_QUOTE_EXPIRED', `This quote expired on ${quote.validUntil}; ask your contact for a new one`);
    }
  }

  private async byToken(tx: SqlExecutor, token: string, lock: boolean): Promise<QuoteRow> {
    const rows = await tx.query<QuoteRow>(
      `${QUOTE_ROW} WHERE public_token = $1 AND deleted_at IS NULL AND status IN ('sent','accepted','rejected') ${lock ? 'FOR UPDATE' : ''}`,
      [token],
    );
    if (!rows[0]) throw new NotFoundError('Quote');
    return rows[0];
  }

  private async publicShape(tx: SqlExecutor, id: string) {
    const [q] = await tx.query<Record<string, unknown>>(
      `SELECT q.number, q.version, q.name, q.status, ${EXPIRED('q')} AS expired, q.currency,
              q.subtotal::float AS subtotal, q.discount_total::float AS "discountTotal", q.tax_rate::float AS "taxRate",
              q.tax_total::float AS "taxTotal", q.total::float AS total, to_char(q.valid_until, 'YYYY-MM-DD') AS "validUntil",
              q.terms, q.notes, q.sent_at AS "sentAt", q.signer_name AS "signerName", q.signer_title AS "signerTitle",
              q.signature, q.signed_at AS "signedAt", q.decline_reason AS "declineReason",
              c.name AS "customerName", ${USER_NAME('ct')} AS "contactName",
              ${USER_NAME('u')} AS "preparedBy", u.email AS "preparedByEmail", w.name AS "sellerName", o.name AS "organizationName"
         FROM crm_quotes q
         JOIN core_workspaces w ON w.id = q.workspace_id
         JOIN core_organizations o ON o.id = w.organization_id
         LEFT JOIN crm_companies c ON c.id = q.company_id
         LEFT JOIN crm_contacts ct ON ct.id = q.contact_id
         LEFT JOIN core_users u ON u.id = q.owner_user_id
        WHERE q.id = $1`,
      [id],
    );
    const lines = (await this.lines(tx, id)).map((l) => ({ ...l, productId: undefined }));
    return { ...q, lines };
  }

  private async acceptIn(
    tx: SqlExecutor,
    quote: QuoteRow,
    signer: { name: string; email: string | null; title: string | null; signature: string | null; ip: string | null },
    optionalLineIds: readonly string[] | null,
    event: { actorUserId?: string; actorLabel?: string; note?: string | null; data?: Record<string, unknown> },
  ) {
    if (optionalLineIds !== null) {
      await tx.query(
        `UPDATE crm_quote_lines SET selected = (NOT optional OR id = ANY($2::uuid[])) WHERE quote_id = $1`,
        [quote.id, optionalLineIds],
      );
      await refreshQuoteTotals(tx, quote.id);
    }
    await tx.query(
      `UPDATE crm_quotes SET status = 'accepted', signer_name = $2, signer_email = $3, signer_title = $4, signature = $5,
              signed_at = now(), signed_ip = $6, updated_at = now() WHERE id = $1`,
      [quote.id, signer.name, signer.email, signer.title, signer.signature, signer.ip],
    );
    const [after] = await tx.query<{ total: number; subtotal: number }>(`SELECT total::float AS total, subtotal::float AS subtotal FROM crm_quotes WHERE id = $1`, [quote.id]);
    await this.event(tx, quote.workspaceId, quote.id, 'accepted', { ...event, data: { ...(event.data ?? {}), total: after?.total ?? quote.total } });
    await tx.query(
      `UPDATE crm_quotes SET status = 'superseded', public_token = NULL, updated_at = now()
        WHERE deal_id = $1 AND id <> $2 AND status IN ('draft','sent') AND deleted_at IS NULL`,
      [quote.dealId, quote.id],
    );
    if (quote.dealId) await this.winDeal(tx, quote.workspaceId, quote.dealId, after?.subtotal ?? 0);
    if (quote.companyId) {
      await tx.query(`UPDATE crm_companies SET lifecycle_status = 'customer', updated_at = now() WHERE id = $1 AND lifecycle_status <> 'customer'`, [quote.companyId]);
    }
    if (quote.contactId) {
      await tx.query(`UPDATE crm_contacts SET lifecycle_status = 'customer', updated_at = now() WHERE id = $1 AND lifecycle_status <> 'customer'`, [quote.contactId]);
    }
  }

  /** Moves an open deal to its pipeline's won stage at the signed value. */
  private async winDeal(tx: SqlExecutor, workspaceId: string, dealId: string, amount: number) {
    await tx.query(
      `UPDATE crm_deals d
          SET stage_id = s.id, probability = s.probability, status = 'won', closed_at = now(), loss_reason = NULL, amount = $3, updated_at = now()
         FROM (SELECT DISTINCT ON (ps.pipeline_id) ps.id, ps.pipeline_id, ps.probability FROM crm_pipeline_stages ps
                WHERE ps.is_won ORDER BY ps.pipeline_id, ps.sort_order) s
        WHERE d.id = $1 AND d.workspace_id = $2 AND d.status = 'open' AND s.pipeline_id = d.pipeline_id`,
      [dealId, workspaceId, amount],
    );
  }

  // ---- helpers

  private async parties(tx: SqlExecutor, workspaceId: string, body: { dealId?: string | null; companyId?: string | null; contactId?: string | null }) {
    let companyId = body.companyId ?? null;
    let contactId = body.contactId ?? null;
    const dealId = body.dealId ?? null;
    if (dealId) {
      const [deal] = await tx.query<{ companyId: string | null; contactId: string | null }>(
        `SELECT company_id AS "companyId", contact_id AS "contactId" FROM crm_deals WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [dealId, workspaceId],
      );
      if (!deal) throw new ValidationError({ dealId: 'Unknown deal' });
      companyId ??= deal.companyId;
      contactId ??= deal.contactId;
    }
    if (companyId) {
      const rows = await tx.query(`SELECT 1 FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [companyId, workspaceId]);
      if (!rows[0]) throw new ValidationError({ companyId: 'Unknown company' });
    }
    if (contactId) {
      const [contact] = await tx.query<{ companyId: string | null }>(
        `SELECT company_id AS "companyId" FROM crm_contacts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [contactId, workspaceId],
      );
      if (!contact) throw new ValidationError({ contactId: 'Unknown contact' });
      if (companyId && contact.companyId && contact.companyId !== companyId) throw new ValidationError({ contactId: 'That contact works for a different company' });
      companyId ??= contact.companyId;
    }
    return { dealId, companyId, contactId };
  }

  private async writeLines(tx: SqlExecutor, workspaceId: string, quoteId: string, lines: QuoteInput['lines']) {
    const ids = [...new Set(lines.map((l) => l.productId).filter((x): x is string => !!x))];
    if (ids.length) {
      const found = await tx.query<{ id: string }>(
        `SELECT id FROM crm_products WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [workspaceId, ids],
      );
      const known = new Set(found.map((f) => f.id));
      const bad = lines.findIndex((l) => l.productId && !known.has(l.productId));
      if (bad >= 0) throw new ValidationError({ [`lines.${bad}.productId`]: 'Unknown product' });
    }
    if (lines.every((l) => l.optional)) throw new ValidationError({ lines: 'At least one line must be required, not optional' });
    for (const [i, l] of lines.entries()) {
      await tx.query(
        `INSERT INTO crm_quote_lines (id, quote_id, product_id, description, quantity, unit_price, discount_pct, optional, selected, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [randomUUID(), quoteId, l.productId ?? null, l.description, l.quantity, l.unitPrice, l.discountPct, l.optional, !l.optional, i],
      );
    }
    await refreshQuoteTotals(tx, quoteId);
  }

  /** Keeps an open deal's value in line with its newest live quote. */
  private async syncDeal(tx: SqlExecutor, quoteId: string) {
    await tx.query(
      `UPDATE crm_deals d SET amount = q.subtotal, updated_at = now()
         FROM crm_quotes q WHERE q.id = $1 AND d.id = q.deal_id AND d.status = 'open'`,
      [quoteId],
    );
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string): Promise<QuoteRow> {
    const rows = await tx.query<QuoteRow>(`${QUOTE_ROW} WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Quote', id);
    return rows[0];
  }

  private async event(
    tx: SqlExecutor,
    workspaceId: string,
    quoteId: string,
    kind: string,
    e: { actorUserId?: string; actorLabel?: string; note?: string | null; data?: Record<string, unknown> },
  ) {
    await tx.query(
      `INSERT INTO crm_quote_events (id, workspace_id, quote_id, kind, actor_user_id, actor_label, note, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), workspaceId, quoteId, kind, e.actorUserId ?? null, e.actorLabel ?? null, e.note ?? null, JSON.stringify(e.data ?? {})],
    );
  }
}

const QUOTE_ROW = `SELECT id, number, name, status, approval_status AS "approvalStatus", deal_id AS "dealId", company_id AS "companyId",
  contact_id AS "contactId", to_char(valid_until, 'YYYY-MM-DD') AS "validUntil", submitted_by AS "submittedBy",
  public_token AS "publicToken", version, total::float AS total, workspace_id AS "workspaceId" FROM crm_quotes`;
