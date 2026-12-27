import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AuthenticationError } from '../../errors/authentication-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { PasswordHasher } from '../../ports/password-hasher.port.js';
import { hashToken, randomToken } from '../../security/token-hash.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { json, money, nextNumber } from '../../supply/common.js';
import { SVC_PREFIXES } from '../../service/common.js';
import type { Actor } from '../../types/actor.js';
import { SLS_SLUGS as S } from '../common.js';

export const portalUserBody = z.object({
  companyId: z.string().uuid(),
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(2).max(160),
});
export const portalLoginBody = z.object({
  email: z.string().trim().email().max(200),
  password: z.string().min(10).max(128),
});
export const portalAcceptBody = z.object({
  password: z.string().min(10).max(128),
  name: z.string().trim().min(2).max(160).optional(),
});
export const portalCaseBody = z.object({
  subject: z.string().trim().min(3).max(200),
  description: z.string().trim().min(3).max(20_000),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
});
export const portalReplyBody = z.object({ body: z.string().trim().min(1).max(20_000) });

type PortalUser = {
  id: string;
  workspaceId: string;
  organizationId: string;
  companyId: string;
  email: string;
  name: string;
  status: string;
  companyName: string;
};

const SESSION_DAYS = 14;

export class CustomerPortalService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
    private readonly hasher: PasswordHasher,
  ) {}

  async users(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.portal);
      const items = await tx.query(
        `SELECT u.id, u.company_id AS "companyId", c.name AS "customerName", u.email, u.name, u.status,
                u.invite_expires_at AS "inviteExpiresAt", u.last_login_at AS "lastLoginAt", u.created_at AS "createdAt"
           FROM sls_portal_users u JOIN crm_companies c ON c.id = u.company_id
          WHERE u.workspace_id = $1
          ORDER BY u.created_at DESC`,
        [workspaceId],
      );
      return { items };
    });
  }

  async invite(actor: Actor, workspaceId: string, body: z.infer<typeof portalUserBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.portal);
      await this.requireCompany(tx, workspaceId, body.companyId);
      const email = body.email.toLowerCase();
      const token = randomToken();
      const [existing] = await tx.query<{ id: string; status: string }>(
        `SELECT id, status FROM sls_portal_users WHERE workspace_id = $1 AND lower(email) = $2`,
        [workspaceId, email],
      );
      if (existing?.status === 'active') throw new ConflictError('PORTAL_USER_EXISTS', 'That customer already has a portal login');
      const id = existing?.id ?? randomUUID();
      if (existing) {
        await tx.query(
          `UPDATE sls_portal_users SET company_id = $2, name = $3, status = 'invited', invite_token_hash = $4,
                  invite_expires_at = now() + interval '7 days', updated_at = now()
            WHERE id = $1`,
          [id, body.companyId, body.name, hashToken(token)],
        );
      } else {
        await tx.query(
          `INSERT INTO sls_portal_users (id, workspace_id, company_id, email, name, status, invite_token_hash, invite_expires_at, created_by)
           VALUES ($1,$2,$3,$4,$5,'invited',$6, now() + interval '7 days',$7)`,
          [id, workspaceId, body.companyId, email, body.name, hashToken(token), actor.userId],
        );
      }
      return {
        id, email, name: body.name, companyId: body.companyId, status: 'invited',
        token, path: `/account/${workspaceId}/invite/${token}`, loginPath: `/account/${workspaceId}`,
        organizationId: scope.organizationId,
      };
    });
  }

  async disable(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.portal);
      const rows = await tx.query<{ id: string }>(
        `UPDATE sls_portal_users SET status = 'disabled', invite_token_hash = NULL, updated_at = now()
          WHERE id = $1 AND workspace_id = $2 RETURNING id`,
        [id, workspaceId],
      );
      if (!rows[0]) throw new NotFoundError('Portal user', id);
      await tx.query(`UPDATE sls_portal_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
      return { id, status: 'disabled' };
    });
  }

  async invitePreview(workspaceId: string, token: string) {
    return this.sql.read(async (tx) => {
      await this.requireSales(tx, workspaceId);
      const row = await this.inviteByToken(tx, workspaceId, token);
      return { email: row.email, name: row.name, customerName: row.companyName, workspaceId };
    });
  }

  async acceptInvite(workspaceId: string, token: string, body: z.infer<typeof portalAcceptBody>) {
    this.assertPassword(body.password);
    const passwordHash = await this.hasher.hash(body.password);
    return this.sql.run(async (tx) => {
      await this.requireSales(tx, workspaceId);
      const row = await this.inviteByToken(tx, workspaceId, token, true);
      await tx.query(
        `UPDATE sls_portal_users SET password_hash = $2, name = coalesce($3, name), status = 'active',
                invite_token_hash = NULL, invite_expires_at = NULL, last_login_at = now(), updated_at = now()
          WHERE id = $1`,
        [row.id, passwordHash, body.name ?? null],
      );
      return this.openSession(tx, { ...row, name: body.name ?? row.name, status: 'active' });
    });
  }

  async login(workspaceId: string, body: z.infer<typeof portalLoginBody>) {
    return this.sql.run(async (tx) => {
      await this.requireSales(tx, workspaceId);
      const [row] = await tx.query<PortalUser & { passwordHash: string | null }>(
        `SELECT u.id, u.workspace_id AS "workspaceId", w.organization_id AS "organizationId", u.company_id AS "companyId",
                u.email, u.name, u.status, u.password_hash AS "passwordHash", c.name AS "companyName"
           FROM sls_portal_users u
           JOIN core_workspaces w ON w.id = u.workspace_id
           JOIN crm_companies c ON c.id = u.company_id
          WHERE u.workspace_id = $1 AND lower(u.email) = lower($2)`,
        [workspaceId, body.email],
      );
      if (!row || row.status !== 'active' || !(await this.hasher.verify(row.passwordHash, body.password))) {
        throw new AuthenticationError('INVALID_CREDENTIALS', 'Email or password is incorrect');
      }
      await tx.query(`UPDATE sls_portal_users SET last_login_at = now() WHERE id = $1`, [row.id]);
      return this.openSession(tx, row);
    });
  }

  async logout(token: string) {
    return this.sql.run(async (tx) => {
      await tx.query(`UPDATE sls_portal_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [hashToken(token)]);
      return { ok: true };
    });
  }

  async home(token: string) {
    return this.sql.read(async (tx) => {
      const user = await this.requireSession(tx, token);
      const orders = await tx.query(
        `SELECT o.id, o.number, o.status, o.order_date::text AS "orderDate", o.promised_date::text AS "promisedDate",
                o.total::float AS total, o.currency
           FROM sls_orders o WHERE o.company_id = $1 AND o.workspace_id = $2 AND o.status <> 'cancelled'
          ORDER BY o.created_at DESC LIMIT 40`,
        [user.companyId, user.workspaceId],
      );
      const invoices = await tx.query(
        `SELECT id, invoice_number AS number, status, amount::float AS amount, amount_paid::float AS "amountPaid",
                (amount - amount_paid)::float AS outstanding, due_on::text AS "dueOn", currency
           FROM crm_invoices WHERE company_id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status <> 'void'
          ORDER BY issued_on DESC NULLS LAST LIMIT 40`,
        [user.companyId, user.workspaceId],
      );
      const deliveries = await tx.query(
        `SELECT d.number, d.status, d.carrier, d.tracking_no AS "trackingNo", d.ship_date::text AS "shipDate",
                d.proof_name AS "proofName", o.number AS "orderNumber"
           FROM sls_deliveries d JOIN sls_orders o ON o.id = d.order_id
          WHERE o.company_id = $1 AND d.workspace_id = $2
          ORDER BY d.created_at DESC LIMIT 40`,
        [user.companyId, user.workspaceId],
      );
      const cases = await this.caseRows(tx, user);
      const outstanding = invoices.reduce((sum, row) => sum + Number((row as { outstanding: number }).outstanding ?? 0), 0);
      return {
        customerName: user.companyName, userName: user.name, email: user.email, workspaceId: user.workspaceId,
        outstanding: money(outstanding), orders, invoices, deliveries, cases,
      };
    });
  }

  async invoice(token: string, invoiceId: string) {
    return this.sql.read(async (tx) => {
      const user = await this.requireSession(tx, token);
      const [invoice] = await tx.query<Record<string, unknown>>(
        `SELECT id, invoice_number AS number, status, amount::float AS amount, amount_paid::float AS "amountPaid",
                (amount - amount_paid)::float AS outstanding, tax_total::float AS "taxTotal",
                coalesce(subtotal, amount)::float AS subtotal, due_on::text AS "dueOn", issued_on::text AS "issuedOn", currency
           FROM crm_invoices WHERE id = $1 AND company_id = $2 AND workspace_id = $3 AND deleted_at IS NULL`,
        [invoiceId, user.companyId, user.workspaceId],
      );
      if (!invoice) throw new NotFoundError('Invoice', invoiceId);
      const lines = await tx.query(
        `SELECT description, quantity::float AS quantity, unit_price::float AS "unitPrice",
                net_amount::float AS "netAmount", tax_amount::float AS "taxAmount"
           FROM sls_invoice_lines WHERE invoice_id = $1 ORDER BY line_no`,
        [invoiceId],
      );
      return { ...invoice, lines };
    });
  }

  async payInvoice(token: string, invoiceId: string) {
    return this.sql.run(async (tx) => {
      const user = await this.requireSession(tx, token);
      const [invoice] = await tx.query<{ id: string; status: string; amount: number; amountPaid: number }>(
        `SELECT id, status, amount::float AS amount, amount_paid::float AS "amountPaid"
           FROM crm_invoices WHERE id = $1 AND company_id = $2 AND workspace_id = $3 AND deleted_at IS NULL FOR UPDATE`,
        [invoiceId, user.companyId, user.workspaceId],
      );
      if (!invoice) throw new NotFoundError('Invoice', invoiceId);
      if (invoice.status !== 'sent' || money(invoice.amount - invoice.amountPaid) <= 0) {
        throw new ConflictError('PAY_INVOICE_STATE', 'There is nothing left to pay on this invoice');
      }
      const [open] = await tx.query<{ token: string }>(
        `SELECT token FROM sls_payment_links WHERE invoice_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
        [invoiceId],
      );
      const payToken = open?.token ?? randomUUID();
      if (!open) {
        await tx.query(
          `INSERT INTO sls_payment_links (id, organization_id, workspace_id, token, invoice_id, quote_id, created_by)
           VALUES ($1,$2,$3,$4,$5,NULL,NULL)`,
          [randomUUID(), user.organizationId, user.workspaceId, payToken, invoiceId],
        );
      }
      return { token: payToken, path: `/pay/${payToken}` };
    });
  }

  async statement(token: string) {
    return this.sql.read(async (tx) => {
      const user = await this.requireSession(tx, token);
      const invoices = await tx.query(
        `SELECT invoice_number AS number, status, issued_on::text AS "issuedOn", due_on::text AS "dueOn",
                amount::float AS amount, amount_paid::float AS "amountPaid", (amount - amount_paid)::float AS outstanding, currency
           FROM crm_invoices
          WHERE company_id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status IN ('sent','paid')
          ORDER BY issued_on DESC NULLS LAST LIMIT 50`,
        [user.companyId, user.workspaceId],
      );
      const outstanding = invoices.reduce((sum, row) => sum + Number((row as { outstanding: number }).outstanding ?? 0), 0);
      return { customerName: user.companyName, outstanding: money(outstanding), invoices };
    });
  }

  async cases(token: string) {
    return this.sql.read(async (tx) => {
      const user = await this.requireSession(tx, token);
      return { items: await this.caseRows(tx, user) };
    });
  }

  async createCase(token: string, body: z.infer<typeof portalCaseBody>) {
    return this.sql.run(async (tx) => {
      const user = await this.requireSession(tx, token);
      const id = randomUUID();
      const number = await nextNumber(tx, user.organizationId, 'svc_ticket', SVC_PREFIXES);
      await tx.query(
        `INSERT INTO svc_tickets (id, organization_id, workspace_id, number, subject, description, status, priority, channel,
                                  company_id, requester_name, requester_email)
         VALUES ($1,$2,$3,$4,$5,$6,'new',$7,'portal',$8,$9,$10)`,
        [id, user.organizationId, user.workspaceId, number, body.subject, body.description, body.priority, user.companyId, user.name, user.email],
      );
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'reply',$4,$5,NULL)`,
        [randomUUID(), id, user.workspaceId, body.description, json({ source: 'customer_portal' })],
      );
      return this.caseView(tx, user, id);
    });
  }

  async caseDetail(token: string, caseId: string) {
    return this.sql.read(async (tx) => {
      const user = await this.requireSession(tx, token);
      return this.caseView(tx, user, caseId);
    });
  }

  async replyCase(token: string, caseId: string, body: z.infer<typeof portalReplyBody>) {
    return this.sql.run(async (tx) => {
      const user = await this.requireSession(tx, token);
      const ticket = await this.requireCase(tx, user, caseId);
      if (ticket.status === 'closed') throw new ConflictError('SVC_TICKET_CLOSED', 'This case is closed');
      await tx.query(
        `INSERT INTO svc_ticket_events (id, ticket_id, workspace_id, kind, body, data, author_id)
         VALUES ($1,$2,$3,'reply',$4,$5,NULL)`,
        [randomUUID(), caseId, user.workspaceId, body.body, json({ source: 'customer_portal' })],
      );
      if (ticket.status === 'pending' || ticket.status === 'resolved') {
        await tx.query(`UPDATE svc_tickets SET status = 'open', resolved_at = NULL, paused_at = NULL, updated_at = now() WHERE id = $1`, [caseId]);
      } else {
        await tx.query(`UPDATE svc_tickets SET updated_at = now() WHERE id = $1`, [caseId]);
      }
      return this.caseView(tx, user, caseId);
    });
  }

  private async openSession(tx: SqlExecutor, user: PortalUser) {
    const token = randomToken();
    await tx.query(
      `INSERT INTO sls_portal_sessions (id, workspace_id, user_id, token_hash, expires_at)
       VALUES ($1,$2,$3,$4, now() + make_interval(days => $5))`,
      [randomUUID(), user.workspaceId, user.id, hashToken(token), SESSION_DAYS],
    );
    return {
      token, expiresInDays: SESSION_DAYS,
      user: { id: user.id, email: user.email, name: user.name, companyId: user.companyId, customerName: user.companyName, workspaceId: user.workspaceId },
    };
  }

  private async requireSession(tx: SqlExecutor, token: string): Promise<PortalUser> {
    if (!token) throw new AuthenticationError('UNAUTHENTICATED', 'Sign in to the customer portal');
    const [row] = await tx.query<PortalUser>(
      `SELECT u.id, u.workspace_id AS "workspaceId", w.organization_id AS "organizationId", u.company_id AS "companyId",
              u.email, u.name, u.status, c.name AS "companyName"
         FROM sls_portal_sessions s
         JOIN sls_portal_users u ON u.id = s.user_id
         JOIN core_workspaces w ON w.id = s.workspace_id
         JOIN crm_companies c ON c.id = u.company_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
      [hashToken(token)],
    );
    if (!row) throw new AuthenticationError('UNAUTHENTICATED', 'Sign in to the customer portal');
    await this.requireSales(tx, row.workspaceId);
    return row;
  }

  private async requireSales(tx: SqlExecutor, workspaceId: string) {
    const [row] = await tx.query<{ ok: number }>(
      `SELECT 1 AS ok FROM core_workspace_products WHERE workspace_id = $1 AND product_key = 'sls'`,
      [workspaceId],
    );
    if (!row) throw new NotFoundError('Customer portal');
  }

  private async inviteByToken(tx: SqlExecutor, workspaceId: string, token: string, lock = false) {
    const [row] = await tx.query<PortalUser & { expired: boolean }>(
      `SELECT u.id, u.workspace_id AS "workspaceId", w.organization_id AS "organizationId", u.company_id AS "companyId",
              u.email, u.name, u.status, c.name AS "companyName", (u.invite_expires_at < now()) AS expired
         FROM sls_portal_users u
         JOIN core_workspaces w ON w.id = u.workspace_id
         JOIN crm_companies c ON c.id = u.company_id
        WHERE u.workspace_id = $1 AND u.invite_token_hash = $2 AND u.status = 'invited'
        ${lock ? 'FOR UPDATE OF u' : ''}`,
      [workspaceId, hashToken(token)],
    );
    if (!row) throw new NotFoundError('Invitation');
    if (row.expired) throw new ConflictError('INVITE_EXPIRED', 'This invitation has expired. Ask for a new one.');
    return row;
  }

  private async requireCompany(tx: SqlExecutor, workspaceId: string, companyId: string) {
    const [row] = await tx.query<{ id: string }>(
      `SELECT id FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [companyId, workspaceId],
    );
    if (!row) throw new NotFoundError('Customer', companyId);
  }

  private async caseRows(tx: SqlExecutor, user: PortalUser) {
    return tx.query(
      `SELECT id, number, subject, status, priority, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM svc_tickets
        WHERE workspace_id = $1 AND deleted_at IS NULL
          AND (company_id = $2 OR lower(requester_email) = lower($3))
        ORDER BY updated_at DESC LIMIT 40`,
      [user.workspaceId, user.companyId, user.email],
    );
  }

  private async requireCase(tx: SqlExecutor, user: PortalUser, caseId: string) {
    const [row] = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM svc_tickets
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
          AND (company_id = $3 OR lower(requester_email) = lower($4))`,
      [caseId, user.workspaceId, user.companyId, user.email],
    );
    if (!row) throw new NotFoundError('Case', caseId);
    return row;
  }

  private async caseView(tx: SqlExecutor, user: PortalUser, caseId: string) {
    const ticket = await this.requireCase(tx, user, caseId);
    const [row] = await tx.query(
      `SELECT id, number, subject, description, status, priority, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM svc_tickets WHERE id = $1`,
      [ticket.id],
    );
    const events = await tx.query(
      `SELECT id, kind, body, created_at AS "createdAt" FROM svc_ticket_events
        WHERE ticket_id = $1 AND kind IN ('reply','status','rating') ORDER BY created_at`,
      [caseId],
    );
    return { ...row, events };
  }

  private assertPassword(password: string) {
    if (password.length < 10) throw new ValidationError({ password: 'Use at least 10 characters' });
  }
}
