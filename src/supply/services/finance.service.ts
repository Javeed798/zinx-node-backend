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
import type { Actor } from '../../types/actor.js';
import { loadSettings, type SupplyScope } from '../access.js';
import type { BudgetLedger } from '../budget.js';
import { addDaysIso, APPROVAL_TYPES, audit, type AuditActor, contains, json, money, nextNumber, paged, pageFrom, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, holdersOf, pageLink, type SupplyContext } from '../context.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export const contractBody = z.object({
  title: z.string().trim().min(3).max(200),
  contractType: z.enum(['vendor', 'service', 'maintenance', 'software', 'lease', 'warranty', 'purchase', 'framework', 'other']).default('vendor'),
  vendorId: optUuid,
  ownerUserId: optUuid,
  departmentId: optUuid,
  startDate: isoDate,
  endDate: isoDate.nullable().optional(),
  renewalDate: isoDate.nullable().optional(),
  noticeDays: z.number().int().min(0).max(730).default(30),
  autoRenew: z.boolean().default(false),
  value: z.coerce.number().min(0).default(0),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  paymentTerms: optText(300),
  billingFrequency: optText(40),
  description: optText(10000),
  versionSummary: optText(1000),
  submit: z.boolean().default(false),
});
export const contractPatch = contractBody.partial();
export const contractRenewBody = z.object({ startDate: isoDate, endDate: isoDate.nullable().optional(), value: z.coerce.number().min(0).optional(), submit: z.boolean().default(true) });

export const budgetBody = z.object({
  code: z.string().trim().min(1).max(60),
  name: z.string().trim().min(2).max(200),
  fiscalYear: z.number().int().min(2000).max(2200).nullable().optional(),
  periodStart: isoDate,
  periodEnd: isoDate,
  departmentId: optUuid,
  workLocationId: optUuid,
  costCenter: optText(80),
  projectRef: optText(120),
  categoryId: optUuid,
  currency: z.string().trim().length(3).toUpperCase().optional(),
  allocated: z.coerce.number().min(0),
  controlMode: z.enum(['none', 'warn', 'block']).nullable().optional(),
  tolerancePct: z.coerce.number().min(0).max(100).nullable().optional(),
  ownerUserId: optUuid,
  activate: z.boolean().default(false),
});
export const budgetPatch = budgetBody.partial().omit({ allocated: true });
export const budgetAdjustBody = z.object({ amount: z.coerce.number().refine((v) => v !== 0, 'Amount cannot be zero'), note: z.string().trim().min(3).max(500) });
export const budgetTransferBody = z.object({ toBudgetId: uuid, amount: z.coerce.number().positive(), note: z.string().trim().min(3).max(500) });

const invoiceLine = z.object({
  poLineId: optUuid,
  itemId: optUuid,
  description: z.string().trim().min(1).max(500),
  quantity: z.coerce.number().positive(),
  unitPrice: z.coerce.number().min(0),
  discountAmount: z.coerce.number().min(0).default(0),
  taxAmount: z.coerce.number().min(0).default(0),
});

export const invoiceBody = z.object({
  vendorId: uuid,
  poId: optUuid,
  vendorInvoiceNo: z.string().trim().min(1).max(120),
  kind: z.enum(['invoice', 'credit_note']).default('invoice'),
  originalInvoiceId: optUuid,
  invoiceDate: isoDate,
  dueDate: isoDate.optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  shippingTotal: z.coerce.number().min(0).default(0),
  total: z.coerce.number().min(0).optional(),
  notes: optText(5000),
  submit: z.boolean().default(false),
  lines: z.array(invoiceLine).min(1).max(500),
});

export const paymentBody = z.object({
  amount: z.coerce.number().positive(),
  method: z.enum(['bank_transfer', 'cheque', 'card', 'cash', 'ach', 'wire', 'other']).default('bank_transfer'),
  reference: optText(120),
  paidOn: isoDate.nullable().optional(),
  scheduledFor: isoDate.nullable().optional(),
  useProvider: z.boolean().default(false),
});

type InvoiceRow = {
  id: string; number: string; vendorId: string; poId: string | null; kind: string; status: string; matchStatus: string; total: number; amountPaid: number;
  currency: string; organizationId: string; workspaceId: string; createdBy: string | null; dueDate: string; vendorInvoiceNo: string; originalInvoiceId: string | null;
};

const INVOICE_ROW = `id, number, vendor_id AS "vendorId", po_id AS "poId", kind, status, match_status AS "matchStatus", total::float AS total,
  amount_paid::float AS "amountPaid", currency, organization_id AS "organizationId", workspace_id AS "workspaceId", created_by AS "createdBy",
  due_date::text AS "dueDate", vendor_invoice_no AS "vendorInvoiceNo", original_invoice_id AS "originalInvoiceId"`;

export function normaliseInvoiceNo(no: string): string {
  return no.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=\d)/, '');
}

