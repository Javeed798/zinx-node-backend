import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import {
  SlsCustomerItemRecord,
  SlsKitLineRecord,
  SlsKitRecord,
  SlsRebateAccrualRecord,
  SlsRebateProgramRecord,
  SlsReorderRequestRecord,
  SlsShipToRecord,
  SlsSurchargeRecord,
} from '../../persistence/sales-commercial.records.js';
import type { OrmTx, OrmUnitOfWork } from '../../platform/sql/orm-unit-of-work.js';
import { hashToken } from '../../security/token-hash.js';
import type { SupplyAccess, SupplyScope } from '../../supply/access.js';
import { money, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { AVAILABLE_SQL, ISO_DATE, priceLine, SLS_SLUGS as S, slsAudit } from '../common.js';
import { refreshOrderControls } from '../desk-controls.js';
import { issueCreditNote } from './credit-notes.service.js';
import type { OrdersService } from './orders.service.js';

const date = z.string().regex(ISO_DATE);
const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const shipToBody = z.object({
  companyId: z.string().uuid(),
  label: z.string().trim().min(1).max(80),
  address: z.string().trim().min(3).max(500),
  isDefault: z.boolean().default(false),
});
export const customerItemBody = z.object({
  companyId: z.string().uuid(),
  itemId: z.string().uuid(),
  customerSku: z.string().trim().min(1).max(80),
  customerName: text(180),
});
export const kitBody = z.object({
  sku: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(120),
  lines: z.array(z.object({
    itemId: z.string().uuid(),
    quantity: z.coerce.number().gt(0).max(1e9),
    unitPrice: z.coerce.number().min(0).max(1e12).default(0),
  })).min(1).max(100),
});
export const explodeBody = z.object({ kitId: z.string().uuid(), quantity: z.coerce.number().gt(0).max(1e6).default(1) });
export const surchargeBody = z.object({
  name: z.string().trim().min(1).max(80),
  amount: z.coerce.number().min(0).max(1e9),
  isActive: z.boolean().default(true),
});
export const orderSurchargeBody = z.object({ surchargeId: z.string().uuid().nullable() });
export const orderShipToBody = z.object({ shipToId: z.string().uuid().nullable() });
export const orderIncotermBody = z.object({
  incoterm: z.enum(['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF']).nullable(),
});
export const rebateBody = z.object({
  name: z.string().trim().min(1).max(120),
  companyId: z.string().uuid().nullable().optional(),
  itemId: z.string().uuid().nullable().optional(),
  ratePct: z.coerce.number().gt(0).max(100),
  minRevenue: z.coerce.number().min(0).max(1e12).default(0),
  startsOn: date.nullable().optional(),
  endsOn: date.nullable().optional(),
});
export const accrueBody = z.object({ periodStart: date, periodEnd: date });
export const statementQuery = z.object({ companyId: z.string().uuid() });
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

function num(value: string | number | null | undefined): number {
  return Number(value ?? 0);
}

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

  async shipTos(actor: Actor, workspaceId: string, companyId?: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.shipTos);
      const items = await tx.sql.query(
        `SELECT s.id, s.company_id AS "companyId", c.name AS "customerName", s.label, s.address, s.is_default AS "isDefault",
                (SELECT count(*)::int FROM sls_orders o WHERE o.ship_to_id = s.id AND o.status <> 'cancelled') AS "orderCount",
                (SELECT o.id FROM sls_orders o WHERE o.ship_to_id = s.id ORDER BY o.created_at DESC LIMIT 1) AS "lastOrderId",
                (SELECT o.number FROM sls_orders o WHERE o.ship_to_id = s.id ORDER BY o.created_at DESC LIMIT 1) AS "lastOrderNumber"
           FROM sls_ship_tos s
           JOIN crm_companies c ON c.id = s.company_id
          WHERE s.workspace_id = $1 AND s.deleted_at IS NULL AND ($2::uuid IS NULL OR s.company_id = $2)
          ORDER BY c.name, s.is_default DESC, s.label`,
        [workspaceId, companyId ?? null],
      );
      return { items };
    });
  }

  async createShipTo(actor: Actor, workspaceId: string, body: z.infer<typeof shipToBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.shipTos);
      await this.requireCompany(tx, workspaceId, body.companyId);
      if (body.isDefault) {
        await tx.sql.query(`UPDATE sls_ship_tos SET is_default = false WHERE company_id = $1 AND deleted_at IS NULL`, [body.companyId]);
      }
      const row = tx.em.create(SlsShipToRecord, {
        id: randomUUID(), workspaceId, companyId: body.companyId, label: body.label, address: body.address,
        isDefault: body.isDefault, createdAt: new Date(), deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id };
    });
  }

  async customerItems(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.customerItems);
      const items = await tx.sql.query(
        `SELECT c.id, c.company_id AS "companyId", co.name AS "customerName", c.item_id AS "itemId", i.sku, i.name AS "itemName",
                c.customer_sku AS "customerSku", c.customer_name AS "customerItemName",
                (SELECT count(*)::int FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
                  WHERE o.company_id = c.company_id AND l.item_id = c.item_id AND l.customer_sku = c.customer_sku) AS "orderLines",
                (SELECT o.id FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
                  WHERE o.company_id = c.company_id AND l.item_id = c.item_id AND l.customer_sku = c.customer_sku
                  ORDER BY o.created_at DESC LIMIT 1) AS "lastOrderId",
                (SELECT o.number FROM sls_order_lines l JOIN sls_orders o ON o.id = l.order_id
                  WHERE o.company_id = c.company_id AND l.item_id = c.item_id AND l.customer_sku = c.customer_sku
                  ORDER BY o.created_at DESC LIMIT 1) AS "lastOrderNumber"
           FROM sls_customer_items c
           JOIN crm_companies co ON co.id = c.company_id
           JOIN scm_items i ON i.id = c.item_id
          WHERE c.workspace_id = $1
          ORDER BY co.name, c.customer_sku`,
        [workspaceId],
      );
      return { items };
    });
  }

  async saveCustomerItem(actor: Actor, workspaceId: string, body: z.infer<typeof customerItemBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.customerItems);
      await this.requireCompany(tx, workspaceId, body.companyId);
      await this.requireItem(tx, workspaceId, body.itemId);
      const [clash] = await tx.sql.query<{ id: string }>(
        `SELECT id FROM sls_customer_items WHERE company_id = $1 AND lower(customer_sku) = lower($2)`,
        [body.companyId, body.customerSku],
      );
      if (clash) throw new ConflictError('SLS_CUSTOMER_SKU', 'That customer item number is already mapped');
      const row = tx.em.create(SlsCustomerItemRecord, {
        id: randomUUID(), workspaceId, companyId: body.companyId, itemId: body.itemId,
        customerSku: body.customerSku, customerName: body.customerName ?? null, createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id };
    });
  }

  async kits(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.kits);
      const rows = await tx.em.find(SlsKitRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { name: 'ASC' } });
      const lines = rows.length
        ? await tx.sql.query<{
          kitId: string; itemId: string; sku: string; itemName: string; quantity: number; unitPrice: number; available: number;
        }>(
          `SELECT l.kit_id AS "kitId", l.item_id AS "itemId", i.sku, i.name AS "itemName",
                  l.quantity::float AS quantity, l.unit_price::float AS "unitPrice",
                  ${AVAILABLE_SQL('l.item_id', 'NULL')}::float AS available
             FROM sls_kit_lines l
             JOIN scm_items i ON i.id = l.item_id
            WHERE l.kit_id = ANY($1::uuid[])
            ORDER BY i.sku`,
          [rows.map((row) => row.id)],
        )
        : [];
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        items: rows.map((row) => {
          const kitLines = lines.filter((line) => line.kitId === row.id);
          const fulfillable = kitLines.length
            ? Math.min(...kitLines.map((line) => (line.quantity > 0 ? Math.floor(line.available / line.quantity) : 0)))
            : 0;
          return {
            id: row.id, sku: row.sku, name: row.name, isActive: row.isActive,
            price: money(kitLines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0)),
            fulfillable,
            lines: kitLines.map((line) => ({
              itemId: line.itemId, sku: line.sku, itemName: line.itemName,
              quantity: line.quantity, unitPrice: line.unitPrice, available: line.available,
            })),
          };
        }),
      };
    });
  }

  async createKit(actor: Actor, workspaceId: string, body: z.infer<typeof kitBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.kits);
      for (const line of body.lines) await this.requireItem(tx, workspaceId, line.itemId);
      const id = randomUUID();
      await tx.em.save(tx.em.create(SlsKitRecord, {
        id, workspaceId, sku: body.sku.toUpperCase(), name: body.name, isActive: true, createdAt: new Date(), deletedAt: null,
      }));
      await tx.em.save(body.lines.map((line) => tx.em.create(SlsKitLineRecord, {
        id: randomUUID(), kitId: id, workspaceId, itemId: line.itemId, quantity: String(line.quantity), unitPrice: String(line.unitPrice),
      })));
      return { id };
    });
  }

  /** Adds kit components to a draft order. A zero kit price falls back to the price already used on that item. */
  async explodeKit(actor: Actor, workspaceId: string, orderId: string, body: z.infer<typeof explodeBody>) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      await this.requireDraft(tx, workspaceId, orderId);
      const kit = await tx.em.findOne(SlsKitRecord, { where: { id: body.kitId, workspaceId, deletedAt: IsNull() } });
      if (!kit || !kit.isActive) throw new NotFoundError('Kit', body.kitId);
      const lines = await tx.em.find(SlsKitLineRecord, { where: { kitId: kit.id } });
      const [max] = await tx.sql.query<{ n: number }>(`SELECT coalesce(max(line_no), 0)::int AS n FROM sls_order_lines WHERE order_id = $1`, [orderId]);
      let lineNo = max?.n ?? 0;
      for (const line of lines) {
        const [item] = await tx.sql.query<{ name: string; taxRate: number; price: number }>(
          `SELECT i.name, coalesce(i.tax_rate, 0)::float AS "taxRate",
                  coalesce((SELECT l.unit_price FROM sls_order_lines l WHERE l.item_id = i.id AND l.workspace_id = i.workspace_id ORDER BY l.id DESC LIMIT 1), 0)::float AS price
             FROM scm_items i WHERE i.id = $1`,
          [line.itemId],
        );
        if (!item) throw new NotFoundError('Item', line.itemId);
        const quantity = qty(num(line.quantity) * body.quantity);
        const unitPrice = num(line.unitPrice) > 0 ? num(line.unitPrice) : item.price;
        const priced = priceLine({ quantity, unitPrice, discountPct: 0, taxRate: item.taxRate });
        lineNo += 1;
        const [mapped] = await tx.sql.query<{ customerSku: string | null }>(
          `SELECT c.customer_sku AS "customerSku"
             FROM sls_orders o
             LEFT JOIN sls_customer_items c ON c.company_id = o.company_id AND c.item_id = $2
            WHERE o.id = $1`,
          [orderId, line.itemId],
        );
        await tx.sql.query(
          `INSERT INTO sls_order_lines (id, order_id, workspace_id, line_no, item_id, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount, fulfillment, customer_sku)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10,$11,'stock',$12)`,
          [randomUUID(), orderId, workspaceId, lineNo, line.itemId, `${kit.name}: ${item.name}`, quantity, unitPrice, item.taxRate, priced.net, priced.tax, mapped?.customerSku ?? null],
        );
      }
      await this.retotal(tx, orderId);
      await refreshOrderControls(tx.sql, workspaceId, orderId);
      await slsAudit(tx.sql, scope, 'sls_order', orderId, 'kit_exploded', { kitId: kit.id, quantity: body.quantity });
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async surcharges(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.surcharges);
      const items = await tx.sql.query(
        `SELECT s.id, s.name, s.amount::float AS amount, s.is_active AS "isActive",
                (SELECT count(*)::int FROM sls_orders o WHERE o.surcharge_id = s.id AND o.status <> 'cancelled') AS "orderCount",
                coalesce((SELECT sum(o.surcharge_amount) FROM sls_orders o WHERE o.surcharge_id = s.id AND o.status <> 'cancelled'), 0)::float AS "appliedAmount"
           FROM sls_surcharges s
          WHERE s.workspace_id = $1 AND s.deleted_at IS NULL
          ORDER BY s.name`,
        [workspaceId],
      );
      const orders = await tx.sql.query(
        `SELECT o.id, o.number, o.status, c.name AS "customerName", o.surcharge_id AS "surchargeId", o.surcharge_amount::float AS "surchargeAmount",
                EXISTS (
                  SELECT 1 FROM crm_invoices v
                   JOIN sls_invoice_lines il ON il.invoice_id = v.id
                  WHERE v.sales_order_id = o.id AND v.status <> 'void' AND v.deleted_at IS NULL AND il.description = 'Surcharge'
                ) AS billed
           FROM sls_orders o
           JOIN crm_companies c ON c.id = o.company_id
          WHERE o.workspace_id = $1 AND o.surcharge_id IS NOT NULL AND o.status <> 'cancelled'
          ORDER BY o.created_at DESC
          LIMIT 40`,
        [workspaceId],
      );
      return { currency: scope.settings.baseCurrency.toUpperCase(), items, orders };
    });
  }

  async createSurcharge(actor: Actor, workspaceId: string, body: z.infer<typeof surchargeBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.surcharges);
      const row = tx.em.create(SlsSurchargeRecord, {
        id: randomUUID(), workspaceId, name: body.name, amount: String(body.amount), isActive: body.isActive, createdAt: new Date(), deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id, name: row.name, amount: body.amount };
    });
  }

  async setOrderSurcharge(actor: Actor, workspaceId: string, orderId: string, surchargeId: string | null) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      await this.requireDraft(tx, workspaceId, orderId);
      let amount = 0;
      if (surchargeId) {
        const row = await tx.em.findOne(SlsSurchargeRecord, { where: { id: surchargeId, workspaceId, deletedAt: IsNull() } });
        if (!row || !row.isActive) throw new NotFoundError('Surcharge', surchargeId);
        amount = num(row.amount);
      }
      await tx.sql.query(
        `UPDATE sls_orders SET surcharge_id = $2, surcharge_amount = $3, total = subtotal + tax_total + freight_amount + $3, updated_at = now() WHERE id = $1`,
        [orderId, surchargeId, amount],
      );
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async setOrderShipTo(actor: Actor, workspaceId: string, orderId: string, shipToId: string | null) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      await this.requireDraft(tx, workspaceId, orderId);
      const [order] = await tx.sql.query<{ companyId: string }>(`SELECT company_id AS "companyId" FROM sls_orders WHERE id = $1`, [orderId]);
      let address: string | null = null;
      if (shipToId) {
        const row = await tx.em.findOne(SlsShipToRecord, { where: { id: shipToId, workspaceId, deletedAt: IsNull() } });
        if (!row || row.companyId !== order?.companyId) throw new NotFoundError('Ship-to', shipToId);
        address = `${row.label}: ${row.address}`;
      }
      await tx.sql.query(`UPDATE sls_orders SET ship_to_id = $2, ship_to = coalesce($3, ship_to), updated_at = now() WHERE id = $1`, [orderId, shipToId, address]);
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async setOrderIncoterm(actor: Actor, workspaceId: string, orderId: string, incoterm: string | null) {
    return this.orm.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.orders);
      await this.requireDraft(tx, workspaceId, orderId);
      await tx.sql.query(`UPDATE sls_orders SET incoterm = $2, updated_at = now() WHERE id = $1`, [orderId, incoterm]);
      return this.orders.loadOrder(tx.sql, scope, orderId);
    });
  }

  async rebates(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.rebates);
      const programs = await tx.em.find(SlsRebateProgramRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const names = await this.companyNames(tx, programs.map((row) => row.companyId).filter((id): id is string => Boolean(id)));
      const itemRows = programs.some((row) => row.itemId)
        ? await tx.sql.query<{ id: string; sku: string }>(
          `SELECT id, sku FROM scm_items WHERE id = ANY($1::uuid[])`,
          [programs.map((row) => row.itemId).filter((id): id is string => Boolean(id))],
        )
        : [];
      const itemSku = new Map(itemRows.map((row) => [row.id, row.sku]));
      const accruals = await tx.sql.query(
        `SELECT a.id, a.program_id AS "programId", p.name AS "programName", a.company_id AS "companyId", c.name AS "customerName",
                a.period_start::text AS "periodStart", a.period_end::text AS "periodEnd", a.revenue::float AS revenue,
                a.amount::float AS amount, a.status, a.credit_note_id AS "creditNoteId", n.number AS "creditNoteNumber"
           FROM sls_rebate_accruals a
           JOIN sls_rebate_programs p ON p.id = a.program_id
           JOIN crm_companies c ON c.id = a.company_id
           LEFT JOIN sls_credit_notes n ON n.id = a.credit_note_id
          WHERE a.workspace_id = $1
          ORDER BY a.created_at DESC`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        programs: programs.map((row) => ({
          id: row.id, name: row.name, companyId: row.companyId, customerName: row.companyId ? names.get(row.companyId) ?? null : null,
          itemId: row.itemId, itemSku: row.itemId ? itemSku.get(row.itemId) ?? null : null, ratePct: num(row.ratePct),
          minRevenue: num(row.minRevenue), startsOn: row.startsOn, endsOn: row.endsOn, isActive: row.isActive,
        })),
        accruals,
      };
    });
  }

  async createRebate(actor: Actor, workspaceId: string, body: z.infer<typeof rebateBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.rebates);
      if (body.companyId) await this.requireCompany(tx, workspaceId, body.companyId);
      if (body.itemId) await this.requireItem(tx, workspaceId, body.itemId);
      const row = tx.em.create(SlsRebateProgramRecord, {
        id: randomUUID(), workspaceId, name: body.name, companyId: body.companyId ?? null, itemId: body.itemId ?? null,
        ratePct: String(body.ratePct), minRevenue: String(body.minRevenue), startsOn: body.startsOn ?? null, endsOn: body.endsOn ?? null,
        isActive: true, createdAt: new Date(), deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id };
    });
  }

  /** Accrues rebate from invoiced net sales in the period. Queries do the revenue rollup; ORM stores the accrual. */
  async accrueRebates(actor: Actor, workspaceId: string, body: z.infer<typeof accrueBody>) {
    return this.orm.run(async (tx) => {
      await this.scope(tx, actor, workspaceId, S.rebates);
      if (body.periodEnd < body.periodStart) throw new ValidationError({ periodEnd: 'The period end is before the start' });
      const programs = await tx.em.find(SlsRebateProgramRecord, { where: { workspaceId, deletedAt: IsNull(), isActive: true } });
      let created = 0;
      for (const program of programs) {
        const rows = await tx.sql.query<{ companyId: string; revenue: number }>(
          `SELECT v.company_id AS "companyId", coalesce(sum(l.net_amount), 0)::float AS revenue
             FROM crm_invoices v
             JOIN sls_invoice_lines l ON l.invoice_id = v.id
            WHERE v.workspace_id = $1 AND v.status IN ('sent','paid') AND v.deleted_at IS NULL
              AND coalesce(v.issued_on, v.created_at::date) BETWEEN $2 AND $3
              AND ($4::uuid IS NULL OR v.company_id = $4)
              AND ($5::uuid IS NULL OR l.item_id = $5)
              AND v.company_id IS NOT NULL
            GROUP BY v.company_id`,
          [workspaceId, body.periodStart, body.periodEnd, program.companyId, program.itemId],
        );
        for (const row of rows) {
          if (row.revenue + 1e-9 < num(program.minRevenue)) continue;
          const existing = await tx.em.findOne(SlsRebateAccrualRecord, {
            where: { programId: program.id, companyId: row.companyId, periodStart: body.periodStart, periodEnd: body.periodEnd },
          });
          if (existing) continue;
          await tx.em.save(tx.em.create(SlsRebateAccrualRecord, {
            id: randomUUID(), workspaceId, programId: program.id, companyId: row.companyId,
            periodStart: body.periodStart, periodEnd: body.periodEnd, revenue: String(money(row.revenue)),
            amount: String(money(row.revenue * num(program.ratePct) / 100)), status: 'accrued',
            creditNoteId: null, createdAt: new Date(), settledAt: null,
          }));
          created += 1;
        }
      }
      return { created };
    });
  }

  async settleRebate(actor: Actor, workspaceId: string, id: string) {
    return this.orm.run(async (tx) => {
      const scope = await this.access.scope(tx.sql, actor, workspaceId, S.rebates, [S.creditNotes]);
      const row = await tx.em.findOne(SlsRebateAccrualRecord, { where: { id, workspaceId } });
      if (!row) throw new NotFoundError('Rebate accrual', id);
      if (row.status !== 'accrued') throw new ConflictError('SLS_REBATE_STATE', 'Only an accrued rebate can be settled');
      const creditNoteId = await issueCreditNote(tx.sql, scope, {
        companyId: row.companyId,
        reason: 'Customer rebate',
        notes: `Rebate ${row.periodStart} to ${row.periodEnd}`,
        lines: [{ itemId: null, description: 'Volume rebate', quantity: 1, unitPrice: num(row.amount), taxRate: 0 }],
      });
      row.status = 'settled';
      row.creditNoteId = creditNoteId;
      row.settledAt = new Date();
      await tx.em.save(row);
      return { id, status: row.status, creditNoteId };
    });
  }

  /** Customer statement: open invoices, unapplied credit and the early-pay offer still available. */
  async statement(actor: Actor, workspaceId: string, companyId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.statements);
      await this.requireCompany(tx, workspaceId, companyId);
      const [company] = await tx.sql.query<{ name: string }>(`SELECT name FROM crm_companies WHERE id = $1`, [companyId]);
      const [terms] = await tx.sql.query<{ pct: number; days: number }>(
        `SELECT early_pay_discount_pct::float AS pct, early_pay_days AS days FROM sls_customer_terms WHERE company_id = $1`,
        [companyId],
      );
      const invoices = await tx.sql.query(
        `SELECT id, invoice_number AS number, status, issued_on::text AS "issuedOn", due_on::text AS "dueOn",
                amount::float AS amount, amount_paid::float AS "amountPaid", (amount - amount_paid)::float AS outstanding, currency,
                sales_order_id AS "orderId",
                CASE
                  WHEN status = 'sent' AND $3::int > 0 AND coalesce(issued_on, created_at::date) + $3::int >= current_date
                    THEN round((amount - amount_paid) * $2::numeric / 100, 2)
                  ELSE 0
                END::float AS "earlyPaySaving"
           FROM crm_invoices
          WHERE company_id = $1 AND workspace_id = $4 AND deleted_at IS NULL AND status IN ('sent','paid')
          ORDER BY issued_on DESC NULLS LAST
          LIMIT 50`,
        [companyId, terms?.pct ?? 0, terms?.days ?? 0, workspaceId],
      );
      const credits = await tx.sql.query(
        `SELECT id, number, total::float AS total, (total - amount_applied)::float AS open, status
           FROM sls_credit_notes WHERE company_id = $1 AND workspace_id = $2 AND status = 'issued'
          ORDER BY issued_on DESC LIMIT 20`,
        [companyId, workspaceId],
      );
      const outstanding = invoices.reduce((sum, row) => sum + Number(row.outstanding ?? 0), 0);
      const aging = await tx.sql.query<{ current: number; d30: number; d60: number; older: number }>(
        `SELECT
            coalesce(sum(amount - amount_paid) FILTER (WHERE due_on >= current_date), 0)::float AS current,
            coalesce(sum(amount - amount_paid) FILTER (WHERE due_on < current_date AND due_on >= current_date - 30), 0)::float AS d30,
            coalesce(sum(amount - amount_paid) FILTER (WHERE due_on < current_date - 30 AND due_on >= current_date - 60), 0)::float AS d60,
            coalesce(sum(amount - amount_paid) FILTER (WHERE due_on < current_date - 60), 0)::float AS older
           FROM crm_invoices
          WHERE company_id = $1 AND workspace_id = $2 AND status = 'sent' AND deleted_at IS NULL`,
        [companyId, workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        companyId,
        customerName: company?.name ?? 'Customer',
        earlyPay: { discountPct: terms?.pct ?? 0, days: terms?.days ?? 0 },
        outstanding: money(outstanding),
        aging: aging[0] ?? { current: 0, d30: 0, d60: 0, older: 0 },
        invoices,
        credits,
      };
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

  /** Cash leakage ranked by money still trapped: delivered and unbilled, late promises, and overdue receivables. */
  async leakage(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.leakage);
      const unbilled = await tx.sql.query(
        `SELECT o.id, o.number, o.company_id AS "companyId", c.name AS "customerName",
                coalesce(sum(CASE WHEN l.quantity > 0 THEN greatest(l.delivered_qty - coalesce((
                  SELECT sum(il.quantity) FROM sls_invoice_lines il JOIN crm_invoices v ON v.id = il.invoice_id
                   WHERE il.order_line_id = l.id AND v.status <> 'void' AND v.deleted_at IS NULL), 0), 0)
                  * (l.net_amount + l.tax_amount) / l.quantity ELSE 0 END), 0)::float AS amount
           FROM sls_orders o
           JOIN sls_order_lines l ON l.order_id = o.id
           JOIN crm_companies c ON c.id = o.company_id
          WHERE o.workspace_id = $1 AND o.status IN ('confirmed','completed')
          GROUP BY o.id, o.number, o.company_id, c.name
         HAVING coalesce(sum(CASE WHEN l.quantity > 0 THEN greatest(l.delivered_qty - coalesce((
                  SELECT sum(il.quantity) FROM sls_invoice_lines il JOIN crm_invoices v ON v.id = il.invoice_id
                   WHERE il.order_line_id = l.id AND v.status <> 'void' AND v.deleted_at IS NULL), 0), 0)
                  * (l.net_amount + l.tax_amount) / l.quantity ELSE 0 END), 0) > 0.005
          ORDER BY amount DESC
          LIMIT 20`,
        [workspaceId],
      );
      const late = await tx.sql.query(
        `SELECT o.id, o.number, o.company_id AS "companyId", c.name AS "customerName", o.promised_date::text AS "promisedDate", o.total::float AS amount
           FROM sls_orders o JOIN crm_companies c ON c.id = o.company_id
          WHERE o.workspace_id = $1 AND o.status = 'confirmed' AND o.promised_date < current_date
            AND EXISTS (SELECT 1 FROM sls_order_lines l WHERE l.order_id = o.id AND l.delivered_qty < l.quantity)
          ORDER BY o.promised_date
          LIMIT 20`,
        [workspaceId],
      );
      const overdue = await tx.sql.query(
        `SELECT v.id, v.invoice_number AS number, v.company_id AS "companyId", c.name AS "customerName", (v.amount - v.amount_paid)::float AS amount,
                greatest(current_date - v.due_on, 0)::int AS "daysOverdue",
                EXISTS (SELECT 1 FROM sls_collection_cases s WHERE s.invoice_id = v.id AND s.status <> 'closed') AS "hasCase"
           FROM crm_invoices v LEFT JOIN crm_companies c ON c.id = v.company_id
          WHERE v.workspace_id = $1 AND v.status = 'sent' AND v.deleted_at IS NULL AND v.due_on < current_date AND v.amount > v.amount_paid
          ORDER BY (v.amount - v.amount_paid) * greatest(current_date - v.due_on, 1) DESC
          LIMIT 20`,
        [workspaceId],
      );
      const trapped = money(
        unbilled.reduce((sum, row) => sum + Number(row.amount ?? 0), 0)
        + overdue.reduce((sum, row) => sum + Number(row.amount ?? 0), 0),
      );
      return { currency: scope.settings.baseCurrency.toUpperCase(), trapped, unbilled, late, overdue };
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

  private async retotal(tx: OrmTx, orderId: string) {
    const [totals] = await tx.sql.query<{ subtotal: number; discount: number; tax: number }>(
      `SELECT coalesce(sum(net_amount), 0)::float AS subtotal,
              coalesce(sum(quantity * unit_price - net_amount), 0)::float AS discount,
              coalesce(sum(tax_amount), 0)::float AS tax
         FROM sls_order_lines WHERE order_id = $1`,
      [orderId],
    );
    await tx.sql.query(
      `UPDATE sls_orders SET subtotal = $2, discount_total = $3, tax_total = $4,
              total = $2::numeric + $4::numeric + freight_amount + surcharge_amount, updated_at = now()
        WHERE id = $1`,
      [orderId, totals?.subtotal ?? 0, totals?.discount ?? 0, totals?.tax ?? 0],
    );
  }

  private async requireCompany(tx: OrmTx, workspaceId: string, companyId: string) {
    const [row] = await tx.sql.query<{ id: string }>(`SELECT id FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [companyId, workspaceId]);
    if (!row) throw new NotFoundError('Customer', companyId);
  }

  private async requireItem(tx: OrmTx, workspaceId: string, itemId: string) {
    const [row] = await tx.sql.query<{ id: string }>(`SELECT id FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [itemId, workspaceId]);
    if (!row) throw new NotFoundError('Item', itemId);
  }

  private async requireDraft(tx: OrmTx, workspaceId: string, id: string) {
    const [row] = await tx.sql.query<{ status: string }>(`SELECT status FROM sls_orders WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Sales order', id);
    if (row.status !== 'draft') throw new ConflictError('SLS_ORDER_LOCKED', 'This action is only available on a draft order');
  }

  private async companyNames(tx: OrmTx, ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = await tx.sql.query<{ id: string; name: string }>(`SELECT id, name FROM crm_companies WHERE id = ANY($1::uuid[])`, [ids]);
    return new Map(rows.map((row) => [row.id, row.name]));
  }
}

export type { SupplyScope };
