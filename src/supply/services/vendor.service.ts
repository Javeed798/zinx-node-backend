import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { ApprovalOutcome, ApprovalRequestRow } from '../../approvals/engine.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { bulkInsert } from '../../platform/sql/bulk.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import type { SupplyScope } from '../access.js';
import { APPROVAL_TYPES, audit, contains, hashToken, json, nextNumber, paged, pageFrom, Params, randomToken, SUPPLY_SLUGS } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export const vendorBody = z.object({
  code: z.string().trim().max(30).nullable().optional(),
  name: z.string().trim().min(1).max(200),
  legalName: optText(200),
  registrationNo: optText(80),
  taxId: optText(80),
  website: optText(300),
  industry: optText(120),
  categoryIds: z.array(z.string().uuid()).max(50).default([]),
  email: z.string().trim().email().max(200).nullable().optional(),
  phone: optText(40),
  addressLine1: optText(300),
  addressLine2: optText(300),
  city: optText(120),
  state: optText(120),
  postalCode: optText(30),
  country: optText(120),
  currency: z.string().trim().length(3).toUpperCase().nullable().optional(),
  paymentTerms: optText(120),
  paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
  creditLimit: z.coerce.number().min(0).nullable().optional(),
  bankDetails: z
    .object({
      accountName: optText(200),
      accountNumber: optText(64),
      bankName: optText(200),
      branch: optText(200),
      ifsc: optText(30),
      swift: optText(30),
      iban: optText(64),
    })
    .partial()
    .default({}),
  taxDetails: z.record(z.string(), z.string().max(200)).default({}),
  renewalDueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: optText(5000),
  contacts: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        title: optText(120),
        email: z.string().trim().email().max(200).nullable().optional(),
        phone: optText(40),
        isPrimary: z.boolean().default(false),
      }),
    )
    .max(20)
    .optional(),
});
export const vendorPatch = vendorBody.partial();

export const vendorStatusBody = z.object({
  status: z.enum(['active', 'suspended', 'blacklisted', 'inactive', 'offboarded']),
  reason: z.string().trim().min(3).max(1000),
});

export const vendorDocumentBody = z.object({
  docType: z.enum(['registration', 'tax', 'insurance', 'certification', 'bank', 'compliance', 'contract', 'other']),
  title: z.string().trim().min(1).max(200),
  number: optText(120),
  issuedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  attachmentId: z.string().uuid().nullable().optional(),
  note: optText(1000),
});

export const vendorUserBody = z.object({
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(1).max(200),
  role: z.enum(['admin', 'sales', 'finance', 'logistics']).default('admin'),
});

type ContactInput = { name: string; title?: string | null; email?: string | null; phone?: string | null; isPrimary?: boolean | null };

/** Replaces a vendor's contacts; exactly one is primary (the flagged one, else the first). */
export async function replaceVendorContacts(tx: SqlExecutor, workspaceId: string, vendorId: string, contacts: readonly ContactInput[]): Promise<void> {
  await tx.query(`DELETE FROM scm_vendor_contacts WHERE vendor_id = $1`, [vendorId]);
  const primary = Math.max(0, contacts.findIndex((c) => c.isPrimary));
  await bulkInsert(
    tx,
    'scm_vendor_contacts',
    ['id', 'workspace_id', 'vendor_id', 'name', 'title', 'email', 'phone', 'is_primary'],
    contacts.map((c, i) => [randomUUID(), workspaceId, vendorId, c.name, c.title ?? null, c.email ?? null, c.phone ?? null, i === primary]),
  );
}

export type VendorMetrics = {
  orders: number;
  onTime: number | null;
  fulfillment: number | null;
  quality: number | null;
  returns: number | null;
  response: number | null;
  compliance: number | null;
  priceIndex: number | null;
};

/**
 * Weighted 0–100 vendor score. Missing metrics drop out and the remaining weights are
 * renormalised, so a vendor is never penalised for data that doesn't exist yet.
 */