export class FinanceService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly budgets: BudgetLedger,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  // =============================== Contracts ===============================
  async contracts(actor: Actor, workspaceId: string, query: { status?: string; statuses?: string; vendorId?: string; expiring?: boolean; q?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.requireAny(scope, [S.contracts]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['c.workspace_id = $1', 'c.deleted_at IS NULL'];
      const statuses = (query.statuses ?? query.status ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length === 1) where.push(`c.status = ${p.add(statuses[0])}`);
      else if (statuses.length > 1) where.push(`c.status = ANY(${p.add(statuses)}::text[])`);
      if (query.vendorId) where.push(`c.vendor_id = ${p.add(query.vendorId)}`);
      if (query.expiring) where.push(`c.status = 'active' AND coalesce(c.renewal_date, c.end_date) <= CURRENT_DATE + greatest(c.notice_days, 30)`);
      if (query.q) where.push(`(c.number ILIKE ${p.add(contains(query.q))} OR c.title ILIKE $${p.values.length})`);
      const cost = this.ctx.access.canSeeCost(scope);
      const spentSql = cost
        ? `(SELECT coalesce(sum(po.total), 0)::float FROM scm_purchase_orders po
                  WHERE po.vendor_id = c.vendor_id AND po.workspace_id = c.workspace_id AND po.status NOT IN ('draft','cancelled','rejected')
                    AND po.order_date BETWEEN c.start_date AND coalesce(c.end_date, '9999-12-31'))`
        : 'NULL::float';
      const select = `SELECT c.id, c.number, c.title, c.contract_type AS "contractType", c.status, c.vendor_id AS "vendorId", v.name AS "vendorName",
                c.start_date::text AS "startDate", c.end_date::text AS "endDate", c.renewal_date::text AS "renewalDate", c.notice_days AS "noticeDays",
                c.auto_renew AS "autoRenew", ${cost ? 'c.value::float' : 'NULL::float'} AS value, c.currency, c.current_version AS "currentVersion",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName",
                ${spentSql} AS spent`;
      const from = `FROM scm_contracts c LEFT JOIN scm_vendors v ON v.id = c.vendor_id LEFT JOIN core_users u ON u.id = c.owner_user_id`;
      const rows = await tx.query<Record<string, unknown>>(
        `${select}, count(*) OVER()::int AS "totalCount"
           ${from}
          WHERE ${where.join(' AND ')} ORDER BY coalesce(c.end_date, '9999-12-31'), c.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<{ active: number; pending: number; committed: number; spent: number; decideSoon: number; currency: string | null }>(
        `SELECT count(*) FILTER (WHERE c.status = 'active')::int AS active,
                count(*) FILTER (WHERE c.status = 'pending_approval')::int AS pending,
                ${cost ? `coalesce(sum(c.value) FILTER (WHERE c.status = 'active'), 0)::float` : '0'} AS committed,
                ${cost ? `coalesce(sum(${spentSql}) FILTER (WHERE c.status = 'active'), 0)::float` : '0'} AS spent,
                count(*) FILTER (WHERE c.status = 'active' AND coalesce(c.renewal_date, c.end_date) IS NOT NULL
                  AND coalesce(c.renewal_date, c.end_date) - c.notice_days <= CURRENT_DATE + 45)::int AS "decideSoon",
                min(c.currency) AS currency
           FROM scm_contracts c WHERE c.workspace_id = $1 AND c.deleted_at IS NULL`,
        [workspaceId],
      );
      const decide = await tx.query<Record<string, unknown>>(
        `${select} ${from}
          WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.status = 'active' AND coalesce(c.renewal_date, c.end_date) IS NOT NULL
            AND coalesce(c.renewal_date, c.end_date) - c.notice_days <= CURRENT_DATE + 45
          ORDER BY coalesce(c.renewal_date, c.end_date) - c.notice_days, c.title LIMIT 12`,
        [workspaceId],
      );
      const timeline = await tx.query<Record<string, unknown>>(
        `${select} ${from}
          WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.status IN ('active','pending_approval','draft','expired')
          ORDER BY c.start_date, c.title LIMIT 80`,
        [workspaceId],
      );
      return {
        ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page),
        summary: summary ?? { active: 0, pending: 0, committed: 0, spent: 0, decideSoon: 0, currency: null },
        decide,
        timeline,
      };
    });
  }

  async contract(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.requireAny(scope, [S.contracts]);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT c.id, c.number, c.title, c.contract_type AS "contractType", c.status, c.vendor_id AS "vendorId", v.name AS "vendorName", c.owner_user_id AS "ownerUserId",
                c.department_id AS "departmentId", c.start_date::text AS "startDate", c.end_date::text AS "endDate", c.renewal_date::text AS "renewalDate",
                c.notice_days AS "noticeDays", c.auto_renew AS "autoRenew", c.value::float AS value, c.currency, c.payment_terms AS "paymentTerms",
                c.billing_frequency AS "billingFrequency", c.description, c.current_version AS "currentVersion", c.renewed_from_id AS "renewedFromId",
                c.approval_request_id AS "approvalRequestId", c.terminated_at AS "terminatedAt", c.termination_reason AS "terminationReason", c.created_at AS "createdAt"
           FROM scm_contracts c LEFT JOIN scm_vendors v ON v.id = c.vendor_id WHERE c.id = $1 AND c.workspace_id = $2 AND c.deleted_at IS NULL`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Contract', id);
      const head = rows[0] as { vendorId: string | null; startDate: string; endDate: string | null };
      const orders = head.vendorId && this.ctx.access.canSeeCost(scope)
        ? await tx.query<{ total: number }>(
            `SELECT id, number, status, order_date::text AS "orderDate", total::float AS total FROM scm_purchase_orders
              WHERE vendor_id = $1 AND workspace_id = $2 AND status NOT IN ('draft','cancelled','rejected') AND order_date BETWEEN $3 AND coalesce($4::date, '9999-12-31')
              ORDER BY order_date DESC`,
            [head.vendorId, workspaceId, head.startDate, head.endDate],
          )
        : [];
      const [versions, attachments, renewals] = await Promise.all([
        tx.query(
          `SELECT cv.version, cv.summary, cv.attachment_id AS "attachmentId", cv.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
             FROM scm_contract_versions cv LEFT JOIN core_users u ON u.id = cv.created_by WHERE cv.contract_id = $1 ORDER BY cv.version DESC`,
          [id],
        ),
        tx.query(`SELECT id, kind, file_name AS "fileName", mime_type AS "mimeType", size_bytes AS "sizeBytes", created_at AS "createdAt" FROM scm_attachments WHERE entity = 'contract' AND entity_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC`, [id]),
        tx.query(`SELECT id, number, status, start_date::text AS "startDate", end_date::text AS "endDate" FROM scm_contracts WHERE renewed_from_id = $1`, [id]),
      ]);
      return { ...rows[0], versions, attachments, renewals, orders: orders.slice(0, 8), spent: orders.reduce((s, o) => s + o.total, 0) };
    });
  }

  async createContract(actor: Actor, workspaceId: string, input: z.infer<typeof contractBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.require(scope, S.contracts, AccessLevel.WRITE);
      const result = await this.insertContract(tx, scope, input, null);
      if (input.submit) await this.submitContractTx(tx, scope, result.id);
      return result;
    });
  }

  private async insertContract(tx: SqlExecutor, scope: SupplyScope, input: z.infer<typeof contractBody>, renewedFromId: string | null) {
    if (input.endDate && input.endDate < input.startDate) throw new ValidationError({ endDate: 'End date is before the start date' });
    if (input.vendorId) {
      const v = await tx.query(`SELECT 1 AS x FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.vendorId, scope.workspaceId]);
      if (v.length === 0) throw new ValidationError({ vendorId: 'Unknown vendor' });
    }
    const id = randomUUID();
    const number = await nextNumber(tx, scope.organizationId, 'contract', scope.settings.prefixes);
    await tx.query(
      `INSERT INTO scm_contracts (id, organization_id, workspace_id, number, title, contract_type, vendor_id, owner_user_id, department_id, status, start_date, end_date,
                                  renewal_date, notice_days, auto_renew, value, currency, payment_terms, billing_frequency, description, current_version, renewed_from_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,1,$20,$21)`,
      [id, scope.organizationId, scope.workspaceId, number, input.title, input.contractType, input.vendorId ?? null, input.ownerUserId ?? scope.userId, input.departmentId ?? null,
        input.startDate, input.endDate ?? null, input.renewalDate ?? input.endDate ?? null, input.noticeDays, input.autoRenew, input.value,
        input.currency ?? scope.settings.baseCurrency, input.paymentTerms ?? null, input.billingFrequency ?? null, input.description ?? null, renewedFromId, scope.userId],
    );
    await tx.query(`INSERT INTO scm_contract_versions (id, contract_id, version, summary, snapshot, created_by) VALUES ($1,$2,1,$3,$4,$5)`, [randomUUID(), id, input.versionSummary ?? 'Initial version', json(input), scope.userId]);
    await auditOf(tx, scope, 'contract', id, 'created', { title: input.title, value: input.value }, number);
    return { id, number };
  }

  /** Draft edits are in place; edits to an active contract create a new immutable version. */
  async updateContract(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof contractPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.require(scope, S.contracts, AccessLevel.UPDATE);
      const rows = await tx.query<{ status: string; number: string; version: number; startDate: string }>(
        `SELECT status, number, current_version AS version, start_date::text AS "startDate" FROM scm_contracts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, workspaceId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundError('Contract', id);
      if (!['draft', 'rejected', 'active'].includes(c.status)) throw new ConflictError('CONTRACT_STATE', `A ${c.status} contract cannot be edited`);
      if (c.status === 'active' && !input.versionSummary) throw new ValidationError({ versionSummary: 'Describe the amendment' });
      const end = input.endDate ?? null;
      if (end && end < (input.startDate ?? c.startDate)) throw new ValidationError({ endDate: 'End date is before the start date' });
      const map: Record<string, string> = {
        title: 'title', contractType: 'contract_type', vendorId: 'vendor_id', ownerUserId: 'owner_user_id', departmentId: 'department_id', startDate: 'start_date',
        endDate: 'end_date', renewalDate: 'renewal_date', noticeDays: 'notice_days', autoRenew: 'auto_renew', value: 'value', currency: 'currency',
        paymentTerms: 'payment_terms', billingFrequency: 'billing_frequency', description: 'description',
      };
      const p = new Params([id]);
      const sets: string[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (input as Record<string, unknown>)[k];
        if (v !== undefined) sets.push(`${col} = ${p.add(v)}`);
      }
      if (c.status === 'active') {
        sets.push(`current_version = current_version + 1`);
        await tx.query(`INSERT INTO scm_contract_versions (id, contract_id, version, summary, snapshot, created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), id, c.version + 1, input.versionSummary, json(input), actor.userId]);
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_contracts SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await auditOf(tx, scope, 'contract', id, c.status === 'active' ? 'amended' : 'updated', { fields: Object.keys(input) }, c.number);
      if (input.submit && c.status !== 'active') await this.submitContractTx(tx, scope, id);
      return { id };
    });
  }

  async submitContract(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.require(scope, S.contracts, AccessLevel.WRITE);
      return this.submitContractTx(tx, scope, id);
    });
  }

  private async submitContractTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const rows = await tx.query<{ status: string; number: string; title: string; value: number; currency: string; contractType: string; departmentId: string | null }>(
      `SELECT status, number, title, value::float AS value, currency, contract_type AS "contractType", department_id AS "departmentId"
         FROM scm_contracts WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, scope.workspaceId],
    );
    const c = rows[0];
    if (!c) throw new NotFoundError('Contract', id);
    if (!['draft', 'rejected'].includes(c.status)) throw new ConflictError('CONTRACT_STATE', `Contract ${c.number} is ${c.status}`);
    await tx.query(`UPDATE scm_contracts SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.contract, entityId: id, entityRef: c.number,
      title: `${c.number}: ${c.title}`, amount: c.value, currency: c.currency, context: { contractType: c.contractType, departmentId: c.departmentId },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, scope.workspaceId, `contracts/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_contracts SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await auditOf(tx, scope, 'contract', id, 'submitted', {}, c.number);
    return { id, status: result.status === 'approved' ? 'active' : 'pending_approval' };
  }

  readonly onContractDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const rows = await tx.query<{ status: string; number: string; renewedFromId: string | null; endDate: string | null }>(
      `SELECT status, number, renewed_from_id AS "renewedFromId", end_date::text AS "endDate" FROM scm_contracts WHERE id = $1 FOR UPDATE`,
      [request.entityId],
    );
    const c = rows[0];
    if (!c || c.status !== 'pending_approval') return;
    const status = outcome === 'approved' ? (c.endDate && c.endDate < todayIso() ? 'expired' : 'active') : outcome === 'rejected' ? 'rejected' : 'draft';
    await tx.query(`UPDATE scm_contracts SET status = $2, approval_request_id = $3, updated_at = now() WHERE id = $1`, [request.entityId, status, request.id]);
    if (outcome === 'approved' && c.renewedFromId) {
      await tx.query(`UPDATE scm_contracts SET status = 'renewed', updated_at = now() WHERE id = $1 AND status IN ('active','expired')`, [c.renewedFromId]);
    }
    await audit(tx, { organizationId: request.organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId }, entity: 'contract', entityId: request.entityId, entityRef: c.number, action: outcome, data: { comment } });
  };

  async renewContract(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof contractRenewBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.require(scope, S.contracts, AccessLevel.UPDATE);
      const rows = await tx.query<Record<string, unknown> & { status: string; number: string }>(
        `SELECT status, number, title, contract_type AS "contractType", vendor_id AS "vendorId", owner_user_id AS "ownerUserId", department_id AS "departmentId",
                notice_days AS "noticeDays", auto_renew AS "autoRenew", value::float AS value, currency, payment_terms AS "paymentTerms",
                billing_frequency AS "billingFrequency", description
           FROM scm_contracts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, workspaceId],
      );
      const c = rows[0];
      if (!c) throw new NotFoundError('Contract', id);
      if (!['active', 'expired'].includes(c.status)) throw new ConflictError('CONTRACT_STATE', 'Only active or expired contracts can be renewed');
      const pending = await tx.query(`SELECT 1 AS x FROM scm_contracts WHERE renewed_from_id = $1 AND status IN ('draft','pending_approval') LIMIT 1`, [id]);
      if (pending.length > 0) throw new ConflictError('RENEWAL_PENDING', 'A renewal of this contract is already in progress');
      const result = await this.insertContract(tx, scope, {
        title: String(c.title), contractType: c.contractType as 'vendor', vendorId: c.vendorId as string | null, ownerUserId: c.ownerUserId as string | null,
        departmentId: c.departmentId as string | null, startDate: input.startDate, endDate: input.endDate ?? null, noticeDays: Number(c.noticeDays), autoRenew: Boolean(c.autoRenew),
        value: input.value ?? Number(c.value), currency: c.currency as string, paymentTerms: c.paymentTerms as string | null, billingFrequency: c.billingFrequency as string | null,
        description: c.description as string | null, versionSummary: `Renewal of ${c.number}`, submit: false,
      }, id);
      if (input.submit) await this.submitContractTx(tx, scope, result.id);
      return result;
    });
  }

  async terminateContract(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.contracts);
      this.ctx.access.require(scope, S.contracts, AccessLevel.UPDATE);
      const rows = await tx.query<{ number: string }>(
        `UPDATE scm_contracts SET status = 'terminated', terminated_at = now(), termination_reason = $3, updated_at = now()
          WHERE id = $1 AND workspace_id = $2 AND status = 'active' RETURNING number`,
        [id, workspaceId, reason],
      );
      if (!rows[0]) throw new ConflictError('CONTRACT_STATE', 'Only active contracts can be terminated');
      await auditOf(tx, scope, 'contract', id, 'terminated', { reason }, rows[0].number);
    });
  }

  /** Background: expiry reminders inside the notice window, then expiry. Auto-renew contracts roll forward. */
  async contractTick(workspaceId: string): Promise<{ reminded: number; expired: number; renewed: number }> {
    return this.ctx.sql.run(async (tx) => {
      const due = await tx.query<{ id: string; number: string; title: string; ownerUserId: string | null; renewalDate: string; organizationId: string }>(
        `SELECT c.id, c.number, c.title, c.owner_user_id AS "ownerUserId", coalesce(c.renewal_date, c.end_date)::text AS "renewalDate", c.organization_id AS "organizationId"
           FROM scm_contracts c
          WHERE c.workspace_id = $1 AND c.status = 'active' AND c.deleted_at IS NULL AND coalesce(c.renewal_date, c.end_date) IS NOT NULL
            AND coalesce(c.renewal_date, c.end_date) <= CURRENT_DATE + c.notice_days
            AND NOT EXISTS (SELECT 1 FROM scm_reminder_log r WHERE r.rule_key = 'contract_renewal' AND r.entity_id = c.id AND r.bucket = to_char(CURRENT_DATE, 'IYYY-IW'))`,
        [workspaceId],
      );
      const finance = due.length ? await holdersOf(tx, workspaceId, S.contracts, AccessLevel.UPDATE) : [];
      for (const c of due) {
        const recipients = [...new Set([...(c.ownerUserId ? [c.ownerUserId] : []), ...finance])];
        await this.ctx.notifier.notifyMany(tx, recipients, {
          workspaceId, kind: 'supply.contract.expiring', title: `${c.number} renews or expires on ${c.renewalDate}`, body: c.title,
          actionUrl: pageLink(c.organizationId, workspaceId, `contracts/${c.id}`), metadata: { contractId: c.id },
        });
        await tx.query(`INSERT INTO scm_reminder_log (id, workspace_id, rule_key, entity_id, bucket) VALUES ($1,$2,'contract_renewal',$3,to_char(CURRENT_DATE, 'IYYY-IW')) ON CONFLICT DO NOTHING`, [randomUUID(), workspaceId, c.id]);
        this.ctx.emit(workspaceId, 'scm.contract.expiring', { contractId: c.id, number: c.number, renewalDate: c.renewalDate });
      }
      const renewable = await tx.query<{ id: string; endDate: string; startDate: string }>(
        `SELECT id, end_date::text AS "endDate", start_date::text AS "startDate" FROM scm_contracts
          WHERE workspace_id = $1 AND status = 'active' AND auto_renew AND end_date < CURRENT_DATE AND deleted_at IS NULL FOR UPDATE SKIP LOCKED`,
        [workspaceId],
      );
      if (renewable.length) {
        const ends = renewable.map((r) => addDaysIso(r.endDate, Math.max(1, Math.round((Date.parse(r.endDate) - Date.parse(r.startDate)) / 86_400_000))));
        await tx.query(
          `WITH u AS (
             UPDATE scm_contracts c SET end_date = n.end_date, renewal_date = n.end_date, current_version = c.current_version + 1, updated_at = now()
               FROM unnest($1::uuid[], $2::date[]) AS n(id, end_date) WHERE c.id = n.id
             RETURNING c.id, c.current_version, c.end_date)
           INSERT INTO scm_contract_versions (id, contract_id, version, summary, snapshot, created_by)
           SELECT gen_random_uuid(), u.id, u.current_version, 'Auto-renewed', jsonb_build_object('endDate', u.end_date::text), NULL FROM u`,
          [renewable.map((r) => r.id), ends],
        );
      }
      const expired = await tx.query<{ n: number }>(
        `WITH u AS (UPDATE scm_contracts SET status = 'expired', updated_at = now() WHERE workspace_id = $1 AND status = 'active' AND NOT auto_renew AND end_date < CURRENT_DATE RETURNING 1)
         SELECT count(*)::int AS n FROM u`,
        [workspaceId],
      );
      return { reminded: due.length, expired: expired[0]?.n ?? 0, renewed: renewable.length };
    });
  }

  // =============================== Budgets ===============================
  async budgetList(actor: Actor, workspaceId: string, query: { status?: string; fiscalYear?: number; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.requireAny(scope, [S.budgets, S.requisitions, S.purchaseOrders]);
      const select = `SELECT b.id, b.code, b.name, b.fiscal_year AS "fiscalYear", b.period_start::text AS "periodStart", b.period_end::text AS "periodEnd",
                b.department_id AS "departmentId", d.name AS "departmentName", b.work_location_id AS "workLocationId", b.cost_center AS "costCenter",
                b.project_ref AS "projectRef", b.category_id AS "categoryId", b.currency, b.allocated::float AS allocated, b.reserved::float AS reserved,
                b.committed::float AS committed, b.spent::float AS spent, (b.allocated - b.reserved - b.committed - b.spent)::float AS available,
                CASE WHEN b.allocated > 0 THEN round(100 * (b.reserved + b.committed + b.spent) / b.allocated, 1)::float ELSE 0 END AS "utilizationPct",
                b.control_mode AS "controlMode", b.tolerance_pct::float AS "tolerancePct", b.status, b.owner_user_id AS "ownerUserId"
           FROM scm_budgets b LEFT JOIN cfg_options d ON d.id = b.department_id
          WHERE b.workspace_id = $1 AND b.deleted_at IS NULL AND ($2::text IS NULL OR b.status = $2) AND ($3::int IS NULL OR b.fiscal_year = $3)`;
      const params = [workspaceId, query.status ?? null, query.fiscalYear ?? null];
      if (query.page === undefined) {
        return tx.query(`${select} ORDER BY b.period_start DESC, b.code`, params);
      }
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `${select} ORDER BY (b.status = 'active') DESC,
                  (GREATEST(
                     CASE WHEN (CURRENT_DATE - b.period_start)::float / GREATEST(b.period_end - b.period_start + 1, 1) > 0.05
                       THEN b.spent / ((CURRENT_DATE - b.period_start)::float / GREATEST(b.period_end - b.period_start + 1, 1))
                       ELSE b.spent END,
                     b.spent + b.committed + b.reserved) - b.allocated) DESC,
                  b.code
                  LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        params,
      );
      const [count] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM scm_budgets b WHERE b.workspace_id = $1 AND b.deleted_at IS NULL AND ($2::text IS NULL OR b.status = $2) AND ($3::int IS NULL OR b.fiscal_year = $3)`,
        params,
      );
      const live = await tx.query<{ code: string; periodStart: string; periodEnd: string; allocated: number; reserved: number; committed: number; spent: number; currency: string }>(
        `SELECT code, period_start::text AS "periodStart", period_end::text AS "periodEnd", allocated::float AS allocated,
                reserved::float AS reserved, committed::float AS committed, spent::float AS spent, currency
           FROM scm_budgets WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('active','frozen')`,
        [workspaceId],
      );
      const today = Date.now();
      const over = live
        .filter((b) => {
          const start = new Date(`${b.periodStart}T00:00:00`).getTime();
          const end = new Date(`${b.periodEnd}T00:00:00`).getTime() + 86_400_000;
          const elapsed = Math.max(0, Math.min(1, (today - start) / Math.max(end - start, 1)));
          const atPace = elapsed > 0.05 ? b.spent / elapsed : b.spent;
          return Math.max(atPace, b.spent + b.committed + b.reserved) - b.allocated > 0;
        })
        .map((b) => b.code);
      const summary = {
        live: live.length,
        allocated: live.reduce((s, b) => s + b.allocated, 0),
        used: live.reduce((s, b) => s + b.spent + b.committed + b.reserved, 0),
        currency: live[0]?.currency ?? null,
        over,
      };
      return { ...paged(rows, count?.n ?? 0, page), summary };
    });
  }

  async budget(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.requireAny(scope, [S.budgets]);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT b.id, b.code, b.name, b.fiscal_year AS "fiscalYear", b.period_start::text AS "periodStart", b.period_end::text AS "periodEnd", b.department_id AS "departmentId",
                b.work_location_id AS "workLocationId", b.cost_center AS "costCenter", b.project_ref AS "projectRef", b.category_id AS "categoryId", b.currency,
                b.allocated::float AS allocated, b.reserved::float AS reserved, b.committed::float AS committed, b.spent::float AS spent,
                (b.allocated - b.reserved - b.committed - b.spent)::float AS available, b.control_mode AS "controlMode", b.tolerance_pct::float AS "tolerancePct",
                b.status, b.owner_user_id AS "ownerUserId"
           FROM scm_budgets b WHERE b.id = $1 AND b.workspace_id = $2 AND b.deleted_at IS NULL`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Budget', id);
      const transactions = await tx.query(
        `SELECT t.id, t.bucket, t.amount::float AS amount, t.kind, t.source_type AS "sourceType", t.source_id AS "sourceId", t.source_ref AS "sourceRef", t.note,
                t.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "actorName"
           FROM scm_budget_transactions t LEFT JOIN core_users u ON u.id = t.actor_id WHERE t.budget_id = $1 ORDER BY t.created_at DESC LIMIT 500`,
        [id],
      );
      const monthly = await tx.query(
        `SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month, bucket, sum(amount)::float AS amount FROM scm_budget_transactions
          WHERE budget_id = $1 AND bucket = 'spent' GROUP BY 1, 2 ORDER BY 1`,
        [id],
      );
      return { ...rows[0], transactions, monthly };
    });
  }

  async createBudget(actor: Actor, workspaceId: string, input: z.infer<typeof budgetBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.require(scope, S.budgets, AccessLevel.UPDATE, 'Creating budgets needs budget update rights');
      if (input.periodEnd < input.periodStart) throw new ValidationError({ periodEnd: 'The period ends before it starts' });
      const dup = await tx.query(`SELECT 1 AS x FROM scm_budgets WHERE workspace_id = $1 AND lower(code) = lower($2) AND deleted_at IS NULL`, [workspaceId, input.code]);
      if (dup.length > 0) throw new ConflictError('BUDGET_CODE_TAKEN', `Budget ${input.code} already exists`);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO scm_budgets (id, organization_id, workspace_id, code, name, fiscal_year, period_start, period_end, department_id, work_location_id, cost_center,
                                  project_ref, category_id, currency, allocated, reserved, committed, spent, control_mode, tolerance_pct, status, owner_user_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0,0,0,0,$15,$16,$17,$18,$19)`,
        [id, scope.organizationId, workspaceId, input.code, input.name, input.fiscalYear ?? Number(input.periodStart.slice(0, 4)), input.periodStart, input.periodEnd,
          input.departmentId ?? null, input.workLocationId ?? null, input.costCenter ?? null, input.projectRef ?? null, input.categoryId ?? null,
          input.currency ?? scope.settings.baseCurrency, input.controlMode ?? null, input.tolerancePct ?? 0, input.activate ? 'active' : 'draft',
          input.ownerUserId ?? actor.userId, actor.userId],
      );
      if (input.allocated > 0) {
        await this.budgets.move(tx, { workspaceId, budgetId: id, bucket: 'allocated', amount: input.allocated, kind: 'allocation', sourceType: 'budget', sourceId: id, sourceRef: input.code, note: 'Initial allocation', actorId: actor.userId });
      }
      await auditOf(tx, scope, 'budget', id, 'created', input, input.code);
      return { id };
    });
  }

  async updateBudget(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof budgetPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.require(scope, S.budgets, AccessLevel.UPDATE);
      const b = await this.budgets.lock(tx, workspaceId, id);
      if (b.status === 'closed') throw new ConflictError('BUDGET_CLOSED', 'Closed budgets are read-only');
      const map: Record<string, string> = {
        code: 'code', name: 'name', fiscalYear: 'fiscal_year', periodStart: 'period_start', periodEnd: 'period_end', departmentId: 'department_id',
        workLocationId: 'work_location_id', costCenter: 'cost_center', projectRef: 'project_ref', categoryId: 'category_id', currency: 'currency',
        controlMode: 'control_mode', tolerancePct: 'tolerance_pct', ownerUserId: 'owner_user_id',
      };
      const p = new Params([id]);
      const sets: string[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (input as Record<string, unknown>)[k];
        if (v !== undefined) sets.push(`${col} = ${p.add(col === 'tolerance_pct' ? v ?? 0 : v)}`);
      }
      if (input.activate) sets.push(`status = 'active'`);
      if (sets.length > 0) {
        try {
          await tx.query(`UPDATE scm_budgets SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
        } catch (error) {
          if ((error as { code?: string }).code === '23505') throw new ConflictError('BUDGET_CODE_TAKEN', 'That budget code is already used');
          if ((error as { code?: string }).code === '23514') throw new ValidationError({ periodEnd: 'The period ends before it starts' });
          throw error;
        }
      }
      await auditOf(tx, scope, 'budget', id, 'updated', input, b.code);
      return { id };
    });
  }

  async setBudgetStatus(actor: Actor, workspaceId: string, id: string, status: 'active' | 'frozen' | 'closed') {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.require(scope, S.budgets, AccessLevel.UPDATE);
      const b = await this.budgets.lock(tx, workspaceId, id);
      if (b.status === 'closed') throw new ConflictError('BUDGET_CLOSED', 'Closed budgets cannot be reopened');
      if (status === 'closed' && (b.reserved > 0 || b.committed > 0)) throw new ConflictError('BUDGET_IN_USE', 'Release open reservations and commitments before closing');
      await tx.query(`UPDATE scm_budgets SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
      await auditOf(tx, scope, 'budget', id, status, {}, b.code);
    });
  }

  async adjustBudget(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof budgetAdjustBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.require(scope, S.budgets, AccessLevel.ALL, 'Changing budget allocations needs full budget rights');
      const b = await this.budgets.lock(tx, workspaceId, id);
      if (b.status === 'closed') throw new ConflictError('BUDGET_CLOSED', 'Closed budgets are read-only');
      if (input.amount < 0 && -input.amount > this.budgets.available(b) + 1e-9) throw new ConflictError('BUDGET_IN_USE', `Only ${this.budgets.available(b).toFixed(2)} is unused and can be removed`);
      await this.budgets.move(tx, { workspaceId, budgetId: id, bucket: 'allocated', amount: input.amount, kind: 'adjustment', sourceType: 'budget', sourceId: id, sourceRef: b.code, note: input.note, actorId: actor.userId });
      await auditOf(tx, scope, 'budget', id, 'adjusted', input, b.code);
    });
  }

  async transferBudget(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof budgetTransferBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.budgets);
      this.ctx.access.require(scope, S.budgets, AccessLevel.ALL, 'Budget transfers need full budget rights');
      if (input.toBudgetId === id) throw new ValidationError({ toBudgetId: 'Pick a different budget' });
      // Lock in id order to avoid deadlocks between opposite transfers.
      const [first, second] = [id, input.toBudgetId].sort();
      await this.budgets.lock(tx, workspaceId, first!);
      await this.budgets.lock(tx, workspaceId, second!);
      const from = await this.budgets.lock(tx, workspaceId, id);
      const to = await this.budgets.lock(tx, workspaceId, input.toBudgetId);
      if (from.status !== 'active' || to.status !== 'active') throw new ConflictError('BUDGET_NOT_ACTIVE', 'Both budgets must be active');
      if (from.currency !== to.currency) throw new ConflictError('BUDGET_CURRENCY', 'Budgets use different currencies');
      if (input.amount > this.budgets.available(from) + 1e-9) throw new ConflictError('BUDGET_EXCEEDED', `Only ${this.budgets.available(from).toFixed(2)} is available in ${from.code}`);
      const correlation = randomUUID();
      await this.budgets.move(tx, { workspaceId, budgetId: id, bucket: 'allocated', amount: -input.amount, kind: 'transfer_out', sourceType: 'budget_transfer', sourceId: correlation, sourceRef: to.code, note: input.note, actorId: actor.userId });
      await this.budgets.move(tx, { workspaceId, budgetId: input.toBudgetId, bucket: 'allocated', amount: input.amount, kind: 'transfer_in', sourceType: 'budget_transfer', sourceId: correlation, sourceRef: from.code, note: input.note, actorId: actor.userId });
      await auditOf(tx, scope, 'budget', id, 'transferred', input, from.code);
    });
  }

  // =============================== Invoices ===============================
  async invoices(actor: Actor, workspaceId: string, query: { status?: string; matchStatus?: string; vendorId?: string; overdue?: boolean; q?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.requireAny(scope, [S.invoices]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['i.workspace_id = $1'];
      if (query.status) where.push(`i.status = ${p.add(query.status)}`);
      if (query.matchStatus) where.push(`i.match_status = ${p.add(query.matchStatus)}`);
      if (query.vendorId) where.push(`i.vendor_id = ${p.add(query.vendorId)}`);
      if (query.overdue) where.push(`i.status IN ('approved','partially_paid') AND i.due_date < CURRENT_DATE`);
      if (query.q) where.push(`(i.number ILIKE ${p.add(contains(query.q))} OR i.vendor_invoice_no ILIKE $${p.values.length} OR v.name ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT i.id, i.number, i.vendor_invoice_no AS "vendorInvoiceNo", i.kind, i.vendor_id AS "vendorId", v.name AS "vendorName", i.po_id AS "poId", po.number AS "poNumber",
                i.invoice_date::text AS "invoiceDate", i.due_date::text AS "dueDate", i.currency, i.total::float AS total, i.amount_paid::float AS "amountPaid",
                (i.total - i.amount_paid)::float AS outstanding, i.status, i.match_status AS "matchStatus", i.is_suspected_duplicate AS "isSuspectedDuplicate",
                i.source, (i.status IN ('approved','partially_paid') AND i.due_date < CURRENT_DATE) AS overdue, i.created_at AS "createdAt", count(*) OVER()::int AS "totalCount"
           FROM scm_vendor_invoices i JOIN scm_vendors v ON v.id = i.vendor_id LEFT JOIN scm_purchase_orders po ON po.id = i.po_id
          WHERE ${where.join(' AND ')} ORDER BY i.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const [summary] = await tx.query<{
        exceptions: number
        overdueCount: number
        overdueAmount: number
        dueSoonCount: number
        dueSoonAmount: number
        toPayCount: number
        toPayAmount: number
        currency: string | null
      }>(
        `SELECT count(*) FILTER (WHERE i.status = 'exception')::int AS exceptions,
                count(*) FILTER (WHERE i.status IN ('approved','partially_paid') AND i.due_date < CURRENT_DATE)::int AS "overdueCount",
                coalesce(sum(i.total - i.amount_paid) FILTER (WHERE i.status IN ('approved','partially_paid') AND i.due_date < CURRENT_DATE), 0)::float AS "overdueAmount",
                count(*) FILTER (WHERE i.status IN ('approved','partially_paid') AND i.due_date >= CURRENT_DATE AND i.due_date <= CURRENT_DATE + 7)::int AS "dueSoonCount",
                coalesce(sum(i.total - i.amount_paid) FILTER (WHERE i.status IN ('approved','partially_paid') AND i.due_date >= CURRENT_DATE AND i.due_date <= CURRENT_DATE + 7), 0)::float AS "dueSoonAmount",
                count(*) FILTER (WHERE i.status IN ('approved','partially_paid'))::int AS "toPayCount",
                coalesce(sum(i.total - i.amount_paid) FILTER (WHERE i.status IN ('approved','partially_paid')), 0)::float AS "toPayAmount",
                min(i.currency) AS currency
           FROM scm_vendor_invoices i WHERE i.workspace_id = $1`,
        [workspaceId],
      );
      const exceptions = await tx.query<Record<string, unknown>>(
        `SELECT i.id, i.number, i.vendor_invoice_no AS "vendorInvoiceNo", i.vendor_id AS "vendorId", v.name AS "vendorName", po.number AS "poNumber",
                i.currency, i.total::float AS total, i.status
           FROM scm_vendor_invoices i JOIN scm_vendors v ON v.id = i.vendor_id LEFT JOIN scm_purchase_orders po ON po.id = i.po_id
          WHERE i.workspace_id = $1 AND i.status = 'exception' ORDER BY i.created_at DESC LIMIT 6`,
        [workspaceId],
      );
      return {
        ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page),
        summary: summary ?? { exceptions: 0, overdueCount: 0, overdueAmount: 0, dueSoonCount: 0, dueSoonAmount: 0, toPayCount: 0, toPayAmount: 0, currency: null },
        exceptions,
      };
    });
  }

  async invoice(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.invoices);
      return this.invoiceDetail(tx, workspaceId, id, null);
    });
  }

  async invoiceDetail(tx: SqlExecutor, workspaceId: string, id: string, vendorId: string | null) {
    const rows = await tx.query<Record<string, unknown> & { vendorId: string }>(
      `SELECT i.id, i.number, i.vendor_invoice_no AS "vendorInvoiceNo", i.kind, i.original_invoice_id AS "originalInvoiceId", i.vendor_id AS "vendorId", v.name AS "vendorName",
              i.po_id AS "poId", po.number AS "poNumber", i.invoice_date::text AS "invoiceDate", i.due_date::text AS "dueDate", i.currency, i.subtotal::float AS subtotal,
              i.discount_total::float AS "discountTotal", i.tax_total::float AS "taxTotal", i.shipping_total::float AS "shippingTotal", i.total::float AS total,
              i.amount_paid::float AS "amountPaid", (i.total - i.amount_paid)::float AS outstanding, i.status, i.match_status AS "matchStatus", i.match_summary AS "matchSummary",
              i.duplicate_of_id AS "duplicateOfId", d.number AS "duplicateOfNumber", i.is_suspected_duplicate AS "isSuspectedDuplicate",
              i.approval_request_id AS "approvalRequestId", i.source, i.hold_reason AS "holdReason", i.external_ref AS "externalRef", i.sync_status AS "syncStatus",
              i.notes, i.created_at AS "createdAt"
         FROM scm_vendor_invoices i JOIN scm_vendors v ON v.id = i.vendor_id LEFT JOIN scm_purchase_orders po ON po.id = i.po_id
         LEFT JOIN scm_vendor_invoices d ON d.id = i.duplicate_of_id
        WHERE i.id = $1 AND i.workspace_id = $2`,
      [id, workspaceId],
    );
    const inv = rows[0];
    if (!inv || (vendorId && inv.vendorId !== vendorId)) throw new NotFoundError('Invoice', id);
    const [lines, matches, payments] = await Promise.all([
      tx.query(
        `SELECT l.id, l.po_line_id AS "poLineId", pl.line_no AS "poLineNo", l.item_id AS "itemId", l.description, l.quantity::float AS quantity,
                l.unit_price::float AS "unitPrice", l.discount_amount::float AS "discountAmount", l.tax_amount::float AS "taxAmount", l.line_total::float AS "lineTotal"
           FROM scm_invoice_lines l LEFT JOIN scm_po_lines pl ON pl.id = l.po_line_id WHERE l.invoice_id = $1 ORDER BY pl.line_no NULLS LAST, l.description`,
        [id],
      ),
      vendorId ? Promise.resolve([]) : tx.query(
        `SELECT m.invoice_line_id AS "invoiceLineId", m.po_line_id AS "poLineId", m.run_no AS "runNo", m.ordered_qty::float AS "orderedQty", m.received_qty::float AS "receivedQty",
                m.previously_invoiced::float AS "previouslyInvoiced", m.invoiced_qty::float AS "invoicedQty", m.po_unit_price::float AS "poUnitPrice",
                m.invoice_unit_price::float AS "invoiceUnitPrice", m.po_tax::float AS "poTax", m.invoice_tax::float AS "invoiceTax", m.qty_variance::float AS "qtyVariance",
                m.price_variance_pct::float AS "priceVariancePct", m.amount_variance::float AS "amountVariance", m.result, m.within_tolerance AS "withinTolerance"
           FROM scm_invoice_matches m WHERE m.invoice_id = $1 AND m.run_no = (SELECT max(run_no) FROM scm_invoice_matches WHERE invoice_id = $1)`,
        [id],
      ),
      tx.query(`SELECT id, number, amount::float AS amount, currency, status, method, reference, paid_on::text AS "paidOn", scheduled_for::text AS "scheduledFor" FROM scm_payments WHERE invoice_id = $1 ORDER BY created_at`, [id]),
    ]);
    return { ...inv, lines, matches, payments };
  }

  async createInvoice(actor: Actor, workspaceId: string, input: z.infer<typeof invoiceBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.invoices, AccessLevel.WRITE);
      const result = await this.insertInvoiceTx(tx, scope.organizationId, workspaceId, input, 'manual', actor.userId, null);
      await auditOf(tx, scope, 'invoice', result.id, 'created', { vendorInvoiceNo: input.vendorInvoiceNo, total: result.total }, result.number);
      if (input.submit) await this.submitInvoiceTx(tx, workspaceId, result.id, scope.userId, scope.selfEmployeeId, scope.auditActor);
      return result;
    });
  }

  /** Shared by finance desk and vendor portal. Detects exact and suspected duplicates. */
  async insertInvoiceTx(tx: SqlExecutor, organizationId: string, workspaceId: string, input: z.infer<typeof invoiceBody>, source: 'manual' | 'portal' | 'email' | 'integration', createdBy: string | null, vendorUserId: string | null) {
    const vendor = await tx.query<{ status: string; name: string; currency: string | null; termsDays: number | null }>(
      `SELECT status, name, currency, payment_terms_days AS "termsDays" FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [input.vendorId, workspaceId],
    );
    const v = vendor[0];
    if (!v) throw new ValidationError({ vendorId: 'Unknown vendor' });
    if (['blacklisted', 'offboarded'].includes(v.status)) throw new ConflictError('VENDOR_NOT_ACTIVE', `${v.name} is ${v.status}`);
    let termsDays = v.termsDays;
    let currency = input.currency ?? v.currency;
    if (input.poId) {
      const po = await tx.query<{ vendorId: string; status: string; currency: string; termsDays: number | null; number: string }>(
        `SELECT vendor_id AS "vendorId", status, currency, payment_terms_days AS "termsDays", number FROM scm_purchase_orders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [input.poId, workspaceId],
      );
      const p = po[0];
      if (!p || p.vendorId !== input.vendorId) throw new ValidationError({ poId: 'That PO belongs to another vendor' });
      if (['draft', 'pending_approval', 'rejected', 'cancelled'].includes(p.status)) throw new ConflictError('PO_STATE', `PO ${p.number} is ${p.status.replace(/_/g, ' ')} and cannot be invoiced`);
      termsDays = p.termsDays ?? termsDays;
      currency = input.currency ?? p.currency;
      const referenced = [...new Set(input.lines.flatMap((l) => (l.poLineId ? [l.poLineId] : [])))];
      const onPo = new Set(
        referenced.length
          ? (await tx.query<{ id: string }>(`SELECT id FROM scm_po_lines WHERE id = ANY($1::uuid[]) AND po_id = $2`, [referenced, input.poId])).map((r) => r.id)
          : [],
      );
      const bad = input.lines.findIndex((l) => l.poLineId && !onPo.has(l.poLineId));
      if (bad >= 0) throw new ValidationError({ [`lines.${bad}.poLineId`]: 'That line is not on the PO' });
    } else if (input.lines.some((l) => l.poLineId)) {
      throw new ValidationError({ poId: 'Choose the PO the lines belong to' });
    }
    if (input.kind === 'credit_note' && input.originalInvoiceId) {
      const orig = await tx.query<{ vendorId: string }>(`SELECT vendor_id AS "vendorId" FROM scm_vendor_invoices WHERE id = $1 AND workspace_id = $2`, [input.originalInvoiceId, workspaceId]);
      if (orig[0]?.vendorId !== input.vendorId) throw new ValidationError({ originalInvoiceId: 'The original invoice belongs to another vendor' });
    }
    const dueDate = input.dueDate ?? addDaysIso(input.invoiceDate, termsDays ?? 30);
    if (dueDate < input.invoiceDate) throw new ValidationError({ dueDate: 'Due date is before the invoice date' });
    const lines = input.lines.map((l) => ({ ...l, lineTotal: money(l.quantity * l.unitPrice - l.discountAmount + l.taxAmount) }));
    const subtotal = money(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
    const discount = money(lines.reduce((s, l) => s + l.discountAmount, 0));
    const tax = money(lines.reduce((s, l) => s + l.taxAmount, 0));
    const computed = money(subtotal - discount + tax + input.shippingTotal);
    const total = input.total ?? computed;
    const normalized = normaliseInvoiceNo(input.vendorInvoiceNo);
    const exact = await tx.query<{ number: string }>(
      `SELECT number FROM scm_vendor_invoices WHERE vendor_id = $1 AND kind = $2 AND normalized_no = $3 AND status NOT IN ('rejected','cancelled') LIMIT 1`,
      [input.vendorId, input.kind, normalized],
    );
    if (exact[0]) throw new ConflictError('DUPLICATE_INVOICE', `Invoice ${input.vendorInvoiceNo} from ${v.name} is already recorded as ${exact[0].number}`);
    const suspect = await tx.query<{ id: string }>(
      `SELECT id FROM scm_vendor_invoices WHERE vendor_id = $1 AND kind = $2 AND status NOT IN ('rejected','cancelled') AND abs(total - $3) < 0.01
          AND invoice_date BETWEEN $4::date - 7 AND $4::date + 7 ORDER BY created_at DESC LIMIT 1`,
      [input.vendorId, input.kind, total, input.invoiceDate],
    );
    const id = randomUUID();
    const settings = await loadSettings(tx, workspaceId);
    const number = await nextNumber(tx, organizationId, 'invoice', settings.prefixes);
    try {
      await tx.query(
        `INSERT INTO scm_vendor_invoices (id, organization_id, workspace_id, number, vendor_invoice_no, normalized_no, vendor_id, po_id, kind, original_invoice_id,
                                          invoice_date, due_date, currency, subtotal, discount_total, tax_total, shipping_total, total, amount_paid, status, match_status,
                                          match_summary, duplicate_of_id, is_suspected_duplicate, source, submitted_by_vendor_user, sync_status, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,0,'draft',$19,'{}',$20,$21,$22,$23,'not_synced',$24,$25)`,
        [id, organizationId, workspaceId, number, input.vendorInvoiceNo, normalized, input.vendorId, input.poId ?? null, input.kind, input.originalInvoiceId ?? null,
          input.invoiceDate, dueDate, currency ?? settings.baseCurrency, subtotal, discount, tax, input.shippingTotal, total,
          input.poId ? 'not_matched' : 'not_applicable', suspect[0]?.id ?? null, Boolean(suspect[0]), source, vendorUserId, input.notes ?? null, createdBy],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new ConflictError('DUPLICATE_INVOICE', `Invoice ${input.vendorInvoiceNo} is already recorded`);
      throw error;
    }
    await bulkInsert(
      tx,
      'scm_invoice_lines',
      ['id', 'invoice_id', 'po_line_id', 'item_id', 'description', 'quantity', 'unit_price', 'discount_amount', 'tax_amount', 'line_total'],
      lines.map((l) => [randomUUID(), id, l.poLineId ?? null, l.itemId ?? null, l.description, l.quantity, l.unitPrice, l.discountAmount, l.taxAmount, l.lineTotal]),
    );
    return { id, number, total, suspectedDuplicate: Boolean(suspect[0]), computedTotal: computed };
  }

  /**
   * Three-way match: every invoice line is compared with its PO line (ordered qty, price, tax)
   * and the goods-receipt-accepted quantity, within the workspace's quantity and price tolerances.
   */
  async matchTx(tx: SqlExecutor, workspaceId: string, invoiceId: string): Promise<{ status: 'matched' | 'mismatch' | 'not_applicable'; summary: Record<string, number> }> {
    const inv = (await tx.query<InvoiceRow & { shipping: number }>(`SELECT ${INVOICE_ROW}, shipping_total::float AS shipping FROM scm_vendor_invoices WHERE id = $1`, [invoiceId]))[0]!;
    if (!inv.poId) {
      await tx.query(`UPDATE scm_vendor_invoices SET match_status = 'not_applicable', updated_at = now() WHERE id = $1`, [invoiceId]);
      return { status: 'not_applicable', summary: {} };
    }
    const settings = await loadSettings(tx, workspaceId);
    const run = await tx.query<{ n: number }>(`SELECT coalesce(max(run_no), 0)::int + 1 AS n FROM scm_invoice_matches WHERE invoice_id = $1`, [invoiceId]);
    const runNo = run[0]?.n ?? 1;
    const lines = await tx.query<{ id: string; poLineId: string | null; quantity: number; unitPrice: number; discount: number; tax: number; lineTotal: number }>(
      `SELECT id, po_line_id AS "poLineId", quantity::float AS quantity, unit_price::float AS "unitPrice", discount_amount::float AS discount,
              tax_amount::float AS tax, line_total::float AS "lineTotal" FROM scm_invoice_lines WHERE invoice_id = $1`,
      [invoiceId],
    );
    const summary: Record<string, number> = {};
    const sign = inv.kind === 'credit_note' ? -1 : 1;
    const poLineIds = [...new Set(lines.flatMap((l) => (l.poLineId ? [l.poLineId] : [])))];
    const poLines = new Map(
      poLineIds.length
        ? (await tx.query<{ id: string; quantity: number; accepted: number; invoiced: number; unitNet: number; taxRate: number }>(
            `SELECT id, quantity::float AS quantity, accepted_qty::float AS accepted,
                    (invoiced_qty - coalesce((SELECT sum(il.quantity) FROM scm_invoice_lines il JOIN scm_vendor_invoices vi ON vi.id = il.invoice_id
                                               WHERE il.po_line_id = scm_po_lines.id AND vi.id = $2 AND vi.status IN ('approved','partially_paid','paid')), 0))::float AS invoiced,
                    (unit_price * (1 - discount_pct / 100))::float AS "unitNet", tax_rate::float AS "taxRate"
               FROM scm_po_lines WHERE id = ANY($1::uuid[])`,
            [poLineIds, invoiceId],
          )).map((r) => [r.id, r])
        : [],
    );
    const matchRows: unknown[][] = [];
    for (const l of lines) {
      let result: string = 'matched';
      const po = l.poLineId ? poLines.get(l.poLineId) : undefined;
      const invUnitNet = l.quantity > 0 ? (l.quantity * l.unitPrice - l.discount) / l.quantity : 0;
      let priceVar = 0;
      let qtyVar = 0;
      let expectedTax = 0;
      let amountVar = 0;
      let within = true;
      if (!po) {
        result = 'no_po_line';
        within = false;
      } else {
        const qtyTol = (po.quantity * settings.qtyTolerancePct) / 100;
        const cumulative = po.invoiced + sign * l.quantity;
        qtyVar = qty(cumulative - po.accepted);
        priceVar = po.unitNet > 0 ? Math.round(((invUnitNet - po.unitNet) / po.unitNet) * 10_000) / 100 : invUnitNet > 0 ? 100 : 0;
        expectedTax = money((l.quantity * invUnitNet * po.taxRate) / 100);
        amountVar = money(l.lineTotal - money(l.quantity * po.unitNet * (1 + po.taxRate / 100)));
        if (inv.kind === 'invoice' && po.accepted <= 0) result = 'not_received';
        else if (inv.kind === 'invoice' && cumulative > po.quantity + qtyTol + 1e-9) result = 'over_invoiced';
        else if (inv.kind === 'invoice' && cumulative > po.accepted + qtyTol + 1e-9) result = 'qty_mismatch';
        else if (Math.abs(priceVar) > settings.priceTolerancePct + 1e-9) result = 'price_mismatch';
        else if (Math.abs(l.tax - expectedTax) > Math.max(0.05, expectedTax * 0.01)) result = 'tax_mismatch';
        within = result === 'matched';
      }
      summary[result] = (summary[result] ?? 0) + 1;
      matchRows.push([randomUUID(), workspaceId, invoiceId, l.id, l.poLineId, runNo, po?.quantity ?? null, po?.accepted ?? null, po?.invoiced ?? null, l.quantity,
        po ? money(po.unitNet) : null, money(invUnitNet), po ? expectedTax : null, l.tax, qtyVar, priceVar, amountVar, result, within]);
    }
    await bulkInsert(
      tx,
      'scm_invoice_matches',
      ['id', 'workspace_id', 'invoice_id', 'invoice_line_id', 'po_line_id', 'run_no', 'ordered_qty', 'received_qty', 'previously_invoiced', 'invoiced_qty',
        'po_unit_price', 'invoice_unit_price', 'po_tax', 'invoice_tax', 'qty_variance', 'price_variance_pct', 'amount_variance', 'result', 'within_tolerance'],
      matchRows,
    );
    const lineSum = money(lines.reduce((s, l) => s + l.lineTotal, 0) + inv.shipping);
    if (Math.abs(lineSum - inv.total) > 0.01) {
      summary.total_mismatch = 1;
      await tx.query(
        `INSERT INTO scm_invoice_matches (id, workspace_id, invoice_id, run_no, invoiced_qty, amount_variance, result, within_tolerance) VALUES ($1,$2,$3,$4,0,$5,'total_mismatch',false)`,
        [randomUUID(), workspaceId, invoiceId, runNo, money(inv.total - lineSum)],
      );
    }
    const ok = Object.keys(summary).every((k) => k === 'matched');
    await tx.query(`UPDATE scm_vendor_invoices SET match_status = $2, match_summary = $3, updated_at = now() WHERE id = $1`, [invoiceId, ok ? 'matched' : 'mismatch', json({ ...summary, runNo })]);
    return { status: ok ? 'matched' : 'mismatch', summary };
  }

  async rematch(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.invoices, AccessLevel.WRITE);
      const inv = await this.lockInvoice(tx, workspaceId, id);
      if (!['draft', 'submitted', 'exception', 'on_hold'].includes(inv.status)) throw new ConflictError('INVOICE_STATE', `Invoice ${inv.number} is ${inv.status}`);
      const result = await this.matchTx(tx, workspaceId, id);
      if (inv.status === 'exception' && result.status === 'matched') {
        await this.submitInvoiceTx(tx, workspaceId, id, actor.userId, scope.selfEmployeeId, scope.auditActor, true);
      }
      return result;
    });
  }

  private async lockInvoice(tx: SqlExecutor, workspaceId: string, id: string): Promise<InvoiceRow> {
    const rows = await tx.query<InvoiceRow>(`SELECT ${INVOICE_ROW} FROM scm_vendor_invoices WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Invoice', id);
    return rows[0];
  }

  async submitInvoice(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.invoices, AccessLevel.WRITE);
      return this.submitInvoiceTx(tx, workspaceId, id, actor.userId, scope.selfEmployeeId, scope.auditActor);
    });
  }

  /** Matches, then either routes to approval or parks the invoice as an exception. */
  async submitInvoiceTx(tx: SqlExecutor, workspaceId: string, id: string, requestedBy: string, requesterEmployeeId: string | null, actor: AuditActor, rematched = false) {
    const inv = await this.lockInvoice(tx, workspaceId, id);
    if (!['draft', 'submitted', 'exception', 'rejected'].includes(inv.status)) throw new ConflictError('INVOICE_STATE', `Invoice ${inv.number} is ${inv.status.replace(/_/g, ' ')}`);
    const match = rematched || inv.matchStatus === 'overridden' ? { status: inv.matchStatus === 'overridden' ? 'overridden' : 'matched', summary: {} } : await this.matchTx(tx, workspaceId, id);
    if (match.status === 'mismatch') {
      await tx.query(`UPDATE scm_vendor_invoices SET status = 'exception', updated_at = now() WHERE id = $1`, [id]);
      const finance = await holdersOf(tx, workspaceId, S.invoices, AccessLevel.UPDATE);
      await this.ctx.notifier.notifyMany(tx, finance, {
        workspaceId, kind: 'supply.invoice.exception', title: `${inv.number} failed three-way match`, body: Object.entries(match.summary).filter(([k]) => k !== 'matched').map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', '),
        actionUrl: pageLink(inv.organizationId, workspaceId, `invoices/${id}`), metadata: { invoiceId: id },
      });
      await audit(tx, { organizationId: inv.organizationId, workspaceId, actor, entity: 'invoice', entityId: id, entityRef: inv.number, action: 'match_exception', data: match.summary });
      this.ctx.emit(workspaceId, 'scm.invoice.exception', { invoiceId: id, number: inv.number, vendorId: inv.vendorId, summary: match.summary });
      return { id, status: 'exception', match: match.summary };
    }
    const suspect = await tx.query<{ dup: boolean }>(`SELECT is_suspected_duplicate AS dup FROM scm_vendor_invoices WHERE id = $1`, [id]);
    await tx.query(`UPDATE scm_vendor_invoices SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    const vendor = await tx.query<{ name: string }>(`SELECT name FROM scm_vendors WHERE id = $1`, [inv.vendorId]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: inv.organizationId, workspaceId, entityType: APPROVAL_TYPES.invoice, entityId: id, entityRef: inv.number,
      title: `${inv.number}: ${vendor[0]?.name ?? ''} ${inv.vendorInvoiceNo}`, amount: inv.total, currency: inv.currency,
      context: { matchStatus: match.status, kind: inv.kind, suspectedDuplicate: suspect[0]?.dup ?? false, hasPo: Boolean(inv.poId) },
      requestedBy, requesterEmployeeId, actionUrl: pageLink(inv.organizationId, workspaceId, `invoices/${id}`),
    });
    if (result.status === 'pending') await tx.query(`UPDATE scm_vendor_invoices SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    await audit(tx, { organizationId: inv.organizationId, workspaceId, actor, entity: 'invoice', entityId: id, entityRef: inv.number, action: 'submitted', data: { match: match.status } });
    return { id, status: result.status === 'approved' ? 'approved' : 'pending_approval', match: match.summary };
  }

  /** Accepts a mismatched invoice with a documented reason (needs the match-override capability). */
  async overrideMatch(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.capMatchOverride, AccessLevel.WRITE, 'Overriding a failed match needs the match-override permission');
      const inv = await this.lockInvoice(tx, workspaceId, id);
      if (inv.status !== 'exception') throw new ConflictError('INVOICE_STATE', 'Only invoices in exception can be overridden');
      await tx.query(`UPDATE scm_vendor_invoices SET match_status = 'overridden', match_summary = match_summary || $2::jsonb, updated_at = now() WHERE id = $1`, [id, json({ overrideReason: reason, overriddenBy: actor.userId })]);
      await auditOf(tx, scope, 'invoice', id, 'match_overridden', { reason }, inv.number);
      return this.submitInvoiceTx(tx, workspaceId, id, actor.userId, scope.selfEmployeeId, scope.auditActor);
    });
  }

  readonly onInvoiceDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const inv = await this.lockInvoice(tx, request.workspaceId, request.entityId);
    if (inv.status !== 'pending_approval') return;
    const actor: AuditActor = { type: actorId ? 'user' : 'system', id: actorId };
    if (outcome !== 'approved') {
      await tx.query(`UPDATE scm_vendor_invoices SET status = $2, approval_request_id = $3, hold_reason = $4, updated_at = now() WHERE id = $1`, [inv.id, outcome === 'rejected' ? 'rejected' : 'draft', request.id, comment]);
      await audit(tx, { organizationId: inv.organizationId, workspaceId: inv.workspaceId, actor, entity: 'invoice', entityId: inv.id, entityRef: inv.number, action: outcome, data: { comment } });
      await this.notifyVendor(tx, inv, outcome === 'rejected' ? `Invoice ${inv.vendorInvoiceNo} was rejected` : `Invoice ${inv.vendorInvoiceNo} needs changes`, comment ?? '');
      return;
    }
    await tx.query(`UPDATE scm_vendor_invoices SET status = 'approved', approval_request_id = $2, updated_at = now() WHERE id = $1`, [inv.id, request.id]);
    const sign = inv.kind === 'credit_note' ? -1 : 1;
    await tx.query(
      `UPDATE scm_po_lines pl SET invoiced_qty = greatest(pl.invoiced_qty + $2 * x.q, 0)
         FROM (SELECT po_line_id, sum(quantity) AS q FROM scm_invoice_lines WHERE invoice_id = $1 AND po_line_id IS NOT NULL GROUP BY po_line_id) x
        WHERE pl.id = x.po_line_id`,
      [inv.id, sign],
    );
    if (inv.poId) {
      const po = await tx.query<{ budgetId: string | null; number: string; status: string }>(`SELECT budget_id AS "budgetId", number, status FROM scm_purchase_orders WHERE id = $1 FOR UPDATE`, [inv.poId]);
      const budgetId = po[0]?.budgetId;
      if (budgetId) {
        const held = await this.budgets.heldBy(tx, budgetId, 'committed', 'purchase_order', inv.poId);
        if (sign > 0) {
          const release = Math.min(held, inv.total);
          if (release > 0) await this.budgets.move(tx, { workspaceId: inv.workspaceId, budgetId, bucket: 'committed', amount: -release, kind: 'uncommit', sourceType: 'purchase_order', sourceId: inv.poId, sourceRef: inv.number, actorId });
          await this.budgets.move(tx, { workspaceId: inv.workspaceId, budgetId, bucket: 'spent', amount: inv.total, kind: 'actual', sourceType: 'invoice', sourceId: inv.id, sourceRef: inv.number, actorId });
        } else {
          await this.budgets.move(tx, { workspaceId: inv.workspaceId, budgetId, bucket: 'spent', amount: -inv.total, kind: 'reverse', sourceType: 'invoice', sourceId: inv.id, sourceRef: inv.number, actorId });
        }
      }
    }
    await audit(tx, { organizationId: inv.organizationId, workspaceId: inv.workspaceId, actor, entity: 'invoice', entityId: inv.id, entityRef: inv.number, action: 'approved', data: { comment } });
    await this.notifyVendor(tx, inv, `Invoice ${inv.vendorInvoiceNo} approved for payment`, `Due ${inv.dueDate}`);
    this.ctx.emit(inv.workspaceId, 'scm.invoice.approved', { invoiceId: inv.id, number: inv.number, total: inv.total, vendorId: inv.vendorId, dueDate: inv.dueDate });
    void this.ctx.integrations
      .safely('accounting.pushBill', () => this.ctx.integrations.accounting.pushBill({ workspaceId: inv.workspaceId, invoiceId: inv.id, payload: { number: inv.number, total: inv.total, vendorId: inv.vendorId } }))
      .then(async (r) => {
        if (r.externalRef) await this.ctx.sql.run((t) => t.query(`UPDATE scm_vendor_invoices SET external_ref = $2, sync_status = 'synced' WHERE id = $1`, [inv.id, r.externalRef]));
      })
      .catch(() => undefined);
  };

  private async notifyVendor(tx: SqlExecutor, inv: InvoiceRow, title: string, body: string) {
    const users = await tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM scm_vendor_users WHERE vendor_id = $1 AND status = 'active' AND user_id IS NOT NULL`, [inv.vendorId]);
    await this.ctx.notifier.notifyMany(tx, users.map((u) => u.userId), { workspaceId: inv.workspaceId, kind: 'vendor.invoice.update', title, body, actionUrl: `/vendor/invoices/${inv.id}`, metadata: { invoiceId: inv.id } });
  }

  async holdInvoice(actor: Actor, workspaceId: string, id: string, hold: boolean, reason: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.invoices, AccessLevel.UPDATE);
      const inv = await this.lockInvoice(tx, workspaceId, id);
      if (hold) {
        if (!['approved', 'partially_paid', 'exception', 'submitted', 'draft'].includes(inv.status)) throw new ConflictError('INVOICE_STATE', `Invoice ${inv.number} is ${inv.status}`);
        await tx.query(`UPDATE scm_vendor_invoices SET status = 'on_hold', hold_reason = $2, match_summary = match_summary || jsonb_build_object('statusBeforeHold', status), updated_at = now() WHERE id = $1`, [id, reason]);
      } else {
        if (inv.status !== 'on_hold') throw new ConflictError('INVOICE_STATE', 'This invoice is not on hold');
        await tx.query(`UPDATE scm_vendor_invoices SET status = coalesce(match_summary->>'statusBeforeHold', 'approved'), hold_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
      }
      await auditOf(tx, scope, 'invoice', id, hold ? 'held' : 'released', { reason }, inv.number);
    });
  }

  async cancelInvoice(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.invoices, AccessLevel.UPDATE);
      const inv = await this.lockInvoice(tx, workspaceId, id);
      if (!['draft', 'submitted', 'exception', 'pending_approval', 'rejected', 'on_hold'].includes(inv.status) || inv.amountPaid > 0) {
        throw new ConflictError('INVOICE_STATE', 'Approved or paid invoices cannot be cancelled; issue a credit note instead');
      }
      await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.invoice, id, actor.userId, reason);
      await tx.query(`UPDATE scm_vendor_invoices SET status = 'cancelled', hold_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      await auditOf(tx, scope, 'invoice', id, 'cancelled', { reason }, inv.number);
    });
  }

  // =============================== Payments ===============================
  async recordPayment(actor: Actor, workspaceId: string, invoiceId: string, input: z.infer<typeof paymentBody>) {
    const created = await this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.capPayments, AccessLevel.WRITE, 'Recording payments needs the payments permission');
      const inv = await this.lockInvoice(tx, workspaceId, invoiceId);
      if (inv.kind !== 'invoice') throw new ConflictError('INVOICE_KIND', 'Credit notes are settled against invoices, not paid');
      if (!['approved', 'partially_paid'].includes(inv.status)) throw new ConflictError('INVOICE_NOT_APPROVED', 'Only approved invoices can be paid');
      const open = await tx.query<{ q: number }>(`SELECT coalesce(sum(amount), 0)::float AS q FROM scm_payments WHERE invoice_id = $1 AND status IN ('scheduled','processing')`, [invoiceId]);
      const outstanding = money(inv.total - inv.amountPaid - (open[0]?.q ?? 0));
      if (input.amount > outstanding + 0.005) throw new ConflictError('OVERPAYMENT', `Only ${outstanding.toFixed(2)} is outstanding on ${inv.number}`);
      const paid = !input.useProvider && !input.scheduledFor;
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'payment', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_payments (id, organization_id, workspace_id, number, invoice_id, vendor_id, amount, currency, paid_on, scheduled_for, method, reference, status, provider, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, scope.organizationId, workspaceId, number, invoiceId, inv.vendorId, input.amount, inv.currency, paid ? input.paidOn ?? todayIso() : null, input.scheduledFor ?? null,
          input.method, input.reference ?? null, paid ? 'paid' : input.useProvider ? 'processing' : 'scheduled', input.useProvider ? this.ctx.integrations.payments.name : 'manual', actor.userId],
      );
      if (paid) await this.applyPayment(tx, invoiceId, input.amount);
      await auditOf(tx, scope, 'payment', id, paid ? 'paid' : 'scheduled', { invoiceId, ...input }, number);
      if (paid) {
        await this.notifyVendor(tx, inv, `Payment ${number} sent`, `${input.amount.toFixed(2)} ${inv.currency} for invoice ${inv.vendorInvoiceNo}`);
        this.ctx.emit(workspaceId, 'scm.payment.recorded', { paymentId: id, number, invoiceId, amount: input.amount, vendorId: inv.vendorId });
      }
      return { id, number, paid, inv };
    });
    if (input.useProvider) {
      const vendor = await this.ctx.sql.read((tx) => tx.query<Record<string, unknown>>(`SELECT id, name, bank_details AS "bankDetails" FROM scm_vendors WHERE id = $1`, [created.inv.vendorId]));
      const result = await this.ctx.integrations.safely('payments.initiate', async () =>
        this.ctx.integrations.payments.initiate({ workspaceId, paymentId: created.id, amount: input.amount, currency: created.inv.currency, vendor: vendor[0] ?? {} }));
      const status = 'status' in result ? (result as { status: string }).status : result.ok ? 'paid' : 'failed';
      await this.ctx.sql.run(async (tx) => {
        await tx.query(`UPDATE scm_payments SET status = $2, external_ref = $3, failure_reason = $4, paid_on = CASE WHEN $2 = 'paid' THEN CURRENT_DATE ELSE paid_on END, updated_at = now() WHERE id = $1`,
          [created.id, status, result.externalRef, result.ok ? null : result.message ?? 'Payment failed']);
        if (status === 'paid') {
          await this.lockInvoice(tx, workspaceId, invoiceId);
          await this.applyPayment(tx, invoiceId, input.amount);
          this.ctx.emit(workspaceId, 'scm.payment.recorded', { paymentId: created.id, number: created.number, invoiceId, amount: input.amount, vendorId: created.inv.vendorId });
        }
      });
    }
    if (created.paid) {
      void this.ctx.integrations.safely('accounting.pushPayment', () => this.ctx.integrations.accounting.pushPayment({ workspaceId, paymentId: created.id, payload: { number: created.number, amount: input.amount } }));
    }
    return { id: created.id, number: created.number };
  }

  private async applyPayment(tx: SqlExecutor, invoiceId: string, amount: number) {
    await tx.query(
      `UPDATE scm_vendor_invoices SET amount_paid = amount_paid + $2,
              status = CASE WHEN amount_paid + $2 >= total - 0.005 THEN 'paid' ELSE 'partially_paid' END, updated_at = now() WHERE id = $1`,
      [invoiceId, amount],
    );
  }

  async markPaymentPaid(actor: Actor, workspaceId: string, paymentId: string, reference: string | null) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.capPayments, AccessLevel.WRITE);
      const rows = await tx.query<{ invoiceId: string; amount: number; status: string; number: string }>(
        `SELECT invoice_id AS "invoiceId", amount::float AS amount, status, number FROM scm_payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [paymentId, workspaceId],
      );
      const p = rows[0];
      if (!p) throw new NotFoundError('Payment', paymentId);
      if (!['scheduled', 'processing'].includes(p.status)) throw new ConflictError('PAYMENT_STATE', `Payment ${p.number} is ${p.status}`);
      const inv = await this.lockInvoice(tx, workspaceId, p.invoiceId);
      if (p.amount > inv.total - inv.amountPaid + 0.005) throw new ConflictError('OVERPAYMENT', 'This payment exceeds the outstanding balance');
      await tx.query(`UPDATE scm_payments SET status = 'paid', paid_on = CURRENT_DATE, reference = coalesce($2, reference), updated_at = now() WHERE id = $1`, [paymentId, reference]);
      await this.applyPayment(tx, p.invoiceId, p.amount);
      await auditOf(tx, scope, 'payment', paymentId, 'paid', { reference }, p.number);
      this.ctx.emit(workspaceId, 'scm.payment.recorded', { paymentId, number: p.number, invoiceId: p.invoiceId, amount: p.amount, vendorId: inv.vendorId });
    });
  }

  async reversePayment(actor: Actor, workspaceId: string, paymentId: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      this.ctx.access.require(scope, S.capPayments, AccessLevel.UPDATE, 'Reversing payments needs payments update rights');
      const rows = await tx.query<{ invoiceId: string; amount: number; status: string; number: string }>(
        `SELECT invoice_id AS "invoiceId", amount::float AS amount, status, number FROM scm_payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [paymentId, workspaceId],
      );
      const p = rows[0];
      if (!p) throw new NotFoundError('Payment', paymentId);
      if (p.status === 'paid') {
        await this.lockInvoice(tx, workspaceId, p.invoiceId);
        await tx.query(`UPDATE scm_payments SET status = 'reversed', failure_reason = $2, updated_at = now() WHERE id = $1`, [paymentId, reason]);
        await tx.query(
          `UPDATE scm_vendor_invoices SET amount_paid = greatest(amount_paid - $2, 0), status = CASE WHEN amount_paid - $2 <= 0.005 THEN 'approved' ELSE 'partially_paid' END, updated_at = now() WHERE id = $1`,
          [p.invoiceId, p.amount],
        );
      } else if (['scheduled', 'processing'].includes(p.status)) {
        await tx.query(`UPDATE scm_payments SET status = 'cancelled', failure_reason = $2, updated_at = now() WHERE id = $1`, [paymentId, reason]);
      } else {
        throw new ConflictError('PAYMENT_STATE', `Payment ${p.number} is ${p.status}`);
      }
      await auditOf(tx, scope, 'payment', paymentId, 'reversed', { reason }, p.number);
    });
  }

  async payments(actor: Actor, workspaceId: string, query: { status?: string; vendorId?: string; page?: number; pageSize?: number }) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.invoices);
      if (!this.ctx.access.can(scope, S.capPayments, AccessLevel.READ) && !this.ctx.access.can(scope, S.invoices, AccessLevel.UPDATE)) {
        throw new AuthorizationError('SUPPLY_FORBIDDEN', 'You cannot view payments');
      }
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT p.id, p.number, p.invoice_id AS "invoiceId", i.number AS "invoiceNumber", i.vendor_invoice_no AS "vendorInvoiceNo", p.vendor_id AS "vendorId", v.name AS "vendorName",
                p.amount::float AS amount, p.currency, p.status, p.method, p.reference, p.paid_on::text AS "paidOn", p.scheduled_for::text AS "scheduledFor", p.provider,
                p.failure_reason AS "failureReason", p.created_at AS "createdAt", count(*) OVER()::int AS "totalCount"
           FROM scm_payments p JOIN scm_vendor_invoices i ON i.id = p.invoice_id JOIN scm_vendors v ON v.id = p.vendor_id
          WHERE p.workspace_id = $1 AND ($2::text IS NULL OR p.status = $2) AND ($3::uuid IS NULL OR p.vendor_id = $3)
          ORDER BY p.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [workspaceId, query.status ?? null, query.vendorId ?? null],
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  /** Background: payment-due reminders for approved invoices (3 days ahead and on overdue). */
  async invoiceDueTick(workspaceId: string): Promise<number> {
    return this.ctx.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string; number: string; dueDate: string; outstanding: number; currency: string; organizationId: string; overdue: boolean }>(
        `SELECT i.id, i.number, i.due_date::text AS "dueDate", (i.total - i.amount_paid)::float AS outstanding, i.currency, i.organization_id AS "organizationId",
                (i.due_date < CURRENT_DATE) AS overdue
           FROM scm_vendor_invoices i
          WHERE i.workspace_id = $1 AND i.status IN ('approved','partially_paid') AND i.due_date <= CURRENT_DATE + 3
            AND NOT EXISTS (SELECT 1 FROM scm_reminder_log r WHERE r.rule_key = 'invoice_due' AND r.entity_id = i.id
                              AND r.bucket = CASE WHEN i.due_date < CURRENT_DATE THEN 'overdue-' || to_char(CURRENT_DATE, 'IYYY-IW') ELSE 'due' END)`,
        [workspaceId],
      );
      if (rows.length === 0) return 0;
      const payers = await holdersOf(tx, workspaceId, S.capPayments, AccessLevel.WRITE);
      for (const r of rows) {
        await this.ctx.notifier.notifyMany(tx, payers, {
          workspaceId, kind: 'supply.invoice.due', title: `${r.number} ${r.overdue ? 'is overdue' : `is due ${r.dueDate}`}`, body: `${r.outstanding.toFixed(2)} ${r.currency} outstanding`,
          actionUrl: pageLink(r.organizationId, workspaceId, `invoices/${r.id}`), metadata: { invoiceId: r.id },
        });
        await tx.query(
          `INSERT INTO scm_reminder_log (id, workspace_id, rule_key, entity_id, bucket) VALUES ($1,$2,'invoice_due',$3,$4) ON CONFLICT DO NOTHING`,
          [randomUUID(), workspaceId, r.id, r.overdue ? `overdue-${isoWeek()}` : 'due'],
        );
      }
      return rows.length;
    });
  }
}

function isoWeek(): string {
  const d = new Date();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${target.getUTCFullYear()}-${String(week).padStart(2, '0')}`;
}
