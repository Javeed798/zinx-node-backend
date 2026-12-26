import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { Clock } from '../../common/clock.js';
import { User } from '../../entities/user.js';
import { AuthenticationError } from '../../errors/authentication-error.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { PasswordHasher } from '../../ports/password-hasher.port.js';
import type { UserRepository } from '../../repositories/user.repository.js';
import type { AuthenticatedResult, AuthService } from '../../services/auth.service.js';
import type { Actor } from '../../types/actor.js';
import { loadSettings } from '../access.js';
import { type AuditActor, audit, hashToken, json, pageFrom, paged, randomToken, SUPPLY_SLUGS } from '../common.js';
import { holdersOf, pageLink, type SupplyContext } from '../context.js';
import type { AttachmentService } from './attachment.service.js';
import type { LogisticsService, ShipmentActor, shipmentBody, shipmentEventBody, shipmentQuery } from './logistics.service.js';
import { type FinanceService, invoiceBody } from './finance.service.js';
import { type PurchaseOrderService, vendorPoActionBody } from './po.service.js';
import { type ProcurementService, quotationBody } from './procurement.service.js';
import type { SupplierQualityService, carResponseBody } from './supplier-quality.service.js';
import type { ReceivingService } from './receiving.service.js';
import { replaceVendorContacts, vendorBody, vendorDocumentBody, type VendorService } from './vendor.service.js';

const S = SUPPLY_SLUGS;
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export const registrationBody = vendorBody
  .pick({ name: true, legalName: true, registrationNo: true, taxId: true, website: true, industry: true, phone: true, addressLine1: true, addressLine2: true, city: true, state: true, postalCode: true, country: true, currency: true })
  .extend({
    email: z.string().trim().email().max(200),
    contactName: z.string().trim().min(1).max(200),
    contactTitle: optText(120),
    contactPhone: optText(40),
    categoryIds: z.array(z.string().uuid()).max(50).default([]),
  });

export const acceptInviteBody = z.object({
  token: z.string().min(16).max(200),
  name: z.string().trim().min(1).max(200).optional(),
  password: z.string().min(8).max(200),
});

export const portalProfileBody = vendorBody
  .pick({ legalName: true, registrationNo: true, taxId: true, website: true, industry: true, email: true, phone: true, addressLine1: true, addressLine2: true, city: true, state: true, postalCode: true, country: true, contacts: true })
  .extend({ bankDetails: vendorBody.shape.bankDetails.optional() })
  .partial();

export const portalQuoteBody = quotationBody.omit({ vendorId: true });
export const portalInvoiceBody = invoiceBody.omit({ vendorId: true, submit: true }).extend({ submit: z.boolean().default(true) });
export const portalInviteBody = z.object({ email: z.string().trim().email().max(200), name: z.string().trim().min(1).max(200), role: z.enum(['admin', 'sales', 'finance', 'logistics']).default('sales') });
export const portalDeclineBody = z.object({ reason: z.string().trim().min(3).max(1000) });

type Capability = 'profile' | 'documents' | 'rfqs' | 'orders' | 'orders.read' | 'returns' | 'invoices' | 'payments' | 'team' | 'quality';
const ROLE_CAPS: Record<string, readonly Capability[]> = {
  admin: ['profile', 'documents', 'rfqs', 'orders', 'orders.read', 'returns', 'invoices', 'payments', 'team', 'quality'],
  sales: ['documents', 'rfqs', 'orders', 'orders.read', 'quality'],
  finance: ['documents', 'orders.read', 'invoices', 'payments'],
  logistics: ['orders', 'orders.read', 'returns', 'quality'],
};
/** Commercial transactions need an approved vendor; onboarding vendors can only maintain their profile and documents. */
const NEEDS_ACTIVE = new Set<Capability>(['rfqs', 'orders', 'invoices']);

export type VendorContext = {
  vendorUserId: string;
  userId: string;
  vendorId: string;
  vendorName: string;
  vendorStatus: string;
  workspaceId: string;
  organizationId: string;
  role: string;
  audit: AuditActor;
};

type AuthDeps = { users: UserRepository; hasher: PasswordHasher; auth: AuthService; clock: Clock };

/**
 * Supplier portal. Vendor users sign in with ordinary core accounts that have no organization,
 * no roles and no workspace membership, so every internal route rejects them; access here is
 * resolved exclusively through `scm_vendor_users` and is always filtered by that vendor id.
 */
