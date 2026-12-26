import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { ModuleAccess } from '../platform/module-access.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { nextNumber, pageFrom, paged } from '../supply/common.js';
import type { Actor } from '../types/actor.js';

export const POS_SLUGS = {
  dashboard: 'pos.dashboard',
  register: 'pos.register',
  orders: 'pos.orders',
  sessions: 'pos.sessions',
} as const;

export const registerBody = z.object({
  name: z.string().trim().min(2).max(80),
  location: z.string().trim().max(160).nullable().optional(),
});
export const openSessionBody = z.object({
  registerId: z.string().uuid(),
  openingCash: z.coerce.number().min(0).default(0),
});
export const closeSessionBody = z.object({ closingCash: z.coerce.number().min(0) });
export const checkoutBody = z.object({
  sessionId: z.string().uuid(),
  customerName: z.string().trim().max(160).nullable().optional(),
  paymentMethod: z.enum(['cash', 'card', 'upi', 'other']).default('cash'),
  tax: z.coerce.number().min(0).default(0),
  lines: z.array(z.object({
    productId: z.string().uuid().nullable().optional(),
    name: z.string().trim().min(1).max(160),
    quantity: z.coerce.number().positive(),
    unitPrice: z.coerce.number().min(0),
  })).min(1).max(80),
});
export const orderListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
export const sessionListQuery = orderListQuery.pick({ page: true, pageSize: true });

const S = POS_SLUGS;

