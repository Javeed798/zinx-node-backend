import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import {
  SlsReorderRequestRecord
} from '../../persistence/sales-commercial.records.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import { hashToken } from '../../security/token-hash.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import type { Actor } from '../../types/actor.js';
import { SLS_SLUGS as S } from '../common.js';
import type { OrdersService } from './orders.service.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const orderIncotermBody = z.object({
  incoterm: z.enum(['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF']).nullable(),
});
export const earlyPayBody = z.object({
  companyId: z.string().uuid(),
  earlyPayDiscountPct: z.coerce.number().min(0).max(100),
  earlyPayDays: z.coerce.number().int().min(0).max(90),
});
export const reorderBody = z.object({
  orderId: z.string().uuid(),
  note: text(500),
});
export const reorderDecision = z.object({ accept: z.boolean() });

/** Commercial extras around the order: addresses, kits, rebates, statements and cash leakage. */
export class SalesCommercialService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly access: SupplyAccess,
    private readonly orders: OrdersService,
  ) {}

  private scope(tx: OrmTx, actor: Actor, workspaceId: string, slug: string) {
    return this.access.scope(tx.sql, actor, workspaceId, slug);
  }

  async setOrderIncoterm(actor: Actor, workspaceId: string, orderId: string, incoterm: string | null) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      await this.requireDraft(tx, workspaceId, orderId);
      await tx.sql.query(`UPDATE sls_orders SET incoterm = $2, updated_at = now() WHERE id = $1`, [orderId, incoterm]);
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async saveEarlyPay(actor: Actor, workspaceId: string, body: z.infer<typeof earlyPayBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.customers);
      await this.requireCompany(tx, workspaceId, body.companyId);
      await tx.sql.query(
        `INSERT INTO sls_customer_terms (company_id, workspace_id, early_pay_discount_pct, early_pay_days, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (company_id) DO UPDATE SET early_pay_discount_pct = $3, early_pay_days = $4, updated_at = now()`,
        [body.companyId, workspaceId, body.earlyPayDiscountPct, body.earlyPayDays],
      );
      return { companyId: body.companyId, earlyPayDiscountPct: body.earlyPayDiscountPct, earlyPayDays: body.earlyPayDays };
    });
  }

  async reorders(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.portal);
      const items = await tx.sql.query(
        `SELECT r.id, r.status, r.note, r.created_at AS "createdAt", o.number AS "orderNumber", c.name AS "customerName",
                r.order_id AS "orderId", r.company_id AS "companyId", o.total::float AS total, o.currency
           FROM sls_reorder_requests r
           JOIN sls_orders o ON o.id = r.order_id
           JOIN crm_companies c ON c.id = r.company_id
          WHERE r.workspace_id = $1
          ORDER BY r.created_at DESC`,
        [workspaceId],
      );
      return { items };
    });
  }

  async decideReorder(actor: Actor, workspaceId: string, id: string, accept: boolean) {
    const request = await this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.orders);
      const row = await tx.em.findOne(SlsReorderRequestRecord, { where: { id, workspaceId } });
      if (!row) throw new NotFoundError('Reorder request', id);
      if (row.status !== 'open') throw new ConflictError('SLS_REORDER_STATE', 'This reorder request is already decided');
      return row;
    });
    if (!accept) {
      await this.orm.run(async (tx) => {
        request.status = 'declined';
        await tx.em.save(request);
      });
      return { id, status: 'declined' };
    }
    const source = await this.orders.order(actor, workspaceId, request.orderId);
    const created = await this.orders.createOrder(actor, workspaceId, {
      companyId: source.companyId,
      warehouseId: source.warehouseId,
      lines: source.lines.map((line) => ({
        itemId: line.itemId, description: line.description, quantity: line.quantity, unitPrice: line.unitPrice,
        discountPct: line.discountPct, taxRate: line.taxRate, fulfillment: line.fulfillment, dropShipVendorId: line.dropShipVendorId,
      })),
      confirm: false,
      overrideCredit: false,
    });
    await this.orm.run(async (tx) => {
      const row = await tx.em.findOne(SlsReorderRequestRecord, { where: { id, workspaceId } });
      if (row) {
        row.status = 'accepted';
        await tx.em.save(row);
      }
    });
    return { id, status: 'accepted', orderId: (created as unknown as { id: string }).id };
  }

  async publicReorder(token: string, body: z.infer<typeof reorderBody>) {
    return this.orm.run(async (tx) => {
      const [link] = await tx.sql.query<{ workspaceId: string; companyId: string; expiresAt: Date; revokedAt: Date | null }>(
        `SELECT workspace_id AS "workspaceId", company_id AS "companyId", expires_at AS "expiresAt", revoked_at AS "revokedAt"
           FROM sls_portal_links WHERE token_hash = $1`,
        [hashToken(token)],
      );
      if (!link || link.revokedAt || new Date(link.expiresAt).getTime() < Date.now()) throw new NotFoundError('Order portal');
      const [order] = await tx.sql.query<{ id: string }>(
        `SELECT id FROM sls_orders WHERE id = $1 AND company_id = $2 AND workspace_id = $3 AND status <> 'cancelled'`,
        [body.orderId, link.companyId, link.workspaceId],
      );
      if (!order) throw new NotFoundError('Sales order', body.orderId);
      const row = tx.em.create(SlsReorderRequestRecord, {
        id: randomUUID(), workspaceId: link.workspaceId, companyId: link.companyId, orderId: body.orderId,
        note: body.note ?? null, status: 'open', createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id, status: row.status };
    });
  }

  private async requireCompany(tx: OrmTx, workspaceId: string, companyId: string) {
    const [row] = await tx.sql.query<{ id: string }>(`SELECT id FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [companyId, workspaceId]);
    if (!row) throw new NotFoundError('Customer', companyId);
  }

  private async requireDraft(tx: OrmTx, workspaceId: string, id: string) {
    const [row] = await tx.sql.query<{ status: string }>(`SELECT status FROM sls_orders WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Sales order', id);
    if (row.status !== 'draft') throw new ConflictError('SLS_ORDER_LOCKED', 'This action is only available on a draft order');
  }
}

export type { SupplyScope };