export class VendorPortalService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly authDeps: AuthDeps,
    private readonly vendors: VendorService,
    private readonly procurement: ProcurementService,
    private readonly pos: PurchaseOrderService,
    private readonly receiving: ReceivingService,
    private readonly finance: FinanceService,
    private readonly attachments: AttachmentService,
    private readonly logistics?: LogisticsService,
    private readonly quality?: SupplierQualityService,
  ) {}

  // ----------------------------------------------------------------- public
  async registrationInfo(key: string) {
    return this.ctx.sql.read(async (tx) => {
      const ws = await this.workspaceByKey(tx, key);
      const categories = await tx.query(
        `SELECT id, name FROM scm_categories WHERE workspace_id = $1 AND parent_id IS NULL AND deleted_at IS NULL AND is_active ORDER BY name`,
        [ws.workspaceId],
      );
      return { organizationName: ws.organizationName, workspaceName: ws.workspaceName, baseCurrency: ws.baseCurrency, categories };
    });
  }

  private async workspaceByKey(tx: SqlExecutor, key: string) {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new NotFoundError('Supplier registration');
    const rows = await tx.query<{ workspaceId: string; organizationId: string; organizationName: string; workspaceName: string; baseCurrency: string }>(
      `SELECT s.workspace_id AS "workspaceId", s.organization_id AS "organizationId", o.name AS "organizationName", w.name AS "workspaceName", s.base_currency AS "baseCurrency"
         FROM scm_settings s JOIN core_workspaces w ON w.id = s.workspace_id JOIN core_organizations o ON o.id = s.organization_id
        WHERE s.vendor_registration_key = $1 AND s.vendor_registration_open AND w.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM core_workspace_products p WHERE p.workspace_id = s.workspace_id AND p.product_key = 'scm')`,
      [key],
    );
    if (!rows[0]) throw new NotFoundError('Supplier registration');
    return rows[0];
  }

  /** Self-registration: creates a vendor pending verification and emails a set-password link. */
  async register(key: string, input: z.infer<typeof registrationBody>) {
    const result = await this.ctx.sql.run(async (tx) => {
      const ws = await this.workspaceByKey(tx, key);
      await this.assertNotInternal(tx, input.email);
      const dup = await tx.query(
        `SELECT 1 AS x FROM scm_vendor_users vu JOIN scm_vendors v ON v.id = vu.vendor_id
          WHERE vu.workspace_id = $1 AND lower(vu.email) = lower($2) AND v.deleted_at IS NULL AND v.status NOT IN ('rejected','offboarded')`,
        [ws.workspaceId, input.email],
      );
      if (dup.length > 0) throw new ConflictError('VENDOR_ALREADY_REGISTERED', 'This email is already registered as a supplier. Sign in or ask for a new invitation.');
      const { email, contactName, contactTitle, contactPhone, ...company } = input;
      const vendorId = await this.vendors.insertVendor(tx, ws.organizationId, ws.workspaceId, {
        ...company, email, bankDetails: {}, taxDetails: {}, categoryIds: input.categoryIds,
        contacts: [{ name: contactName, title: contactTitle ?? null, email, phone: contactPhone ?? null, isPrimary: true }],
      } as z.infer<typeof vendorBody>, 'portal', null);
      const token = randomToken();
      const vendorUserId = randomUUID();
      await tx.query(
        `INSERT INTO scm_vendor_users (id, workspace_id, vendor_id, email, name, role, status, invite_token_hash, invite_expires_at)
         VALUES ($1,$2,$3,$4,$5,'admin','invited',$6, now() + interval '7 days')`,
        [vendorUserId, ws.workspaceId, vendorId, email.toLowerCase(), contactName, hashToken(token)],
      );
      await audit(tx, { organizationId: ws.organizationId, workspaceId: ws.workspaceId, actor: { type: 'vendor', id: vendorUserId }, entity: 'vendor', entityId: vendorId, entityRef: input.name, action: 'self_registered', data: { email } });
      const managers = await holdersOf(tx, ws.workspaceId, S.vendors, 500);
      await this.ctx.notifier.notifyMany(tx, managers, {
        workspaceId: ws.workspaceId, kind: 'supply.vendor.registered', title: `New supplier registration: ${input.name}`, body: `${contactName} <${email}>`,
        actionUrl: pageLink(ws.organizationId, ws.workspaceId, `vendors/${vendorId}`), metadata: { vendorId },
      });
      this.ctx.emit(ws.workspaceId, 'scm.vendor.registered', { vendorId, name: input.name });
      return { vendorId, token, organizationName: ws.organizationName };
    });
    const link = `${this.ctx.frontendUrl.replace(/\/$/, '')}/vendor/accept?token=${result.token}`;
    try {
      await this.ctx.mailer.send({
        to: input.email,
        subject: `Confirm your supplier registration with ${result.organizationName}`,
        text: `Hello ${input.contactName},\n\nThanks for registering ${input.name}. Set your password to finish onboarding and upload your documents:\n${link}\n\nThe link expires in 7 days.`,
        html: `<p>Hello ${escapeHtml(input.contactName)},</p><p>Thanks for registering ${escapeHtml(input.name)}. Set your password to finish onboarding and upload your documents:</p><p><a href="${link}">${link}</a></p><p>The link expires in 7 days.</p>`,
      });
    } catch (error) {
      this.ctx.logger.warn({ err: error, vendorId: result.vendorId }, 'vendor registration email failed');
    }
    return { vendorId: result.vendorId, emailSent: true };
  }

  private async assertNotInternal(tx: SqlExecutor, email: string) {
    const internal = await tx.query(
      `SELECT 1 AS x FROM core_users u WHERE lower(u.email) = lower($1) AND u.deleted_at IS NULL
          AND (u.organization_id IS NOT NULL OR u.is_platform_owner OR EXISTS (SELECT 1 FROM core_members m WHERE m.user_id = u.id AND m.deleted_at IS NULL))`,
      [email],
    );
    if (internal.length > 0) throw new ConflictError('EMAIL_IS_INTERNAL', 'That email belongs to an internal account; suppliers need a separate login');
  }

  async invitePreview(token: string) {
    return this.ctx.sql.read(async (tx) => {
      const row = await this.inviteByToken(tx, token);
      const existing = await tx.query(`SELECT 1 AS x FROM core_users WHERE lower(email) = lower($1) AND deleted_at IS NULL`, [row.email]);
      return { email: row.email, name: row.name, vendorName: row.vendorName, organizationName: row.organizationName, hasAccount: existing.length > 0 };
    });
  }

  private async inviteByToken(tx: SqlExecutor, token: string, lock = false) {
    const rows = await tx.query<{ id: string; email: string; name: string; vendorId: string; vendorName: string; workspaceId: string; organizationId: string; organizationName: string; expired: boolean }>(
      `SELECT vu.id, vu.email, vu.name, vu.vendor_id AS "vendorId", v.name AS "vendorName", vu.workspace_id AS "workspaceId", v.organization_id AS "organizationId",
              o.name AS "organizationName", (vu.invite_expires_at < now()) AS expired
         FROM scm_vendor_users vu JOIN scm_vendors v ON v.id = vu.vendor_id JOIN core_organizations o ON o.id = v.organization_id
        WHERE vu.invite_token_hash = $1 AND vu.status = 'invited' AND v.deleted_at IS NULL AND v.status NOT IN ('blacklisted','offboarded')
        ${lock ? 'FOR UPDATE OF vu' : ''}`,
      [hashToken(token)],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Invitation');
    if (row.expired) throw new ConflictError('INVITE_EXPIRED', 'This invitation has expired. Ask for a new one.');
    return row;
  }

  /** Creates (or, for an existing supplier-only account, links) the core login and opens a session. */
  async acceptInvite(input: z.infer<typeof acceptInviteBody>, meta: { userAgent?: string; ip?: string }): Promise<AuthenticatedResult> {
    const { users, hasher, auth, clock } = this.authDeps;
    const invite = await this.ctx.sql.read((tx) => this.inviteByToken(tx, input.token));
    await this.ctx.sql.read((tx) => this.assertNotInternal(tx, invite.email));
    let user = await users.findByEmail(User.assertEmail(invite.email));
    if (user) {
      const ok = await hasher.verify(user.passwordHash, input.password);
      if (!ok) throw new AuthenticationError('INVALID_CREDENTIALS', 'You already have a supplier login; enter its password to link this company');
    } else {
      User.assertPassword(input.password);
      const [first, ...rest] = (input.name ?? invite.name).trim().split(/\s+/);
      user = User.register({ email: invite.email, passwordHash: await hasher.hash(input.password), firstName: first || 'Supplier', lastName: rest.join(' ') || 'User' }, clock);
      user.markEmailVerified(clock);
      await users.save(user);
    }
    const userId = user.id;
    await this.ctx.sql.run(async (tx) => {
      const row = await this.inviteByToken(tx, input.token, true);
      await tx.query(
        `UPDATE scm_vendor_users SET user_id = $2, status = 'active', name = coalesce($3, name), invite_token_hash = NULL, invite_expires_at = NULL, last_seen_at = now(), updated_at = now() WHERE id = $1`,
        [row.id, userId, input.name ?? null],
      );
      await audit(tx, { organizationId: row.organizationId, workspaceId: row.workspaceId, actor: { type: 'vendor', id: row.id }, entity: 'vendor_user', entityId: row.id, entityRef: row.email, action: 'accepted', data: { vendorId: row.vendorId } });
    });
    return auth.issueSessionForUser(user, meta);
  }

  // ---------------------------------------------------------- authenticated
  async accounts(actor: Actor) {
    return this.ctx.sql.read((tx) =>
      tx.query(
        `SELECT vu.id AS "vendorUserId", vu.vendor_id AS "vendorId", v.name AS "vendorName", v.status AS "vendorStatus", vu.role, vu.workspace_id AS "workspaceId",
                o.name AS "organizationName", v.code AS "vendorCode"
           FROM scm_vendor_users vu JOIN scm_vendors v ON v.id = vu.vendor_id JOIN core_organizations o ON o.id = v.organization_id
          WHERE vu.user_id = $1 AND vu.status = 'active' AND v.deleted_at IS NULL AND v.status NOT IN ('blacklisted','offboarded')
          ORDER BY o.name, v.name`,
        [actor.userId],
      ),
    );
  }

  async resolve(tx: SqlExecutor, actor: Actor, vendorId: string, need: Capability): Promise<VendorContext> {
    const rows = await tx.query<Omit<VendorContext, 'audit' | 'userId'>>(
      `SELECT vu.id AS "vendorUserId", vu.vendor_id AS "vendorId", v.name AS "vendorName", v.status AS "vendorStatus", vu.workspace_id AS "workspaceId",
              v.organization_id AS "organizationId", vu.role
         FROM scm_vendor_users vu JOIN scm_vendors v ON v.id = vu.vendor_id
        WHERE vu.user_id = $1 AND vu.vendor_id = $2 AND vu.status = 'active' AND v.deleted_at IS NULL AND v.status NOT IN ('blacklisted','offboarded')`,
      [actor.userId, vendorId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Supplier account', vendorId);
    const caps = ROLE_CAPS[row.role] ?? [];
    if (!caps.includes(need)) throw new AuthorizationError('VENDOR_ROLE', 'Your supplier role does not allow this');
    if (NEEDS_ACTIVE.has(need) && row.vendorStatus !== 'active') {
      throw new AuthorizationError('VENDOR_NOT_ACTIVE', row.vendorStatus === 'suspended' ? 'Your supplier account is suspended' : 'Your company has not been approved yet');
    }
    return { ...row, userId: actor.userId, audit: { type: 'vendor', id: row.vendorUserId } };
  }

  private read<T>(actor: Actor, vendorId: string, need: Capability, fn: (tx: SqlExecutor, v: VendorContext) => Promise<T>) {
    return this.ctx.sql.read(async (tx) => fn(tx, await this.resolve(tx, actor, vendorId, need)));
  }

  private write<T>(actor: Actor, vendorId: string, need: Capability, fn: (tx: SqlExecutor, v: VendorContext) => Promise<T>) {
    return this.ctx.sql.run(async (tx) => {
      const v = await this.resolve(tx, actor, vendorId, need);
      await tx.query(`UPDATE scm_vendor_users SET last_seen_at = now() WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '5 minutes')`, [v.vendorUserId]);
      return fn(tx, v);
    });
  }

  async dashboard(actor: Actor, vendorId: string) {
    return this.read(actor, vendorId, 'orders.read', async (tx, v) => {
      const rows = await tx.query<Record<string, number>>(
        `SELECT (SELECT count(*) FROM scm_rfq_vendors x JOIN scm_rfqs r ON r.id = x.rfq_id WHERE x.vendor_id = $1 AND r.status = 'sent' AND r.deadline_at > now() AND x.status <> 'responded' AND x.status <> 'declined')::int AS "openRfqs",
                (SELECT count(*) FROM scm_purchase_orders WHERE vendor_id = $1 AND status = 'sent' AND deleted_at IS NULL)::int AS "awaitingConfirmation",
                (SELECT count(*) FROM scm_purchase_orders WHERE vendor_id = $1 AND status IN ('confirmed','partially_received') AND deleted_at IS NULL)::int AS "openOrders",
                (SELECT count(*) FROM scm_vendor_invoices WHERE vendor_id = $1 AND status IN ('submitted','exception','pending_approval','on_hold'))::int AS "invoicesInReview",
                (SELECT coalesce(sum(total - amount_paid), 0) FROM scm_vendor_invoices WHERE vendor_id = $1 AND kind = 'invoice' AND status IN ('approved','partially_paid'))::float AS "awaitingPayment",
                (SELECT count(*) FROM scm_purchase_returns WHERE vendor_id = $1 AND status IN ('approved','dispatched'))::int AS "openReturns",
                (SELECT count(*) FROM scm_vendor_documents WHERE vendor_id = $1 AND status = 'expired')::int AS "expiredDocuments",
                (SELECT count(*) FROM scm_supplier_cars WHERE vendor_id = $1 AND status = 'open')::int AS "openCorrectiveActions"`,
        [v.vendorId],
      );
      const score = await tx.query(
        `SELECT on_time_rate::float AS "onTimeRate", fulfillment_rate::float AS "fulfillmentRate", quality_rate::float AS "qualityRate", overall::float AS overall
           FROM scm_vendor_scores WHERE vendor_id = $1 ORDER BY computed_at DESC LIMIT 1`,
        [v.vendorId],
      );
      const caps = new Set(ROLE_CAPS[v.role] ?? []);
      const counts = { ...(rows[0] ?? {}) };
      if (!caps.has('invoices')) delete counts.invoicesInReview;
      if (!caps.has('payments')) delete counts.awaitingPayment;
      if (!caps.has('rfqs')) delete counts.openRfqs;
      if (!caps.has('returns')) delete counts.openReturns;
      if (!caps.has('quality')) delete counts.openCorrectiveActions;
      const list = <T extends Record<string, unknown> = Record<string, unknown>>(ok: boolean, sql: string) => (ok ? tx.query<T>(sql, [v.vendorId]) : Promise.resolve([] as T[]));
      const [rfqs, toConfirm, deliveries, stuck, papers, nextPay, paid, trend] = await Promise.all([
        list(caps.has('rfqs'),
          `SELECT r.id, r.number, r.title, r.deadline_at AS "deadlineAt", x.viewed_at IS NOT NULL AS viewed FROM scm_rfq_vendors x JOIN scm_rfqs r ON r.id = x.rfq_id
            WHERE x.vendor_id = $1 AND r.status = 'sent' AND r.deadline_at > now() AND x.status NOT IN ('responded','declined') ORDER BY r.deadline_at LIMIT 5`),
        list(true,
          `SELECT id, number, total::float AS total, currency, coalesce(sent_at, created_at) AS "sentAt", expected_delivery_date::text AS "deliverBy" FROM scm_purchase_orders
            WHERE vendor_id = $1 AND status = 'sent' AND deleted_at IS NULL ORDER BY coalesce(sent_at, created_at) LIMIT 5`),
        list(true,
          `SELECT po.id, po.number, po.expected_delivery_date::text AS "deliverBy", w.name AS "deliverTo",
                  (SELECT coalesce(sum(l.received_qty), 0) / nullif(sum(l.quantity), 0) * 100 FROM scm_po_lines l WHERE l.po_id = po.id)::float AS "receivedPct"
             FROM scm_purchase_orders po LEFT JOIN scm_warehouses w ON w.id = po.delivery_warehouse_id
            WHERE po.vendor_id = $1 AND po.status IN ('confirmed','partially_received') AND po.deleted_at IS NULL AND po.expected_delivery_date IS NOT NULL
              AND po.expected_delivery_date <= CURRENT_DATE + 14 ORDER BY po.expected_delivery_date LIMIT 6`),
        list(caps.has('invoices'),
          `SELECT id, number, vendor_invoice_no AS "vendorInvoiceNo", total::float AS total, currency, status, hold_reason AS "holdReason", match_status AS "matchStatus"
             FROM scm_vendor_invoices WHERE vendor_id = $1 AND status IN ('exception','on_hold','rejected') AND updated_at > now() - interval '60 days'
            ORDER BY updated_at DESC LIMIT 5`),
        list(caps.has('documents'),
          `SELECT id, title, doc_type AS "docType", expires_on::text AS "expiresOn", status FROM scm_vendor_documents
            WHERE vendor_id = $1 AND status IN ('submitted','verified','expired') AND expires_on IS NOT NULL AND expires_on <= CURRENT_DATE + 30
            ORDER BY expires_on LIMIT 5`),
        list(caps.has('payments'),
          `SELECT min(due_date)::text AS "dueDate", sum(total - amount_paid)::float AS amount, max(currency) AS currency FROM scm_vendor_invoices
            WHERE vendor_id = $1 AND kind = 'invoice' AND status IN ('approved','partially_paid') AND due_date = (
              SELECT min(due_date) FROM scm_vendor_invoices WHERE vendor_id = $1 AND kind = 'invoice' AND status IN ('approved','partially_paid'))`),
        list(caps.has('payments'),
          `SELECT coalesce(sum(amount), 0)::float AS amount, count(*)::int AS count FROM scm_payments WHERE vendor_id = $1 AND status = 'paid' AND paid_on >= CURRENT_DATE - 90`),
        tx.query(`SELECT period_end::text AS period, overall::float AS overall FROM scm_vendor_scores WHERE vendor_id = $1 AND overall IS NOT NULL ORDER BY period_end DESC LIMIT 6`, [v.vendorId]),
      ]);
      return {
        vendor: { id: v.vendorId, name: v.vendorName, status: v.vendorStatus, role: v.role },
        counts,
        score: score[0] ?? null,
        rfqs, toConfirm, deliveries, stuckInvoices: stuck, documents: papers,
        nextPayment: (nextPay[0] as { dueDate: string | null } | undefined)?.dueDate ? nextPay[0] : null,
        paidLast90: caps.has('payments') ? (paid[0] ?? null) : null,
        scoreTrend: [...trend].reverse(),
      };
    });
  }

  // ---- profile & onboarding
  async profile(actor: Actor, vendorId: string) {
    return this.read(actor, vendorId, 'documents', async (tx, v) => {
      const rows = await tx.query<Record<string, unknown> & { bankDetails: Record<string, unknown> | null }>(
        `SELECT id, code, name, legal_name AS "legalName", registration_no AS "registrationNo", tax_id AS "taxId", website, industry, email, phone,
                address_line1 AS "addressLine1", address_line2 AS "addressLine2", city, state, postal_code AS "postalCode", country, currency,
                payment_terms AS "paymentTerms", status, status_reason AS "statusReason", bank_details AS "bankDetails"
           FROM scm_vendors WHERE id = $1`,
        [v.vendorId],
      );
      const vendor = rows[0]!;
      const [contacts, documents, team] = await Promise.all([
        tx.query(`SELECT id, name, title, email, phone, is_primary AS "isPrimary" FROM scm_vendor_contacts WHERE vendor_id = $1 ORDER BY is_primary DESC, name`, [v.vendorId]),
        tx.query(
          `SELECT id, doc_type AS "docType", title, number, issued_on::text AS "issuedOn", expires_on::text AS "expiresOn", status, note, attachment_id AS "attachmentId", created_at AS "createdAt"
             FROM scm_vendor_documents WHERE vendor_id = $1 ORDER BY created_at DESC`,
          [v.vendorId],
        ),
        v.role === 'admin'
          ? tx.query(`SELECT id, email, name, role, status, last_seen_at AS "lastSeenAt" FROM scm_vendor_users WHERE vendor_id = $1 ORDER BY name`, [v.vendorId])
          : Promise.resolve([]),
      ]);
      const bank = vendor.bankDetails ?? {};
      const masked = Object.fromEntries(Object.entries(bank).map(([k, val]) => [k, ['accountNumber', 'iban'].includes(k) && typeof val === 'string' && val.length > 4 ? `•••• ${val.slice(-4)}` : val]));
      return { ...vendor, bankDetails: masked, contacts, documents, team, role: v.role };
    });
  }

  async updateProfile(actor: Actor, vendorId: string, input: z.infer<typeof portalProfileBody>) {
    return this.write(actor, vendorId, 'profile', async (tx, v) => {
      const map: Record<string, string> = {
        legalName: 'legal_name', registrationNo: 'registration_no', taxId: 'tax_id', website: 'website', industry: 'industry', email: 'email', phone: 'phone',
        addressLine1: 'address_line1', addressLine2: 'address_line2', city: 'city', state: 'state', postalCode: 'postal_code', country: 'country',
      };
      const values: unknown[] = [v.vendorId];
      const sets: string[] = [];
      for (const [k, col] of Object.entries(map)) {
        const val = (input as Record<string, unknown>)[k];
        if (val === undefined) continue;
        values.push(val);
        sets.push(`${col} = $${values.length}`);
      }
      let reapproval = false;
      if (input.bankDetails !== undefined) {
        const cur = await tx.query<{ bank: Record<string, unknown> | null }>(`SELECT bank_details AS bank FROM scm_vendors WHERE id = $1 FOR UPDATE`, [v.vendorId]);
        if (JSON.stringify(cur[0]?.bank ?? {}) !== JSON.stringify(input.bankDetails)) {
          values.push(json(input.bankDetails));
          sets.push(`bank_details = $${values.length}`);
          reapproval = v.vendorStatus === 'active';
        }
      }
      if (input.taxId) {
        const dup = await tx.query(`SELECT 1 AS x FROM scm_vendors WHERE workspace_id = $1 AND lower(tax_id) = lower($2) AND id <> $3 AND deleted_at IS NULL`, [v.workspaceId, input.taxId, v.vendorId]);
        if (dup.length > 0) throw new ConflictError('VENDOR_DUPLICATE', 'Another supplier already uses that tax id');
      }
      if (sets.length > 0) await tx.query(`UPDATE scm_vendors SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, values);
      if (input.contacts) await replaceVendorContacts(tx, v.workspaceId, v.vendorId, input.contacts);
      await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'vendor', entityId: v.vendorId, entityRef: v.vendorName, action: 'portal_profile_updated', data: { fields: Object.keys(input), bankChanged: reapproval } });
      if (reapproval) {
        // Bank changes by the supplier always go back through approval before new payments (payment-fraud control).
        await this.vendors.submitTx(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, userId: v.userId, selfEmployeeId: null }, v.vendorId, 'Bank details changed by supplier');
      }
      return { id: v.vendorId, reapprovalRequired: reapproval };
    });
  }

  async addDocument(actor: Actor, vendorId: string, input: z.infer<typeof vendorDocumentBody>, file: Express.Multer.File | undefined) {
    const v0 = await this.ctx.sql.read((tx) => this.resolve(tx, actor, vendorId, 'documents'));
    const saved = file ? await this.ctx.files.save(v0.workspaceId, file) : null;
    try {
      return await this.write(actor, vendorId, 'documents', async (tx, v) => {
        const attachmentId = saved ? await this.attachments.insertTx(tx, v.workspaceId, 'vendor', v.vendorId, 'certificate', saved, v.userId, 'vendor') : input.attachmentId ?? null;
        if (attachmentId && !saved) {
          const own = await tx.query(`SELECT 1 AS x FROM scm_attachments WHERE id = $1 AND entity = 'vendor' AND entity_id = $2 AND deleted_at IS NULL`, [attachmentId, v.vendorId]);
          if (own.length === 0) throw new ValidationError({ attachmentId: 'Unknown file' });
        }
        const doc = await this.vendors.addDocumentTx(tx, v.workspaceId, v.vendorId, { ...input, attachmentId }, async () => {
          await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'vendor_document', entityId: v.vendorId, action: 'portal_uploaded', data: { title: input.title, docType: input.docType } });
        });
        const managers = await holdersOf(tx, v.workspaceId, S.vendors, 500);
        await this.ctx.notifier.notifyMany(tx, managers, {
          workspaceId: v.workspaceId, kind: 'supply.vendor.document', title: `${v.vendorName} uploaded ${input.title}`, body: 'Review and verify the document',
          actionUrl: pageLink(v.organizationId, v.workspaceId, `vendors/${v.vendorId}`), metadata: { vendorId: v.vendorId, documentId: doc.id },
        });
        return doc;
      });
    } catch (error) {
      if (saved) await this.ctx.files.remove(saved.storageKey).catch(() => undefined);
      throw error;
    }
  }

  async submitOnboarding(actor: Actor, vendorId: string) {
    return this.write(actor, vendorId, 'profile', async (tx, v) => {
      if (!['draft', 'pending_verification', 'rejected'].includes(v.vendorStatus)) throw new ConflictError('VENDOR_STATE', 'Your company is already submitted');
      const docs = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_vendor_documents WHERE vendor_id = $1 AND status IN ('submitted','verified')`, [v.vendorId]);
      if ((docs[0]?.n ?? 0) === 0) throw new ValidationError({ documents: 'Upload at least one registration or tax document first' });
      return this.vendors.submitTx(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, userId: v.userId, selfEmployeeId: null }, v.vendorId, 'Submitted by supplier');
    });
  }

  async downloadAttachment(actor: Actor, vendorId: string, attachmentId: string) {
    const row = await this.read(actor, vendorId, 'documents', async (tx, v) => {
      // Suppliers may only fetch their own uploads or files attached to their own documents.
      const rows = await tx.query<{ storageKey: string; mimeType: string; fileName: string }>(
        `SELECT a.storage_key AS "storageKey", a.mime_type AS "mimeType", a.file_name AS "fileName" FROM scm_attachments a
          WHERE a.id = $1 AND a.workspace_id = $2 AND a.deleted_at IS NULL AND (
                (a.entity = 'vendor' AND a.entity_id = $3)
             OR (a.entity = 'invoice' AND EXISTS (SELECT 1 FROM scm_vendor_invoices i WHERE i.id = a.entity_id AND i.vendor_id = $3))
             OR (a.entity = 'quotation' AND EXISTS (SELECT 1 FROM scm_quotations q WHERE q.id = a.entity_id AND q.vendor_id = $3)))`,
        [attachmentId, v.workspaceId, v.vendorId],
      );
      if (!rows[0]) throw new NotFoundError('File', attachmentId);
      return rows[0];
    });
    return this.attachments.openRow(row);
  }

  // ---- team
  async inviteColleague(actor: Actor, vendorId: string, input: z.infer<typeof portalInviteBody>) {
    const result = await this.write(actor, vendorId, 'team', async (tx, v) => {
      await this.assertNotInternal(tx, input.email);
      const existing = await tx.query<{ id: string; status: string }>(`SELECT id, status FROM scm_vendor_users WHERE vendor_id = $1 AND lower(email) = lower($2)`, [v.vendorId, input.email]);
      if (existing[0]?.status === 'active') throw new ConflictError('VENDOR_USER_ACTIVE', 'This person already has portal access');
      const token = randomToken();
      const id = existing[0]?.id ?? randomUUID();
      if (existing[0]) {
        await tx.query(`UPDATE scm_vendor_users SET name = $2, role = $3, status = 'invited', invite_token_hash = $4, invite_expires_at = now() + interval '7 days', updated_at = now() WHERE id = $1`,
          [id, input.name, input.role, hashToken(token)]);
      } else {
        await tx.query(
          `INSERT INTO scm_vendor_users (id, workspace_id, vendor_id, email, name, role, status, invite_token_hash, invite_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'invited',$7, now() + interval '7 days')`,
          [id, v.workspaceId, v.vendorId, input.email.toLowerCase(), input.name, input.role, hashToken(token)],
        );
      }
      await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'vendor_user', entityId: id, entityRef: input.email, action: 'invited', data: { role: input.role } });
      return { id, token, vendorName: v.vendorName };
    });
    const link = `${this.ctx.frontendUrl.replace(/\/$/, '')}/vendor/accept?token=${result.token}`;
    try {
      await this.ctx.mailer.send({
        to: input.email,
        subject: `You're invited to the ${result.vendorName} supplier portal`,
        text: `Hello ${input.name},\n\nYou've been added to the ${result.vendorName} supplier portal. Set your password here:\n${link}\n\nThe link expires in 7 days.`,
      });
    } catch (error) {
      this.ctx.logger.warn({ err: error, vendorId }, 'vendor colleague invite email failed');
    }
    return { id: result.id };
  }

  async disableColleague(actor: Actor, vendorId: string, vendorUserId: string) {
    return this.write(actor, vendorId, 'team', async (tx, v) => {
      if (vendorUserId === v.vendorUserId) throw new ValidationError({ vendorUserId: 'You cannot remove yourself' });
      const rows = await tx.query(`UPDATE scm_vendor_users SET status = 'disabled', invite_token_hash = NULL, updated_at = now() WHERE id = $1 AND vendor_id = $2 RETURNING id`, [vendorUserId, v.vendorId]);
      if (rows.length === 0) throw new NotFoundError('Portal user', vendorUserId);
      await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'vendor_user', entityId: vendorUserId, action: 'disabled', data: {} });
    });
  }

  // ---- RFQs & quotations
  async rfqs(actor: Actor, vendorId: string, query: { page?: number; pageSize?: number; open?: boolean }) {
    return this.read(actor, vendorId, 'rfqs', async (tx, v) => {
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT r.id, r.number, r.title, r.status, r.deadline_at AS "deadlineAt", r.currency, r.delivery_required_by::text AS "deliveryRequiredBy",
                x.status AS "invitationStatus", x.responded_at AS "respondedAt", q.id AS "quotationId", q.status AS "quotationStatus", q.total::float AS "quotedTotal",
                (r.status = 'sent' AND r.deadline_at > now()) AS "isOpen", count(*) OVER()::int AS "totalCount"
           FROM scm_rfq_vendors x JOIN scm_rfqs r ON r.id = x.rfq_id
           LEFT JOIN scm_quotations q ON q.rfq_id = r.id AND q.vendor_id = x.vendor_id AND q.status <> 'withdrawn'
          WHERE x.vendor_id = $1 AND r.status <> 'draft' ${query.open ? `AND r.status = 'sent' AND r.deadline_at > now()` : ''}
          ORDER BY r.deadline_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [v.vendorId],
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async rfq(actor: Actor, vendorId: string, rfqId: string) {
    return this.write(actor, vendorId, 'rfqs', async (tx, v) => {
      const detail = await this.procurement.rfqDetail(tx, v.workspaceId, rfqId, v.vendorId);
      if ((detail as { status?: string }).status === 'draft') throw new NotFoundError('RFQ', rfqId);
      await tx.query(`UPDATE scm_rfq_vendors SET status = 'viewed', viewed_at = coalesce(viewed_at, now()) WHERE rfq_id = $1 AND vendor_id = $2 AND status = 'invited'`, [rfqId, v.vendorId]);
      return detail;
    });
  }

  async submitQuote(actor: Actor, vendorId: string, rfqId: string, input: z.infer<typeof portalQuoteBody>) {
    return this.write(actor, vendorId, 'rfqs', async (tx, v) => {
      const result = await this.procurement.saveQuotationTx(tx, v.workspaceId, rfqId, { ...input, vendorId: v.vendorId }, 'portal', v.userId);
      await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'rfq', entityId: rfqId, action: 'quotation_submitted', data: { vendorId: v.vendorId } });
      return result;
    });
  }

  async declineRfq(actor: Actor, vendorId: string, rfqId: string, reason: string) {
    return this.write(actor, vendorId, 'rfqs', async (tx, v) => {
      const rows = await tx.query(
        `UPDATE scm_rfq_vendors x SET status = 'declined', decline_reason = $3, responded_at = now() FROM scm_rfqs r
          WHERE x.rfq_id = $1 AND x.vendor_id = $2 AND r.id = x.rfq_id AND r.status = 'sent' AND x.status <> 'responded' RETURNING x.id`,
        [rfqId, v.vendorId, reason],
      );
      if (rows.length === 0) throw new ConflictError('RFQ_STATE', 'This RFQ can no longer be declined');
      await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'rfq', entityId: rfqId, action: 'declined', data: { reason } });
    });
  }

  // ---- purchase orders
  async orders(actor: Actor, vendorId: string, query: { status?: string; page?: number; pageSize?: number }) {
    return this.read(actor, vendorId, 'orders.read', async (tx, v) => {
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT p.id, p.number, p.revision, p.status, p.order_date::text AS "orderDate", p.expected_delivery_date::text AS "expectedDeliveryDate", p.currency,
                p.total::float AS total, p.sent_at AS "sentAt", p.confirmed_at AS "confirmedAt",
                coalesce((SELECT round(100 * sum(l.received_qty) / nullif(sum(l.quantity), 0), 1) FROM scm_po_lines l WHERE l.po_id = p.id), 0)::float AS "receivedPct",
                count(*) OVER()::int AS "totalCount"
           FROM scm_purchase_orders p
          WHERE p.vendor_id = $1 AND p.deleted_at IS NULL AND p.status NOT IN ('draft','pending_approval','approved','rejected')
            AND ($2::text IS NULL OR p.status = $2)
          ORDER BY p.order_date DESC, p.number DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [v.vendorId, query.status ?? null],
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async order(actor: Actor, vendorId: string, poId: string) {
    return this.read(actor, vendorId, 'orders.read', (tx, v) => this.pos.detail(tx, v.workspaceId, poId, v.vendorId));
  }

  async orderPdf(actor: Actor, vendorId: string, poId: string): Promise<Buffer> {
    return this.read(actor, vendorId, 'orders.read', async (tx, v) => {
      await this.pos.detail(tx, v.workspaceId, poId, v.vendorId);
      return this.pos.pdfTx(tx, v.workspaceId, poId);
    });
  }

  async orderAction(actor: Actor, vendorId: string, poId: string, input: z.infer<typeof vendorPoActionBody>) {
    return this.write(actor, vendorId, input.action === 'viewed' ? 'orders.read' : 'orders', (tx, v) =>
      this.pos.vendorActionTx(tx, v.workspaceId, v.vendorId, v.vendorUserId, poId, input));
  }

  // ---- advance shipping notices
  private shipping(): LogisticsService {
    if (!this.logistics) throw new NotFoundError('Shipping notices');
    return this.logistics;
  }

  private async shipper(tx: SqlExecutor, v: VendorContext): Promise<ShipmentActor> {
    const settings = await loadSettings(tx, v.workspaceId);
    return {
      organizationId: v.organizationId, workspaceId: v.workspaceId, audit: v.audit, userId: v.userId, vendorUserId: v.vendorUserId,
      vendorId: v.vendorId, source: 'portal', qtyTolerancePct: settings.qtyTolerancePct, prefixes: settings.prefixes,
    };
  }

  async shipments(actor: Actor, vendorId: string, query: z.infer<typeof shipmentQuery>) {
    return this.read(actor, vendorId, 'orders.read', (tx, v) => this.shipping().listTx(tx, v.workspaceId, v.vendorId, query));
  }

  async shipment(actor: Actor, vendorId: string, id: string) {
    return this.read(actor, vendorId, 'orders.read', (tx, v) => this.shipping().detailTx(tx, v.workspaceId, id, v.vendorId));
  }

  async shippable(actor: Actor, vendorId: string, poId: string) {
    return this.read(actor, vendorId, 'orders.read', (tx, v) => this.shipping().shippableTx(tx, v.workspaceId, poId, v.vendorId));
  }

  async createShipment(actor: Actor, vendorId: string, input: z.infer<typeof shipmentBody>) {
    return this.write(actor, vendorId, 'orders', async (tx, v) => this.shipping().createTx(tx, await this.shipper(tx, v), input));
  }

  async shipmentEvent(actor: Actor, vendorId: string, id: string, input: z.infer<typeof shipmentEventBody>) {
    return this.write(actor, vendorId, 'orders', async (tx, v) => this.shipping().eventTx(tx, await this.shipper(tx, v), id, input));
  }

  async cancelShipment(actor: Actor, vendorId: string, id: string, reason: string) {
    return this.write(actor, vendorId, 'orders', async (tx, v) => this.shipping().cancelTx(tx, await this.shipper(tx, v), id, reason));
  }

  // ---- returns
  async returns(actor: Actor, vendorId: string) {
    return this.read(actor, vendorId, 'returns', (tx, v) =>
      tx.query(
        `SELECT r.id, r.number, r.status, r.reason, r.resolution, po.number AS "poNumber", r.total::float AS total, r.dispatched_at AS "dispatchedAt",
                r.carrier, r.tracking_no AS "trackingNo", r.credit_note_no AS "creditNoteNo", r.created_at AS "createdAt"
           FROM scm_purchase_returns r LEFT JOIN scm_purchase_orders po ON po.id = r.po_id
          WHERE r.vendor_id = $1 AND r.status NOT IN ('draft','pending_approval','rejected') ORDER BY r.created_at DESC LIMIT 200`,
        [v.vendorId],
      ));
  }

  async returnNote(actor: Actor, vendorId: string, returnId: string) {
    return this.read(actor, vendorId, 'returns', async (tx, v) => {
      const detail = await this.receiving.returnDetail(tx, v.workspaceId, returnId, v.vendorId);
      if (['draft', 'pending_approval', 'rejected'].includes(String((detail as { status?: string }).status))) throw new NotFoundError('Return', returnId);
      return detail;
    });
  }

  // ---- corrective action requests
  private qualityService(): SupplierQualityService {
    if (!this.quality) throw new NotFoundError('Corrective action request', 'portal');
    return this.quality;
  }

  async correctiveActions(actor: Actor, vendorId: string) {
    return this.read(actor, vendorId, 'quality', (tx, v) => this.qualityService().portalCars(tx, v.workspaceId, v.vendorId));
  }

  async scorecard(actor: Actor, vendorId: string, days: number) {
    return this.read(actor, vendorId, 'quality', (tx, v) => this.qualityService().portalScorecard(tx, v.workspaceId, v.vendorId, days));
  }

  async correctiveAction(actor: Actor, vendorId: string, id: string) {
    return this.read(actor, vendorId, 'quality', (tx, v) => this.qualityService().portalCar(tx, v.workspaceId, v.vendorId, id));
  }

  async respondCorrectiveAction(actor: Actor, vendorId: string, id: string, body: z.infer<typeof carResponseBody>) {
    return this.write(actor, vendorId, 'quality', (tx, v) => this.qualityService().portalRespond(tx, v, id, body));
  }

  // ---- invoices & payments
  async invoices(actor: Actor, vendorId: string, query: { status?: string; page?: number; pageSize?: number }) {
    return this.read(actor, vendorId, 'invoices', async (tx, v) => {
      const page = pageFrom(query);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT i.id, i.number, i.vendor_invoice_no AS "vendorInvoiceNo", i.kind, po.number AS "poNumber", i.invoice_date::text AS "invoiceDate", i.due_date::text AS "dueDate",
                i.currency, i.total::float AS total, i.amount_paid::float AS "amountPaid",
                CASE WHEN i.status IN ('exception','submitted') THEN 'in_review' ELSE i.status END AS status,
                CASE WHEN i.status IN ('rejected','draft') THEN i.hold_reason END AS "rejectionReason", i.created_at AS "createdAt", count(*) OVER()::int AS "totalCount"
           FROM scm_vendor_invoices i LEFT JOIN scm_purchase_orders po ON po.id = i.po_id
          WHERE i.vendor_id = $1 AND i.status <> 'cancelled' AND ($2::text IS NULL OR i.status = $2)
          ORDER BY i.created_at DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        [v.vendorId, query.status ?? null],
      );
      return paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page);
    });
  }

  async invoice(actor: Actor, vendorId: string, invoiceId: string) {
    return this.read(actor, vendorId, 'invoices', async (tx, v) => {
      const inv = (await this.finance.invoiceDetail(tx, v.workspaceId, invoiceId, v.vendorId)) as Record<string, unknown>;
      // Internal match diagnostics, duplicate flags and approval internals stay private.
      const { matchSummary: _m, duplicateOfId: _d, duplicateOfNumber: _dn, isSuspectedDuplicate: _s, approvalRequestId: _a, syncStatus: _ss, externalRef: _e, ...visible } = inv;
      return { ...visible, status: ['exception', 'submitted'].includes(String(inv.status)) ? 'in_review' : inv.status };
    });
  }

  async submitInvoice(actor: Actor, vendorId: string, input: z.infer<typeof portalInvoiceBody>, file: Express.Multer.File | undefined) {
    const v0 = await this.ctx.sql.read((tx) => this.resolve(tx, actor, vendorId, 'invoices'));
    const saved = file ? await this.ctx.files.save(v0.workspaceId, file) : null;
    try {
      return await this.write(actor, vendorId, 'invoices', async (tx, v) => {
        if (!input.poId) {
          const settings = await loadSettings(tx, v.workspaceId);
          if (settings.extra.allowNonPoInvoices !== true) throw new ValidationError({ poId: 'Choose the purchase order this invoice is for' });
        }
        const created = await this.finance.insertInvoiceTx(tx, v.organizationId, v.workspaceId, { ...input, vendorId: v.vendorId, submit: false }, 'portal', v.userId, v.vendorUserId);
        if (saved) await this.attachments.insertTx(tx, v.workspaceId, 'invoice', created.id, 'invoice', saved, v.userId, 'vendor');
        await audit(tx, { organizationId: v.organizationId, workspaceId: v.workspaceId, actor: v.audit, entity: 'invoice', entityId: created.id, entityRef: created.number, action: 'portal_submitted', data: { vendorInvoiceNo: input.vendorInvoiceNo, total: created.total } });
        let status = 'draft';
        if (input.submit) {
          const r = await this.finance.submitInvoiceTx(tx, v.workspaceId, created.id, v.userId, null, v.audit);
          status = r.status === 'exception' ? 'in_review' : r.status;
        }
        return { id: created.id, number: created.number, total: created.total, status };
      });
    } catch (error) {
      if (saved) await this.ctx.files.remove(saved.storageKey).catch(() => undefined);
      throw error;
    }
  }

  async payments(actor: Actor, vendorId: string) {
    return this.read(actor, vendorId, 'payments', (tx, v) =>
      tx.query(
        `SELECT p.id, p.number, p.amount::float AS amount, p.currency, p.status, p.method, p.reference, p.paid_on::text AS "paidOn", p.scheduled_for::text AS "scheduledFor",
                i.vendor_invoice_no AS "vendorInvoiceNo", i.number AS "invoiceNumber"
           FROM scm_payments p JOIN scm_vendor_invoices i ON i.id = p.invoice_id
          WHERE p.vendor_id = $1 AND p.status IN ('scheduled','processing','paid','reversed') ORDER BY coalesce(p.paid_on, p.scheduled_for, p.created_at::date) DESC LIMIT 300`,
        [v.vendorId],
      ));
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