export function vendorScorecard(m: VendorMetrics): number | null {
  const parts: [number | null, number][] = [
    [m.onTime, 0.3],
    [m.fulfillment, 0.2],
    [m.quality, 0.25],
    [m.returns === null ? null : 100 - Math.min(m.returns * 5, 100), 0.1],
    [m.compliance, 0.1],
    [m.response === null ? null : Math.max(0, 100 - m.response * 2), 0.05],
  ];
  const weight = parts.reduce((s, [v, w]) => (v === null ? s : s + w), 0);
  return weight > 0 ? parts.reduce((s, [v, w]) => s + (v ?? 0) * w, 0) / weight : null;
}

export const vendorListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.string().max(40).optional(),
  categoryId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});

const COLUMNS: Record<string, string> = {
  name: 'name', legalName: 'legal_name', registrationNo: 'registration_no', taxId: 'tax_id', website: 'website', industry: 'industry',
  categoryIds: 'category_ids', email: 'email', phone: 'phone', addressLine1: 'address_line1', addressLine2: 'address_line2', city: 'city',
  state: 'state', postalCode: 'postal_code', country: 'country', currency: 'currency', paymentTerms: 'payment_terms',
  paymentTermsDays: 'payment_terms_days', creditLimit: 'credit_limit', bankDetails: 'bank_details', taxDetails: 'tax_details',
  renewalDueOn: 'renewal_due_on', notes: 'notes',
};
const JSON_COLS = new Set(['bank_details', 'tax_details']);

export const VENDOR_SELECT = `
  v.id, v.code, v.name, v.legal_name AS "legalName", v.registration_no AS "registrationNo", v.tax_id AS "taxId", v.website, v.industry,
  v.category_ids AS "categoryIds", v.email, v.phone, v.address_line1 AS "addressLine1", v.address_line2 AS "addressLine2", v.city, v.state,
  v.postal_code AS "postalCode", v.country, v.currency, v.payment_terms AS "paymentTerms", v.payment_terms_days AS "paymentTermsDays",
  v.credit_limit::float AS "creditLimit", v.status, v.status_reason AS "statusReason", v.rating::float AS rating, v.score::float AS score,
  v.approval_request_id AS "approvalRequestId", v.approved_at AS "approvedAt", v.renewal_due_on::text AS "renewalDueOn", v.source,
  v.notes, v.created_at AS "createdAt", v.updated_at AS "updatedAt"`;

function maskBank(bank: Record<string, unknown> | null): Record<string, unknown> {
  if (!bank) return {};
  const out: Record<string, unknown> = { ...bank };
  for (const key of ['accountNumber', 'iban']) {
    const v = out[key];
    if (typeof v === 'string' && v.length > 4) out[key] = `•••• ${v.slice(-4)}`;
  }
  return out;
}