export class PosService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ModuleAccess,
  ) {}

  async dashboard(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.dashboard);
      const [kpis] = await tx.query<Record<string, number>>(
        `SELECT
           (SELECT count(*) FROM pos_sessions WHERE workspace_id = $1 AND status = 'open')::int AS "openSessions",
           (SELECT count(*) FROM pos_orders WHERE workspace_id = $1 AND created_at::date = current_date AND status = 'paid')::int AS "todayOrders",
           (SELECT coalesce(sum(total),0) FROM pos_orders WHERE workspace_id = $1 AND created_at::date = current_date AND status = 'paid')::float AS "todaySales",
           (SELECT count(*) FROM pos_registers WHERE workspace_id = $1 AND deleted_at IS NULL AND is_active)::int AS registers`,
        [workspaceId],
      );
      const recent = await tx.query(
        `SELECT o.id, o.number, o.total, o.payment_method AS "paymentMethod", o.customer_name AS "customerName", o.created_at AS "createdAt"
           FROM pos_orders o WHERE o.workspace_id = $1 ORDER BY o.created_at DESC LIMIT 8`,
        [workspaceId],
      );
      return { kpis, recent };
    });
  }

  async registers(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.register);
      const items = await tx.query(
        `SELECT r.id, r.name, r.location, r.is_active AS "isActive",
                s.id AS "openSessionId"
           FROM pos_registers r
           LEFT JOIN pos_sessions s ON s.register_id = r.id AND s.status = 'open'
          WHERE r.workspace_id = $1 AND r.deleted_at IS NULL
          ORDER BY r.name`,
        [workspaceId],
      );
      return { items, canEdit: this.access.can(scope, S.register, AccessLevel.WRITE) };
    });
  }

  async createRegister(actor: Actor, workspaceId: string, body: z.infer<typeof registerBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.register);
      this.access.require(scope, S.register, AccessLevel.WRITE);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO pos_registers (id, organization_id, workspace_id, name, location) VALUES ($1,$2,$3,$4,$5)`,
        [id, scope.organizationId, workspaceId, body.name, body.location ?? null],
      );
      return { id };
    });
  }

  async sessions(actor: Actor, workspaceId: string, query: z.infer<typeof sessionListQuery> = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.sessions);
      const page = pageFrom(query);
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM pos_sessions WHERE workspace_id = $1`, [workspaceId]);
      const items = await tx.query(
        `SELECT s.id, s.status, s.opening_cash AS "openingCash", s.closing_cash AS "closingCash",
                s.opened_at AS "openedAt", s.closed_at AS "closedAt", r.name AS "registerName",
                (SELECT coalesce(sum(total),0) FROM pos_orders o WHERE o.session_id = s.id AND o.status = 'paid')::float AS sales
           FROM pos_sessions s JOIN pos_registers r ON r.id = s.register_id
          WHERE s.workspace_id = $1 ORDER BY s.opened_at DESC LIMIT $2 OFFSET $3`,
        [workspaceId, page.pageSize, page.offset],
      );
      return paged(items, counted[0]?.count ?? 0, page);
    });
  }

  async openSession(actor: Actor, workspaceId: string, body: z.infer<typeof openSessionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.sessions);
      this.access.require(scope, S.sessions, AccessLevel.WRITE);
      const registers = await tx.query(`SELECT id FROM pos_registers WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.registerId, workspaceId]);
      if (!registers.length) throw new NotFoundError('Register');
      const open = await tx.query(`SELECT id FROM pos_sessions WHERE register_id = $1 AND status = 'open'`, [body.registerId]);
      if (open.length) throw new ConflictError('POS_SESSION_OPEN', 'This register already has an open session');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO pos_sessions (id, organization_id, workspace_id, register_id, opened_by, opening_cash)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, scope.organizationId, workspaceId, body.registerId, actor.userId, body.openingCash],
      );
      return { id };
    });
  }

  async closeSession(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof closeSessionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.sessions);
      this.access.require(scope, S.sessions, AccessLevel.WRITE);
      const rows = await tx.query(`SELECT status FROM pos_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      const session = rows[0] as { status: string } | undefined;
      if (!session) throw new NotFoundError('Session');
      if (session.status !== 'open') throw new ConflictError('POS_SESSION_CLOSED', 'This session is already closed');
      await tx.query(
        `UPDATE pos_sessions SET status = 'closed', closing_cash = $2, closed_by = $3, closed_at = now() WHERE id = $1`,
        [id, body.closingCash, actor.userId],
      );
      return { id };
    });
  }

  async catalog(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      return tx.query(
        `SELECT id, name, sku, unit_price AS "unitPrice", currency FROM crm_products
          WHERE workspace_id = $1 AND deleted_at IS NULL AND active = true ORDER BY name LIMIT 200`,
        [workspaceId],
      );
    });
  }

  async orders(actor: Actor, workspaceId: string, query: z.infer<typeof orderListQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.orders);
      const page = pageFrom(query);
      const params: unknown[] = [workspaceId];
      let where = `workspace_id = $1`;
      if (query.q) {
        params.push(`%${query.q}%`);
        where += ` AND (number ILIKE $2 OR coalesce(customer_name,'') ILIKE $2)`;
      }
      const counted = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM pos_orders WHERE ${where}`, params);
      const count = counted[0]?.count ?? 0;
      params.push(page.pageSize, page.offset);
      const items = await tx.query(
        `SELECT id, number, customer_name AS "customerName", payment_method AS "paymentMethod", total, status, created_at AS "createdAt"
           FROM pos_orders WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return paged(items, count, page);
    });
  }

  async checkout(actor: Actor, workspaceId: string, body: z.infer<typeof checkoutBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.orders);
      this.access.require(scope, S.orders, AccessLevel.WRITE);
      const sessions = await tx.query(`SELECT id, status FROM pos_sessions WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [body.sessionId, workspaceId]);
      const session = sessions[0] as { id: string; status: string } | undefined;
      if (!session) throw new NotFoundError('Session');
      if (session.status !== 'open') throw new ValidationError({ sessionId: 'Open a register session before selling' });
      const subtotal = body.lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
      const total = subtotal + body.tax;
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'pos_order', { pos_order: 'POS' });
      await tx.query(
        `INSERT INTO pos_orders (id, organization_id, workspace_id, session_id, number, customer_name, payment_method, subtotal, tax, total, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, scope.organizationId, workspaceId, body.sessionId, number, body.customerName ?? null, body.paymentMethod, subtotal, body.tax, total, actor.userId],
      );
      for (const line of body.lines) {
        await tx.query(
          `INSERT INTO pos_order_lines (id, order_id, product_id, name, quantity, unit_price, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [randomUUID(), id, line.productId ?? null, line.name, line.quantity, line.unitPrice, line.quantity * line.unitPrice],
        );
      }
      return { id, number, total };
    });
  }
}