export class VendorService {
  constructor(private readonly ctx: SupplyContext) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, S.vendors);
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof vendorListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.READ, 'You cannot view vendors');
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['v.workspace_id = $1', 'v.deleted_at IS NULL'];
      if (query.status) where.push(`v.status = ${p.add(query.status)}`);
      if (query.categoryId) where.push(`${p.add(query.categoryId)}::uuid = ANY(v.category_ids)`);
      if (query.q) {
        const like = p.add(contains(query.q));
        where.push(`(v.name ILIKE ${like} OR v.code ILIKE ${like} OR v.email ILIKE ${like} OR v.tax_id ILIKE ${like} OR v.city ILIKE ${like})`);
      }
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT ${VENDOR_SELECT},
                (SELECT count(*)::int FROM scm_purchase_orders po WHERE po.vendor_id = v.id AND po.status NOT IN ('draft','cancelled','rejected')) AS "poCount",
                (SELECT coalesce(sum(po.total), 0)::float FROM scm_purchase_orders po WHERE po.vendor_id = v.id AND po.status NOT IN ('draft','cancelled','rejected')) AS "spend",
                (SELECT count(*)::int FROM scm_vendor_documents d WHERE d.vendor_id = v.id AND d.status = 'expired') AS "expiredDocuments",
                count(*) OVER()::int AS "totalCount"
           FROM scm_vendors v WHERE ${where.join(' AND ')} ORDER BY v.name LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.READ, 'You cannot view vendors');
      return this.detail(tx, scope, id);
    });
  }

  async detail(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<Record<string, unknown> & { bankDetails?: Record<string, unknown> }>(
      `SELECT ${VENDOR_SELECT}, v.bank_details AS "bankDetails", v.tax_details AS "taxDetails"
         FROM scm_vendors v WHERE v.id = $1 AND v.workspace_id = $2 AND v.deleted_at IS NULL`,
      [id, scope.workspaceId],
    );
    const vendor = rows[0];
    if (!vendor) throw new NotFoundError('Vendor', id);
    const canSeeBank = this.ctx.access.can(scope, S.invoices, AccessLevel.UPDATE) || this.ctx.access.can(scope, S.capVendorApprove, AccessLevel.READ);
    const [contacts, documents, users, scores, stats] = await Promise.all([
      tx.query(`SELECT id, name, title, email, phone, is_primary AS "isPrimary" FROM scm_vendor_contacts WHERE vendor_id = $1 ORDER BY is_primary DESC, name`, [id]),
      tx.query(
        `SELECT d.id, d.doc_type AS "docType", d.title, d.number, d.issued_on::text AS "issuedOn", d.expires_on::text AS "expiresOn",
                d.attachment_id AS "attachmentId", a.file_name AS "fileName", d.status, d.verified_at AS "verifiedAt", d.note, d.created_at AS "createdAt"
           FROM scm_vendor_documents d LEFT JOIN scm_attachments a ON a.id = d.attachment_id WHERE d.vendor_id = $1 ORDER BY d.created_at DESC`,
        [id],
      ),
      tx.query(`SELECT id, email, name, role, status, last_seen_at AS "lastSeenAt", invite_expires_at AS "inviteExpiresAt" FROM scm_vendor_users WHERE vendor_id = $1 ORDER BY name`, [id]),
      tx.query(
        `SELECT period_start::text AS "periodStart", period_end::text AS "periodEnd", orders, on_time_rate::float AS "onTimeRate",
                fulfillment_rate::float AS "fulfillmentRate", quality_rate::float AS "qualityRate", return_rate::float AS "returnRate",
                price_index::float AS "priceIndex", avg_response_hours::float AS "avgResponseHours", compliance_score::float AS "complianceScore",
                overall::float AS overall, computed_at AS "computedAt"
           FROM scm_vendor_scores WHERE vendor_id = $1 ORDER BY period_end DESC LIMIT 12`,
        [id],
      ),
      tx.query(
        `SELECT (SELECT count(*)::int FROM scm_purchase_orders WHERE vendor_id = $1 AND status NOT IN ('draft','cancelled','rejected')) AS "poCount",
                (SELECT coalesce(sum(total), 0)::float FROM scm_purchase_orders WHERE vendor_id = $1 AND status NOT IN ('draft','cancelled','rejected')) AS spend,
                (SELECT coalesce(sum(total - amount_paid), 0)::float FROM scm_vendor_invoices WHERE vendor_id = $1 AND status IN ('approved','partially_paid')) AS payable,
                (SELECT count(*)::int FROM scm_contracts WHERE vendor_id = $1 AND status = 'active' AND deleted_at IS NULL) AS "activeContracts"`,
        [id],
      ),
    ]);
    return {
      ...vendor,
      bankDetails: canSeeBank ? vendor.bankDetails : maskBank(vendor.bankDetails ?? null),
      contacts, documents, users, scores, stats: stats[0] ?? {},
    };
  }

  async create(actor: Actor, workspaceId: string, input: z.infer<typeof vendorBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.WRITE);
      const id = await this.insertVendor(tx, scope.organizationId, workspaceId, input, 'internal', actor.userId);
      await auditOf(tx, scope, 'vendor', id, 'created', { name: input.name });
      return { id };
    });
  }

  async insertVendor(
    tx: SqlExecutor,
    organizationId: string,
    workspaceId: string,
    input: z.infer<typeof vendorBody>,
    source: 'internal' | 'portal' | 'import',
    createdBy: string | null,
  ): Promise<string> {
    await this.assertUnique(tx, workspaceId, null, input);
    const id = randomUUID();
    const code = input.code?.trim() || (await nextNumber(tx, organizationId, 'vendor', {}));
    const p = new Params([id, organizationId, workspaceId, code, source === 'portal' ? 'pending_verification' : 'draft', source, createdBy]);
    const cols = Object.keys(COLUMNS).filter((k) => (input as Record<string, unknown>)[k] !== undefined);
    const vals = cols.map((k) => {
      const col = COLUMNS[k]!;
      const v = (input as Record<string, unknown>)[k];
      return p.add(JSON_COLS.has(col) ? json(v) : v);
    });
    await tx.query(
      `INSERT INTO scm_vendors (id, organization_id, workspace_id, code, status, source, created_by${cols.length ? ', ' + cols.map((k) => COLUMNS[k]).join(', ') : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$7${vals.length ? ', ' + vals.join(', ') : ''})`,
      p.values,
    );
    if (input.contacts) await this.replaceContacts(tx, workspaceId, id, input.contacts);
    return id;
  }

  private async assertUnique(tx: SqlExecutor, workspaceId: string, id: string | null, input: Partial<z.infer<typeof vendorBody>>) {
    if (input.code) {
      const dup = await tx.query(`SELECT 1 AS x FROM scm_vendors WHERE workspace_id = $1 AND lower(code) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`, [workspaceId, input.code, id]);
      if (dup.length > 0) throw new ConflictError('VENDOR_CODE_EXISTS', `Vendor code ${input.code} is already used`);
    }
    if (input.taxId) {
      const dup = await tx.query<{ name: string }>(
        `SELECT name FROM scm_vendors WHERE workspace_id = $1 AND lower(tax_id) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
        [workspaceId, input.taxId, id],
      );
      if (dup[0]) throw new ConflictError('VENDOR_DUPLICATE', `${dup[0].name} already uses tax id ${input.taxId}`);
    }
  }

  private async replaceContacts(tx: SqlExecutor, workspaceId: string, vendorId: string, contacts: NonNullable<z.infer<typeof vendorBody>['contacts']>) {
    await replaceVendorContacts(tx, workspaceId, vendorId, contacts);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof vendorPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.UPDATE);
      const existing = await tx.query<{ status: string; bankDetails: unknown }>(
        `SELECT status, bank_details AS "bankDetails" FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, workspaceId],
      );
      if (!existing[0]) throw new NotFoundError('Vendor', id);
      await this.assertUnique(tx, workspaceId, id, input);
      const sets: string[] = [];
      const p = new Params([id]);
      for (const [key, col] of Object.entries(COLUMNS)) {
        const v = (input as Record<string, unknown>)[key];
        if (v === undefined) continue;
        sets.push(`${col} = ${p.add(JSON_COLS.has(col) ? json(v) : v)}`);
      }
      if (input.code) sets.push(`code = ${p.add(input.code)}`);
      const bankChanged = input.bankDetails !== undefined && JSON.stringify(input.bankDetails) !== JSON.stringify(existing[0].bankDetails);
      // Bank detail changes on an active vendor need re-verification (payment fraud control).
      if (bankChanged && existing[0].status === 'active' && !this.ctx.access.can(scope, S.capVendorApprove, AccessLevel.READ)) {
        sets.push(`status = 'pending_approval'`, `status_reason = 'Bank details changed'`);
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_vendors SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      if (input.contacts) await this.replaceContacts(tx, workspaceId, id, input.contacts);
      await auditOf(tx, scope, 'vendor', id, 'updated', { ...input, bankDetails: bankChanged ? 'changed' : undefined });
      if (bankChanged && existing[0].status === 'active' && !this.ctx.access.can(scope, S.capVendorApprove, AccessLevel.READ)) {
        await this.submitTx(tx, scope, id, 'Bank details changed');
      }
      return { id };
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.WRITE);
      return this.submitTx(tx, scope, id, null);
    });
  }

  async submitTx(tx: SqlExecutor, scope: Pick<SupplyScope, 'organizationId' | 'workspaceId' | 'userId' | 'selfEmployeeId'>, id: string, reason: string | null) {
    const rows = await tx.query<{ name: string; status: string; taxId: string | null; bank: Record<string, unknown> | null; categoryIds: string[] | null; creditLimit: number | null }>(
      `SELECT name, status, tax_id AS "taxId", bank_details AS bank, category_ids AS "categoryIds", credit_limit::float AS "creditLimit"
         FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const vendor = rows[0];
    if (!vendor) throw new NotFoundError('Vendor', id);
    if (!['draft', 'pending_verification', 'rejected', 'pending_approval', 'inactive'].includes(vendor.status)) {
      throw new ConflictError('VENDOR_STATE', `This vendor is ${vendor.status.replace(/_/g, ' ')}`);
    }
    const docs = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_vendor_documents WHERE vendor_id = $1 AND status IN ('submitted','verified')`, [id]);
    await tx.query(`UPDATE scm_vendors SET status = 'pending_approval', status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.vendor, entityId: id, entityRef: vendor.name,
      title: `Vendor onboarding: ${vendor.name}`, amount: vendor.creditLimit, currency: null,
      context: { hasTaxId: Boolean(vendor.taxId), hasBank: Boolean(vendor.bank && Object.keys(vendor.bank).length), documents: docs[0]?.n ?? 0, reason },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, scope.workspaceId, `vendors/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_vendors SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    return { id, status: result.status === 'approved' ? 'active' : 'pending_approval' };
  }

  readonly onDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const status = outcome === 'approved' ? 'active' : outcome === 'returned' ? 'draft' : outcome === 'cancelled' ? 'draft' : 'rejected';
    await tx.query(
      `UPDATE scm_vendors SET status = $2, approval_request_id = $3, status_reason = $4,
              approved_at = CASE WHEN $2 = 'active' THEN now() ELSE approved_at END, updated_at = now() WHERE id = $1`,
      [request.entityId, status, request.id, outcome === 'approved' ? null : comment],
    );
    await audit(tx, { organizationId: request.organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId }, entity: 'vendor', entityId: request.entityId, entityRef: request.entityRef, action: `approval_${outcome}`, data: { comment } });
    if (outcome === 'approved') {
      const users = await tx.query<{ userId: string | null }>(`SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active'`, [request.entityId]);
      for (const u of users) {
        if (!u.userId) continue;
        await this.ctx.notifier.notify(tx, { userId: u.userId, workspaceId: request.workspaceId, kind: 'vendor.approved', title: 'Your company is now an approved vendor', body: '', actionUrl: '/vendor' });
      }
      this.ctx.emit(request.workspaceId, 'scm.vendor.approved', { vendorId: request.entityId, name: request.entityRef });
      const vendor = await tx.query<Record<string, unknown>>(`SELECT id, name, tax_id, email, currency FROM scm_vendors WHERE id = $1`, [request.entityId]);
      void this.ctx.integrations.safely('accounting.pushVendor', () => this.ctx.integrations.accounting.pushVendor({ workspaceId: request.workspaceId, vendorId: request.entityId, payload: vendor[0] ?? {} }));
    }
  };

  /** Suspend / blacklist / reactivate / offboard. Needs the vendor-approval capability. */
  async setStatus(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof vendorStatusBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.capVendorApprove, AccessLevel.READ, 'Changing vendor standing needs vendor approval rights');
      const rows = await tx.query<{ status: string; name: string }>(`SELECT status, name FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, workspaceId]);
      const vendor = rows[0];
      if (!vendor) throw new NotFoundError('Vendor', id);
      if (input.status === 'active' && !['suspended', 'inactive', 'blacklisted'].includes(vendor.status)) {
        throw new ConflictError('VENDOR_STATE', 'Use the approval flow to activate a new vendor');
      }
      if (input.status === 'offboarded') {
        const open = await tx.query<{ n: number }>(
          `SELECT (SELECT count(*) FROM scm_purchase_orders WHERE vendor_id = $1 AND status IN ('approved','sent','confirmed','partially_received'))
                + (SELECT count(*) FROM scm_vendor_invoices WHERE vendor_id = $1 AND status IN ('submitted','exception','pending_approval','approved','partially_paid','on_hold')) AS n`,
          [id],
        );
        if (Number(open[0]?.n ?? 0) > 0) throw new ConflictError('VENDOR_HAS_OPEN_DOCUMENTS', 'Close open purchase orders and invoices before offboarding');
        await tx.query(`UPDATE scm_vendor_users SET status = 'disabled', updated_at = now() WHERE vendor_id = $1`, [id]);
      }
      await tx.query(`UPDATE scm_vendors SET status = $2, status_reason = $3, updated_at = now() WHERE id = $1`, [id, input.status, input.reason]);
      await auditOf(tx, scope, 'vendor', id, `status_${input.status}`, { from: vendor.status, reason: input.reason }, vendor.name);
      return { id, status: input.status };
    });
  }

  async addDocument(actor: Actor, workspaceId: string, vendorId: string, input: z.infer<typeof vendorDocumentBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.WRITE);
      return this.addDocumentTx(tx, scope.workspaceId, vendorId, input, () => auditOf(tx, scope, 'vendor_document', vendorId, 'added', input));
    });
  }

  async addDocumentTx(tx: SqlExecutor, workspaceId: string, vendorId: string, input: z.infer<typeof vendorDocumentBody>, after: () => Promise<void>) {
    const vendor = await tx.query(`SELECT 1 AS x FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [vendorId, workspaceId]);
    if (vendor.length === 0) throw new NotFoundError('Vendor', vendorId);
    if (input.attachmentId) {
      const att = await tx.query(`SELECT 1 AS x FROM scm_attachments WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.attachmentId, workspaceId]);
      if (att.length === 0) throw new ValidationError({ attachmentId: 'Upload the file first' });
    }
    const id = randomUUID();
    const expired = input.expiresOn ? input.expiresOn < new Date().toISOString().slice(0, 10) : false;
    await tx.query(
      `INSERT INTO scm_vendor_documents (id, workspace_id, vendor_id, doc_type, title, number, issued_on, expires_on, attachment_id, status, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, workspaceId, vendorId, input.docType, input.title, input.number ?? null, input.issuedOn ?? null, input.expiresOn ?? null, input.attachmentId ?? null, expired ? 'expired' : 'submitted', input.note ?? null],
    );
    await after();
    return { id };
  }

  async verifyDocument(actor: Actor, workspaceId: string, vendorId: string, documentId: string, verdict: 'verified' | 'rejected', note: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE scm_vendor_documents SET status = $4, verified_by = $5, verified_at = now(), note = COALESCE($6, note), updated_at = now()
          WHERE id = $1 AND vendor_id = $2 AND workspace_id = $3 RETURNING id`,
        [documentId, vendorId, workspaceId, verdict, actor.userId, note],
      );
      if (rows.length === 0) throw new NotFoundError('Vendor document', documentId);
      await auditOf(tx, scope, 'vendor_document', documentId, verdict, { vendorId, note });
    });
  }

  /** Invites a vendor portal user. Returns the raw token once so it can be emailed / shared. */
  async inviteUser(actor: Actor, workspaceId: string, vendorId: string, input: z.infer<typeof vendorUserBody>) {
    const result = await this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.UPDATE);
      const vendor = await tx.query<{ name: string }>(`SELECT name FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [vendorId, workspaceId]);
      if (!vendor[0]) throw new NotFoundError('Vendor', vendorId);
      const internal = await tx.query(
        `SELECT 1 AS x FROM core_users u WHERE lower(u.email) = lower($1) AND u.deleted_at IS NULL AND (u.organization_id IS NOT NULL OR u.is_platform_owner)`,
        [input.email],
      );
      if (internal.length > 0) throw new ConflictError('EMAIL_IS_INTERNAL', 'That email belongs to an internal account; vendors need their own login');
      const token = randomToken();
      const existing = await tx.query<{ id: string; status: string }>(`SELECT id, status FROM scm_vendor_users WHERE vendor_id = $1 AND lower(email) = lower($2)`, [vendorId, input.email]);
      let id = existing[0]?.id;
      if (id) {
        if (existing[0]!.status === 'active') throw new ConflictError('VENDOR_USER_ACTIVE', 'This person already has portal access');
        await tx.query(
          `UPDATE scm_vendor_users SET name = $2, role = $3, status = 'invited', invite_token_hash = $4, invite_expires_at = now() + interval '7 days', updated_at = now() WHERE id = $1`,
          [id, input.name, input.role, hashToken(token)],
        );
      } else {
        id = randomUUID();
        await tx.query(
          `INSERT INTO scm_vendor_users (id, workspace_id, vendor_id, email, name, role, status, invite_token_hash, invite_expires_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,'invited',$7, now() + interval '7 days', $8)`,
          [id, workspaceId, vendorId, input.email.toLowerCase(), input.name, input.role, hashToken(token), actor.userId],
        );
      }
      await auditOf(tx, scope, 'vendor_user', id, 'invited', { vendorId, email: input.email, role: input.role });
      return { id, token, vendorName: vendor[0].name };
    });
    const link = `${this.ctx.frontendUrl.replace(/\/$/, '')}/vendor/accept?token=${result.token}`;
    try {
      await this.ctx.mailer.send({
        to: input.email,
        subject: `You're invited to the ${result.vendorName} supplier portal`,
        text: `Hello ${input.name},\n\nSet your password and sign in to manage purchase orders, quotations and invoices:\n${link}\n\nThe link expires in 7 days.`,
        html: `<p>Hello ${input.name},</p><p>Set your password and sign in to manage purchase orders, quotations and invoices:</p><p><a href="${link}">${link}</a></p><p>The link expires in 7 days.</p>`,
      });
    } catch (error) {
      this.ctx.logger.warn({ err: error, vendorId }, 'vendor invite email failed');
    }
    return { id: result.id, inviteUrl: link };
  }

  async disableUser(actor: Actor, workspaceId: string, vendorId: string, vendorUserId: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      this.ctx.access.require(scope, S.vendors, AccessLevel.UPDATE);
      const rows = await tx.query<{ userId: string | null }>(
        `UPDATE scm_vendor_users SET status = 'disabled', invite_token_hash = NULL, updated_at = now() WHERE id = $1 AND vendor_id = $2 AND workspace_id = $3 RETURNING user_id AS "userId"`,
        [vendorUserId, vendorId, workspaceId],
      );
      if (rows.length === 0) throw new NotFoundError('Vendor user', vendorUserId);
      const userId = rows[0]!.userId;
      if (userId) {
        const still = await tx.query(`SELECT 1 AS x FROM scm_vendor_users WHERE user_id = $1 AND status = 'active'`, [userId]);
        if (still.length === 0) await tx.query(`UPDATE core_users SET login_enabled = false, updated_at = now() WHERE id = $1 AND organization_id IS NULL`, [userId]);
      }
      await auditOf(tx, scope, 'vendor_user', vendorUserId, 'disabled', { vendorId });
    });
  }

  // --- Performance scorecards ---------------------------------------------------------
  async computeScores(workspaceId: string): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const periodEnd = new Date().toISOString().slice(0, 10);
      const start = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
      // One pass over the period's POs for every active vendor (set-based instead of a query per vendor).
      const metrics = await tx.query<VendorMetrics & { vendorId: string }>(
        `WITH v AS (SELECT id FROM scm_vendors WHERE workspace_id = $1 AND status = 'active' AND deleted_at IS NULL),
         pos AS (
           SELECT po.id, po.vendor_id, po.expected_delivery_date, po.sent_at, po.confirmed_at
             FROM scm_purchase_orders po JOIN v ON v.id = po.vendor_id
            WHERE po.status NOT IN ('draft','pending_approval','rejected','cancelled') AND po.order_date BETWEEN $2 AND $3),
         grns AS (SELECT g.po_id, min(g.received_at) AS first_receipt FROM scm_goods_receipts g JOIN pos ON pos.id = g.po_id WHERE g.status <> 'cancelled' GROUP BY g.po_id),
         po_stats AS (
           SELECT p.vendor_id, count(*)::int AS orders,
                  avg(CASE WHEN g.po_id IS NULL THEN NULL WHEN g.first_receipt::date <= coalesce(p.expected_delivery_date, g.first_receipt::date) THEN 100 ELSE 0 END)::float AS on_time,
                  avg(CASE WHEN p.confirmed_at IS NOT NULL AND p.sent_at IS NOT NULL THEN extract(epoch FROM (p.confirmed_at - p.sent_at)) / 3600 END)::float AS response
             FROM pos p LEFT JOIN grns g ON g.po_id = p.id GROUP BY p.vendor_id),
         line_stats AS (
           SELECT p.vendor_id, sum(l.quantity)::float AS ordered, sum(l.received_qty)::float AS received, sum(l.accepted_qty)::float AS accepted,
                  sum(l.rejected_qty)::float AS rejected, sum(l.returned_qty)::float AS returned,
                  avg(CASE WHEN i.standard_cost > 0 THEN l.unit_price / i.standard_cost * 100 END)::float AS price_index
             FROM scm_po_lines l JOIN pos p ON p.id = l.po_id LEFT JOIN scm_items i ON i.id = l.item_id GROUP BY p.vendor_id),
         docs AS (
           SELECT d.vendor_id, count(*)::float AS n, (count(*) FILTER (WHERE d.status = 'verified'))::float AS verified
             FROM scm_vendor_documents d JOIN v ON v.id = d.vendor_id GROUP BY d.vendor_id)
         SELECT v.id AS "vendorId", coalesce(ps.orders, 0) AS orders, ps.on_time AS "onTime",
                CASE WHEN ls.ordered > 0 THEN least(ls.received / ls.ordered * 100, 100) END AS fulfillment,
                CASE WHEN ls.accepted + ls.rejected > 0 THEN ls.accepted / (ls.accepted + ls.rejected) * 100 END AS quality,
                CASE WHEN ls.received > 0 THEN ls.returned / ls.received * 100 END AS returns,
                ps.response, CASE WHEN dc.n > 0 THEN dc.verified / dc.n * 100 END AS compliance, ls.price_index AS "priceIndex"
           FROM v LEFT JOIN po_stats ps ON ps.vendor_id = v.id LEFT JOIN line_stats ls ON ls.vendor_id = v.id LEFT JOIN docs dc ON dc.vendor_id = v.id`,
        [workspaceId, start, periodEnd],
      );
      const scored = metrics.filter((r) => !(r.orders === 0 && r.compliance === null)).map((r) => ({ r, overall: vendorScorecard(r) }));
      await bulkInsert(
        tx,
        'scm_vendor_scores',
        ['id', 'workspace_id', 'vendor_id', 'period_start', 'period_end', 'orders', 'on_time_rate', 'fulfillment_rate', 'quality_rate',
          'return_rate', 'price_index', 'avg_response_hours', 'compliance_score', 'overall'],
        scored.map(({ r, overall }) => [randomUUID(), workspaceId, r.vendorId, start, periodEnd, r.orders, r.onTime, r.fulfillment, r.quality, r.returns, r.priceIndex, r.response, r.compliance, overall]),
        `ON CONFLICT (vendor_id, period_start, period_end) DO UPDATE SET orders = EXCLUDED.orders, on_time_rate = EXCLUDED.on_time_rate,
           fulfillment_rate = EXCLUDED.fulfillment_rate, quality_rate = EXCLUDED.quality_rate, return_rate = EXCLUDED.return_rate,
           price_index = EXCLUDED.price_index, avg_response_hours = EXCLUDED.avg_response_hours, compliance_score = EXCLUDED.compliance_score,
           overall = EXCLUDED.overall, computed_at = now()`,
      );
      const rated = scored.filter((s) => s.overall !== null);
      if (rated.length) {
        await tx.query(
          `UPDATE scm_vendors v SET score = u.score, rating = round(u.score / 20, 1) FROM unnest($1::uuid[], $2::numeric[]) AS u(id, score) WHERE v.id = u.id`,
          [rated.map((s) => s.r.vendorId), rated.map((s) => s.overall)],
        );
      }
      return metrics.length;
    });
  }

  async expireDocuments(workspaceId: string): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const rows = await tx.query<{ vendorId: string; title: string; name: string }>(
        `UPDATE scm_vendor_documents d SET status = 'expired', updated_at = now() FROM scm_vendors v
          WHERE v.id = d.vendor_id AND d.workspace_id = $1 AND d.status IN ('submitted','verified') AND d.expires_on < CURRENT_DATE
          RETURNING d.vendor_id AS "vendorId", d.title, v.name`,
        [workspaceId],
      );
      if (rows.length > 0) {
        const recipients = await holdersOf(tx, workspaceId, S.vendors, AccessLevel.UPDATE);
        const org = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [workspaceId]);
        await this.ctx.notifier.notifyMany(tx, recipients, {
          workspaceId, kind: 'supply.vendor.document_expired', title: `${rows.length} vendor document(s) expired`,
          body: rows.slice(0, 5).map((r) => `${r.name}: ${r.title}`).join(', '), actionUrl: pageLink(org[0]!.organizationId, workspaceId, 'vendors'),
        });
      }
      return rows.length;
    });
  }
}
