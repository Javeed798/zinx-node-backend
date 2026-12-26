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
import { APPROVAL_TYPES, audit, contains, money, nextNumber, pageFrom, paged, Params, qty, SUPPLY_SLUGS, todayIso } from '../common.js';
import { auditOf, pageLink, type SupplyContext } from '../context.js';
import type { PurchaseOrderService } from './po.service.js';

const S = SUPPLY_SLUGS;
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const currency = z.string().trim().length(3).toUpperCase();

const priceLine = z.object({
  itemId: uuid,
  vendorSku: optText(120),
  minQty: z.coerce.number().min(0).max(1e9).default(0),
  unitPrice: z.coerce.number().min(0).max(1e12),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  leadTimeDays: z.number().int().min(0).max(730).nullable().optional(),
});

export const priceListBody = z.object({
  vendorId: uuid,
  name: z.string().trim().min(2).max(200),
  currency: currency.optional(),
  validFrom: isoDate,
  validTo: isoDate.nullable().optional(),
  notes: optText(5000),
  lines: z.array(priceLine).max(5000).default([]),
});
export const priceListPatch = priceListBody.omit({ vendorId: true }).partial();
export const priceLinesBody = z.object({ lines: z.array(priceLine).max(5000) });
export const priceListQuery = z.object({
  status: z.string().trim().max(40).optional(),
  statuses: z.string().trim().max(200).optional(),
  vendorId: uuid.optional(),
  itemId: uuid.optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
});
export const offersQuery = z.object({ itemId: uuid, quantity: z.coerce.number().positive().max(1e9).default(1), on: isoDate.optional() });

const agreementLine = z.object({
  itemId: uuid,
  description: z.string().trim().min(1).max(500).optional(),
  unitPrice: z.coerce.number().min(0).max(1e12),
  discountPct: z.coerce.number().min(0).max(100).default(0),
  committedQty: z.coerce.number().positive().max(1e9).nullable().optional(),
  minReleaseQty: z.coerce.number().min(0).max(1e9).default(0),
});

export const agreementBody = z.object({
  vendorId: uuid,
  contractId: optUuid,
  title: z.string().trim().min(3).max(200),
  kind: z.enum(['quantity', 'amount']).default('quantity'),
  currency: currency.optional(),
  startDate: isoDate,
  endDate: isoDate,
  committedAmount: z.coerce.number().positive().max(1e13).nullable().optional(),
  paymentTerms: optText(300),
  paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
  deliveryWarehouseId: optUuid,
  notes: optText(5000),
  submit: z.boolean().default(false),
  lines: z.array(agreementLine).min(1).max(500),
});
export const agreementPatch = agreementBody.omit({ vendorId: true, submit: true }).partial();
export const agreementQuery = priceListQuery.omit({ itemId: true });
export const releaseBody = z.object({
  expectedDeliveryDate: isoDate.nullable().optional(),
  deliveryWarehouseId: optUuid,
  notes: optText(2000),
  submit: z.boolean().default(false),
  lines: z.array(z.object({ agreementLineId: uuid, quantity: z.coerce.number().positive().max(1e9) })).min(1).max(500),
});

/** A purchasable price for one item from one source, valid on the lookup date. */
export type PriceOffer = {
  itemId: string;
  vendorId: string;
  vendorName: string;
  source: 'agreement' | 'price_list';
  sourceId: string;
  sourceNumber: string;
  sourceLineId: string;
  minQty: number;
  unitPrice: number;
  discountPct: number;
  netPrice: number;
  currency: string;
  leadTimeDays: number | null;
  validTo: string | null;
  remainingQty: number | null;
};

/**
 * Every live offer for a set of items in two statements: active price-list breaks and
 * active blanket agreement lines that still have commitment left, both from active vendors.
 */
export async function priceOffers(tx: SqlExecutor, workspaceId: string, itemIds: readonly string[], onDate: string = todayIso()): Promise<Map<string, PriceOffer[]>> {
  const out = new Map<string, PriceOffer[]>();
  if (itemIds.length === 0) return out;
  const push = (o: PriceOffer) => {
    const list = out.get(o.itemId);
    if (list) list.push(o);
    else out.set(o.itemId, [o]);
  };
  const lists = await tx.query<PriceOffer>(
    `SELECT l.item_id AS "itemId", p.vendor_id AS "vendorId", v.name AS "vendorName", 'price_list' AS source, p.id AS "sourceId", p.number AS "sourceNumber",
            l.id AS "sourceLineId", l.min_qty::float AS "minQty", l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct",
            (l.unit_price * (1 - l.discount_pct / 100))::float AS "netPrice", p.currency, coalesce(l.lead_time_days, i.lead_time_days) AS "leadTimeDays",
            p.valid_to::text AS "validTo", NULL::float AS "remainingQty"
       FROM scm_price_list_lines l JOIN scm_price_lists p ON p.id = l.price_list_id JOIN scm_vendors v ON v.id = p.vendor_id
       JOIN scm_items i ON i.id = l.item_id
      WHERE p.workspace_id = $1 AND l.item_id = ANY($2::uuid[]) AND p.status = 'active' AND v.status = 'active' AND v.deleted_at IS NULL
        AND p.valid_from <= $3::date AND (p.valid_to IS NULL OR p.valid_to >= $3::date)`,
    [workspaceId, itemIds, onDate],
  );
  lists.forEach(push);
  const agreements = await tx.query<PriceOffer>(
    `SELECT al.item_id AS "itemId", a.vendor_id AS "vendorId", v.name AS "vendorName", 'agreement' AS source, a.id AS "sourceId", a.number AS "sourceNumber",
            al.id AS "sourceLineId", al.min_release_qty::float AS "minQty", al.unit_price::float AS "unitPrice", al.discount_pct::float AS "discountPct",
            (al.unit_price * (1 - al.discount_pct / 100))::float AS "netPrice", a.currency, i.lead_time_days AS "leadTimeDays", a.end_date::text AS "validTo",
            CASE WHEN al.committed_qty IS NULL THEN NULL ELSE (al.committed_qty - coalesce(rel.qty, 0))::float END AS "remainingQty"
       FROM scm_agreement_lines al JOIN scm_purchase_agreements a ON a.id = al.agreement_id JOIN scm_vendors v ON v.id = a.vendor_id
       JOIN scm_items i ON i.id = al.item_id
       LEFT JOIN LATERAL (${RELEASED_SQL('al.id')}) rel ON true
      WHERE a.workspace_id = $1 AND al.item_id = ANY($2::uuid[]) AND a.status = 'active' AND v.status = 'active' AND v.deleted_at IS NULL
        AND a.start_date <= $3::date AND a.end_date >= $3::date
        AND (al.committed_qty IS NULL OR al.committed_qty > coalesce(rel.qty, 0))`,
    [workspaceId, itemIds, onDate],
  );
  agreements.forEach(push);
  return out;
}

/** Quantity and net value still live on POs released against an agreement line (cancelled or rejected POs give it back). */
function RELEASED_SQL(lineRef: string): string {
  return `SELECT sum(pl.quantity)::float AS qty, sum(pl.quantity * pl.unit_price * (1 - pl.discount_pct / 100))::float AS amount
            FROM scm_agreement_release_lines rl JOIN scm_po_lines pl ON pl.id = rl.po_line_id JOIN scm_purchase_orders p ON p.id = pl.po_id
           WHERE rl.agreement_line_id = ${lineRef} AND pl.status <> 'cancelled' AND p.status NOT IN ('cancelled','rejected') AND p.deleted_at IS NULL`;
}

/**
 * Source determination for a quantity: offers whose break or minimum release fits the quantity,
 * in the preferred currency first, committed agreements before catalogue prices (consume what was
 * negotiated), then lowest net price, then shortest lead time. For price lists only the highest
 * break at or below the quantity applies.
 */
export function bestOffer(offers: readonly PriceOffer[], quantity: number, preferredCurrency: string): PriceOffer | null {
  const usable = new Map<string, PriceOffer>();
  for (const o of offers) {
    if (o.minQty > quantity + 1e-9) continue;
    if (o.remainingQty !== null && o.remainingQty < quantity - 1e-9) continue;
    const key = `${o.source}:${o.sourceId}`;
    const current = usable.get(key);
    if (!current || o.minQty > current.minQty) usable.set(key, o);
  }
  const ranked = [...usable.values()].sort(
    (a, b) =>
      Number(b.currency === preferredCurrency) - Number(a.currency === preferredCurrency) ||
      Number(b.source === 'agreement') - Number(a.source === 'agreement') ||
      a.netPrice - b.netPrice ||
      (a.leadTimeDays ?? 9999) - (b.leadTimeDays ?? 9999) ||
      (a.sourceNumber < b.sourceNumber ? -1 : 1),
  );
  return ranked[0] ?? null;
}

type AgreementRow = {
  id: string; number: string; status: string; vendorId: string; kind: 'quantity' | 'amount'; currency: string; startDate: string; endDate: string;
  committedAmount: number | null; paymentTerms: string | null; paymentTermsDays: number | null; deliveryWarehouseId: string | null; title: string;
};

export class SourcingService {
  constructor(
    private readonly ctx: SupplyContext,
    private readonly pos: PurchaseOrderService,
  ) {}

  private scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string) {
    return this.ctx.access.scope(tx, actor, workspaceId, slug);
  }

  private async assertVendor(tx: SqlExecutor, workspaceId: string, vendorId: string) {
    const rows = await tx.query<{ status: string; name: string; currency: string | null }>(
      `SELECT status, name, currency FROM scm_vendors WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [vendorId, workspaceId],
    );
    const v = rows[0];
    if (!v) throw new ValidationError({ vendorId: 'Unknown vendor' });
    if (['blocked', 'inactive', 'rejected'].includes(v.status)) throw new ConflictError('VENDOR_NOT_ACTIVE', `${v.name} is ${v.status}`);
    return v;
  }

  /** Every item must exist in this workspace and be purchasable (services included, deleted items not). */
  private async assertItems(tx: SqlExecutor, workspaceId: string, itemIds: readonly string[], field = 'lines') {
    const unique = [...new Set(itemIds)];
    if (unique.length === 0) return new Map<string, { name: string; sku: string }>();
    const rows = await tx.query<{ id: string; name: string; sku: string }>(
      `SELECT id, name, sku FROM scm_items WHERE id = ANY($1::uuid[]) AND workspace_id = $2 AND deleted_at IS NULL`,
      [unique, workspaceId],
    );
    if (rows.length !== unique.length) throw new ValidationError({ [field]: 'One or more items are unknown in this workspace' });
    return new Map(rows.map((r) => [r.id, r]));
  }

  // --- Price lists -----------------------------------------------------------------------
  async priceLists(actor: Actor, workspaceId: string, query: z.infer<typeof priceListQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.requireAny(scope, [S.priceLists, S.purchaseOrders, S.requisitions]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['p.workspace_id = $1'];
      const statuses = (query.statuses ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (query.status === 'expired') where.push(`p.status = 'active' AND p.valid_to < CURRENT_DATE`);
      else if (statuses.length === 1) where.push(`p.status = ${p.add(statuses[0])}`);
      else if (statuses.length > 1) where.push(`p.status = ANY(${p.add(statuses)}::text[])`);
      else if (query.status) where.push(`p.status = ${p.add(query.status)}`);
      if (query.vendorId) where.push(`p.vendor_id = ${p.add(query.vendorId)}`);
      if (query.itemId) where.push(`EXISTS (SELECT 1 FROM scm_price_list_lines x WHERE x.price_list_id = p.id AND x.item_id = ${p.add(query.itemId)})`);
      if (query.q) where.push(`(p.name ILIKE ${p.add(contains(query.q))} OR p.number ILIKE $${p.values.length} OR v.name ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT p.id, p.number, p.name, p.status, p.currency, p.valid_from::text AS "validFrom", p.valid_to::text AS "validTo",
                p.vendor_id AS "vendorId", v.name AS "vendorName", p.activated_at AS "activatedAt", p.updated_at AS "updatedAt",
                (p.status = 'active' AND p.valid_to IS NOT NULL AND p.valid_to < CURRENT_DATE) AS expired,
                (p.status = 'active' AND p.valid_to IS NOT NULL AND p.valid_to BETWEEN CURRENT_DATE AND CURRENT_DATE + 30) AS "expiringSoon",
                (SELECT count(*)::int FROM scm_price_list_lines l WHERE l.price_list_id = p.id) AS "lineCount",
                (SELECT count(DISTINCT l.item_id)::int FROM scm_price_list_lines l WHERE l.price_list_id = p.id) AS "itemCount",
                count(*) OVER()::int AS "totalCount"
           FROM scm_price_lists p JOIN scm_vendors v ON v.id = p.vendor_id
          WHERE ${where.join(' AND ')}
          ORDER BY (p.status = 'active') DESC, p.valid_from DESC, p.number DESC LIMIT ${page.pageSize} OFFSET ${page.offset}`,
        p.values,
      );
      const live = await tx.query<{ vendorId: string; itemCount: number; lineCount: number; expiringSoon: boolean }>(
        `SELECT p.vendor_id AS "vendorId",
                (SELECT count(DISTINCT l.item_id)::int FROM scm_price_list_lines l WHERE l.price_list_id = p.id) AS "itemCount",
                (SELECT count(*)::int FROM scm_price_list_lines l WHERE l.price_list_id = p.id) AS "lineCount",
                (p.valid_to IS NOT NULL AND p.valid_to BETWEEN CURRENT_DATE AND CURRENT_DATE + 30) AS "expiringSoon"
           FROM scm_price_lists p WHERE p.workspace_id = $1 AND p.status = 'active'`,
        [workspaceId],
      );
      const [drafts] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_price_lists WHERE workspace_id = $1 AND status = 'draft'`, [workspaceId]);
      return {
        ...paged(rows.map(({ totalCount: _t, ...r }) => r), Number(rows[0]?.totalCount ?? 0), page),
        summary: {
          live: live.length,
          vendors: new Set(live.map((l) => l.vendorId)).size,
          items: live.reduce((s, l) => s + l.itemCount, 0),
          breaks: live.reduce((s, l) => s + l.lineCount, 0),
          expiring: live.filter((l) => l.expiringSoon).length,
          drafts: drafts?.n ?? 0,
        },
      };
    });
  }

  async priceList(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.requireAny(scope, [S.priceLists, S.purchaseOrders, S.requisitions]);
      return this.priceListDetail(tx, workspaceId, id);
    });
  }

  private async priceListDetail(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT p.id, p.number, p.name, p.status, p.currency, p.valid_from::text AS "validFrom", p.valid_to::text AS "validTo", p.notes,
              p.vendor_id AS "vendorId", v.name AS "vendorName", p.activated_at AS "activatedAt", p.created_at AS "createdAt", p.updated_at AS "updatedAt"
         FROM scm_price_lists p JOIN scm_vendors v ON v.id = p.vendor_id WHERE p.id = $1 AND p.workspace_id = $2`,
      [id, workspaceId],
    );
    const head = rows[0];
    if (!head) throw new NotFoundError('Price list', id);
    const lines = await tx.query(
      `SELECT l.id, l.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, l.vendor_sku AS "vendorSku", l.min_qty::float AS "minQty",
              l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", (l.unit_price * (1 - l.discount_pct / 100))::float AS "netPrice",
              l.lead_time_days AS "leadTimeDays", i.last_purchase_price::float AS "lastPurchasePrice"
         FROM scm_price_list_lines l JOIN scm_items i ON i.id = l.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE l.price_list_id = $1 ORDER BY i.sku, l.min_qty`,
      [id],
    );
    return { ...head, lines };
  }

  async createPriceList(actor: Actor, workspaceId: string, input: z.infer<typeof priceListBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.require(scope, S.priceLists, AccessLevel.WRITE);
      const vendor = await this.assertVendor(tx, workspaceId, input.vendorId);
      this.assertDates(input.validFrom, input.validTo ?? null);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'price_list', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_price_lists (id, organization_id, workspace_id, number, vendor_id, name, currency, valid_from, valid_to, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, scope.organizationId, workspaceId, number, input.vendorId, input.name, input.currency ?? vendor.currency ?? scope.settings.baseCurrency,
          input.validFrom, input.validTo ?? null, input.notes ?? null, scope.userId],
      );
      await this.writePriceLines(tx, workspaceId, id, input.lines);
      await auditOf(tx, scope, 'price_list', id, 'created', { vendorId: input.vendorId, lines: input.lines.length }, number);
      return { id, number };
    });
  }

  private assertDates(from: string, to: string | null) {
    if (to && to < from) throw new ValidationError({ validTo: 'The end date must be on or after the start date' });
  }

  /** Replaces every break on a list in one delete + one bulk insert; duplicate (item, break) pairs are rejected up front. */
  private async writePriceLines(tx: SqlExecutor, workspaceId: string, priceListId: string, lines: z.infer<typeof priceLine>[]) {
    const seen = new Set<string>();
    lines.forEach((l, index) => {
      const key = `${l.itemId}|${qty(l.minQty)}`;
      if (seen.has(key)) throw new ValidationError({ [`lines.${index}.minQty`]: 'This item already has a price at that quantity break' });
      seen.add(key);
    });
    await this.assertItems(tx, workspaceId, lines.map((l) => l.itemId));
    await tx.query(`DELETE FROM scm_price_list_lines WHERE price_list_id = $1`, [priceListId]);
    await bulkInsert(
      tx,
      'scm_price_list_lines',
      ['id', 'price_list_id', 'workspace_id', 'item_id', 'vendor_sku', 'min_qty', 'unit_price', 'discount_pct', 'lead_time_days'],
      lines.map((l) => [randomUUID(), priceListId, workspaceId, l.itemId, l.vendorSku ?? null, qty(l.minQty), l.unitPrice, l.discountPct, l.leadTimeDays ?? null]),
    );
  }

  private async lockPriceList(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; number: string; status: string; vendorId: string; validFrom: string; validTo: string | null }>(
      `SELECT id, number, status, vendor_id AS "vendorId", valid_from::text AS "validFrom", valid_to::text AS "validTo"
         FROM scm_price_lists WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Price list', id);
    return row;
  }

  /** Drafts are fully editable; an active list can only have its end date and notes changed, so issued prices stay traceable. */
  async updatePriceList(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof priceListPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.require(scope, S.priceLists, AccessLevel.UPDATE);
      const list = await this.lockPriceList(tx, workspaceId, id);
      if (list.status === 'archived') throw new ConflictError('PRICE_LIST_STATE', `${list.number} is archived`);
      const locked = list.status === 'active';
      if (locked && (input.lines !== undefined || input.validFrom !== undefined || input.currency !== undefined)) {
        throw new ConflictError('PRICE_LIST_ACTIVE', 'Active price lists keep their prices; archive this one and activate a new list to change them');
      }
      const validFrom = input.validFrom ?? list.validFrom;
      const validTo = input.validTo === undefined ? list.validTo : input.validTo;
      this.assertDates(validFrom, validTo);
      await tx.query(
        `UPDATE scm_price_lists SET name = coalesce($3, name), currency = coalesce($4, currency), valid_from = $5, valid_to = $6,
                notes = CASE WHEN $7::boolean THEN $8 ELSE notes END, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, input.name ?? null, input.currency ?? null, validFrom, validTo, input.notes !== undefined, input.notes ?? null],
      );
      if (input.lines !== undefined) await this.writePriceLines(tx, workspaceId, id, input.lines);
      if (locked) await this.assertNoOverlap(tx, workspaceId, id);
      await auditOf(tx, scope, 'price_list', id, 'updated', { fields: Object.keys(input) }, list.number);
      return { id };
    });
  }

  async replacePriceLines(actor: Actor, workspaceId: string, id: string, lines: z.infer<typeof priceLine>[]) {
    return this.updatePriceList(actor, workspaceId, id, { lines });
  }

  /**
   * Two active lists from the same vendor may not price the same item at the same break over
   * overlapping dates — otherwise "the vendor's price" would be ambiguous.
   */
  private async assertNoOverlap(tx: SqlExecutor, workspaceId: string, id: string) {
    const clash = await tx.query<{ number: string; sku: string; minQty: number }>(
      `SELECT o.number, i.sku, ol.min_qty::float AS "minQty"
         FROM scm_price_lists p JOIN scm_price_list_lines l ON l.price_list_id = p.id
         JOIN scm_price_lists o ON o.vendor_id = p.vendor_id AND o.id <> p.id AND o.status = 'active' AND o.workspace_id = p.workspace_id
         JOIN scm_price_list_lines ol ON ol.price_list_id = o.id AND ol.item_id = l.item_id AND ol.min_qty = l.min_qty
         JOIN scm_items i ON i.id = l.item_id
        WHERE p.id = $1 AND p.workspace_id = $2
          AND daterange(p.valid_from, p.valid_to, '[]') && daterange(o.valid_from, o.valid_to, '[]')
        LIMIT 1`,
      [id, workspaceId],
    );
    const c = clash[0];
    if (c) throw new ConflictError('PRICE_LIST_OVERLAP', `${c.number} already prices ${c.sku} at quantity ${c.minQty} for overlapping dates`, { conflictsWith: c.number });
  }

  async activatePriceList(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.require(scope, S.priceLists, AccessLevel.UPDATE);
      const list = await this.lockPriceList(tx, workspaceId, id);
      if (list.status !== 'draft') throw new ConflictError('PRICE_LIST_STATE', `${list.number} is ${list.status}`);
      const vendor = await this.assertVendor(tx, workspaceId, list.vendorId);
      if (vendor.status !== 'active') throw new ConflictError('VENDOR_NOT_ACTIVE', `${vendor.name} must be approved before its prices can be used`);
      const lines = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_price_list_lines WHERE price_list_id = $1`, [id]);
      if ((lines[0]?.n ?? 0) === 0) throw new ValidationError({ lines: 'Add at least one price before activating' });
      // Serialise activations per vendor so two overlapping drafts cannot both pass the overlap check.
      await tx.query(`SELECT id FROM scm_vendors WHERE id = $1 FOR UPDATE`, [list.vendorId]);
      await this.assertNoOverlap(tx, workspaceId, id);
      await tx.query(`UPDATE scm_price_lists SET status = 'active', activated_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'price_list', id, 'activated', {}, list.number);
      return { id, status: 'active' };
    });
  }

  async archivePriceList(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.require(scope, S.priceLists, AccessLevel.UPDATE);
      const list = await this.lockPriceList(tx, workspaceId, id);
      if (list.status === 'archived') return { id, status: 'archived' };
      await tx.query(`UPDATE scm_price_lists SET status = 'archived', updated_at = now() WHERE id = $1`, [id]);
      await auditOf(tx, scope, 'price_list', id, 'archived', {}, list.number);
      return { id, status: 'archived' };
    });
  }

  /** Every offer for an item, ranked, with the one source determination would pick for the quantity. */
  async offers(actor: Actor, workspaceId: string, query: z.infer<typeof offersQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.priceLists);
      this.ctx.access.requireAny(scope, [S.priceLists, S.agreements, S.purchaseOrders, S.requisitions]);
      await this.assertItems(tx, workspaceId, [query.itemId], 'itemId');
      const on = query.on ?? todayIso();
      const offers = (await priceOffers(tx, workspaceId, [query.itemId], on)).get(query.itemId) ?? [];
      const best = bestOffer(offers, query.quantity, scope.settings.baseCurrency);
      const item = await tx.query<{ lastPurchasePrice: number; standardCost: number }>(
        `SELECT last_purchase_price::float AS "lastPurchasePrice", standard_cost::float AS "standardCost" FROM scm_items WHERE id = $1`,
        [query.itemId],
      );
      const sorted = [...offers].sort((a, b) => a.netPrice - b.netPrice || a.minQty - b.minQty);
      return {
        itemId: query.itemId,
        quantity: query.quantity,
        on,
        best,
        offers: sorted.map((o) => ({ ...o, applies: o.minQty <= query.quantity && (o.remainingQty === null || o.remainingQty >= query.quantity) })),
        lastPurchasePrice: item[0]?.lastPurchasePrice ?? null,
        standardCost: item[0]?.standardCost ?? null,
        savingsVsLast: best && item[0]?.lastPurchasePrice ? money((item[0].lastPurchasePrice - best.netPrice) * query.quantity) : null,
      };
    });
  }

  // --- Blanket purchase agreements ---------------------------------------------------------
  async agreements(actor: Actor, workspaceId: string, query: z.infer<typeof agreementQuery>) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.requireAny(scope, [S.agreements, S.purchaseOrders]);
      const page = pageFrom(query);
      const p = new Params([workspaceId]);
      const where = ['a.workspace_id = $1'];
      const statuses = (query.statuses ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (query.status === 'expired') where.push(`a.status = 'active' AND a.end_date < CURRENT_DATE`);
      else if (statuses.length === 1) where.push(`a.status = ${p.add(statuses[0])}`);
      else if (statuses.length > 1) where.push(`a.status = ANY(${p.add(statuses)}::text[])`);
      else if (query.status) where.push(`a.status = ${p.add(query.status)}`);
      if (query.vendorId) where.push(`a.vendor_id = ${p.add(query.vendorId)}`);
      if (query.q) where.push(`(a.title ILIKE ${p.add(contains(query.q))} OR a.number ILIKE $${p.values.length} OR v.name ILIKE $${p.values.length})`);
      const rows = await tx.query<Record<string, unknown>>(
        `WITH page AS (
           SELECT a.id, count(*) OVER()::int AS "totalCount" FROM scm_purchase_agreements a JOIN scm_vendors v ON v.id = a.vendor_id
            WHERE ${where.join(' AND ')}
            ORDER BY (a.status = 'active') DESC, a.end_date, a.number DESC LIMIT ${page.pageSize} OFFSET ${page.offset})
         SELECT a.id, a.number, a.title, a.kind, a.status, a.currency, a.start_date::text AS "startDate", a.end_date::text AS "endDate",
                a.vendor_id AS "vendorId", v.name AS "vendorName", a.committed_amount::float AS "committedAmount",
                (a.status = 'active' AND a.end_date < CURRENT_DATE) AS expired,
                (SELECT count(*)::int FROM scm_agreement_lines l WHERE l.agreement_id = a.id) AS "lineCount",
                (SELECT count(*)::int FROM scm_agreement_releases r WHERE r.agreement_id = a.id) AS "releaseCount",
                coalesce(c.committed, 0)::float AS "committedValue", coalesce(c.released, 0)::float AS "releasedValue", pg."totalCount"
           FROM page pg JOIN scm_purchase_agreements a ON a.id = pg.id JOIN scm_vendors v ON v.id = a.vendor_id
           LEFT JOIN LATERAL (
             SELECT sum(l.committed_qty * l.unit_price * (1 - l.discount_pct / 100)) AS committed, sum(rel.amount) AS released
               FROM scm_agreement_lines l LEFT JOIN LATERAL (${RELEASED_SQL('l.id')}) rel ON true WHERE l.agreement_id = a.id) c ON true
          ORDER BY (a.status = 'active') DESC, a.end_date, a.number DESC`,
        p.values,
      );
      const items = rows.map(({ totalCount: _t, ...r }) => {
        const committed = r.kind === 'amount' ? Number(r.committedAmount ?? 0) : Number(r.committedValue ?? 0);
        const released = Number(r.releasedValue ?? 0);
        return { ...r, committedValue: committed || null, releasedValue: money(released), consumedPct: committed > 0 ? Math.round((released / committed) * 1000) / 10 : null };
      });
      const active = await tx.query<{ kind: string; committedAmount: number | null; committedValue: number; releasedValue: number; currency: string; expired: boolean }>(
        `SELECT a.kind, a.committed_amount::float AS "committedAmount", a.currency, (a.end_date < CURRENT_DATE) AS expired,
                coalesce(c.committed, 0)::float AS "committedValue", coalesce(c.released, 0)::float AS "releasedValue"
           FROM scm_purchase_agreements a
           LEFT JOIN LATERAL (
             SELECT sum(l.committed_qty * l.unit_price * (1 - l.discount_pct / 100)) AS committed, sum(rel.amount) AS released
               FROM scm_agreement_lines l LEFT JOIN LATERAL (${RELEASED_SQL('l.id')}) rel ON true WHERE l.agreement_id = a.id) c ON true
          WHERE a.workspace_id = $1 AND a.status = 'active'`,
        [workspaceId],
      );
      const tabs = await tx.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM scm_purchase_agreements WHERE workspace_id = $1 GROUP BY status`,
        [workspaceId],
      );
      const byStatus = Object.fromEntries(tabs.map((t) => [t.status, t.n]));
      const valued = active.map((a) => {
        const committed = a.kind === 'amount' ? Number(a.committedAmount ?? 0) : Number(a.committedValue ?? 0);
        return { committed, released: Number(a.releasedValue ?? 0), expired: a.expired, currency: a.currency };
      });
      const [pending] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_purchase_agreements WHERE workspace_id = $1 AND status = 'pending_approval'`, [workspaceId]);
      return {
        ...paged(items, Number(rows[0]?.totalCount ?? 0), page),
        summary: {
          active: valued.length,
          pending: pending?.n ?? 0,
          committed: valued.reduce((s, a) => s + a.committed, 0),
          released: valued.reduce((s, a) => s + a.released, 0),
          expiredOpen: valued.filter((a) => a.expired).length,
          currency: valued[0]?.currency ?? null,
          live: (byStatus.active ?? 0) + (byStatus.pending_approval ?? 0),
          drafts: (byStatus.draft ?? 0) + (byStatus.rejected ?? 0),
          ended: (byStatus.closed ?? 0) + (byStatus.cancelled ?? 0),
        },
      };
    });
  }

  async agreement(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.requireAny(scope, [S.agreements, S.purchaseOrders]);
      return this.agreementDetail(tx, workspaceId, id);
    });
  }

  private async agreementDetail(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<Record<string, unknown> & { kind: string; committedAmount: number | null }>(
      `SELECT a.id, a.number, a.title, a.kind, a.status, a.currency, a.start_date::text AS "startDate", a.end_date::text AS "endDate",
              a.vendor_id AS "vendorId", v.name AS "vendorName", a.contract_id AS "contractId", c.number AS "contractNumber",
              a.committed_amount::float AS "committedAmount", a.payment_terms AS "paymentTerms", a.payment_terms_days AS "paymentTermsDays",
              a.delivery_warehouse_id AS "deliveryWarehouseId", w.name AS "deliveryWarehouseName", a.notes, a.approved_at AS "approvedAt",
              a.closed_at AS "closedAt", a.close_reason AS "closeReason", a.approval_request_id AS "approvalRequestId", a.created_at AS "createdAt",
              (a.status = 'active' AND a.end_date < CURRENT_DATE) AS expired
         FROM scm_purchase_agreements a JOIN scm_vendors v ON v.id = a.vendor_id
         LEFT JOIN scm_contracts c ON c.id = a.contract_id LEFT JOIN scm_warehouses w ON w.id = a.delivery_warehouse_id
        WHERE a.id = $1 AND a.workspace_id = $2`,
      [id, workspaceId],
    );
    const head = rows[0];
    if (!head) throw new NotFoundError('Purchase agreement', id);
    const lines = await tx.query<Record<string, unknown> & { committedQty: number | null; releasedQty: number; releasedAmount: number }>(
      `SELECT l.id, l.line_no AS "lineNo", l.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, l.description,
              l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct", (l.unit_price * (1 - l.discount_pct / 100))::float AS "netPrice",
              l.committed_qty::float AS "committedQty", l.min_release_qty::float AS "minReleaseQty",
              coalesce(rel.qty, 0)::float AS "releasedQty", coalesce(rel.amount, 0)::float AS "releasedAmount"
         FROM scm_agreement_lines l JOIN scm_items i ON i.id = l.item_id JOIN scm_uoms u ON u.id = i.stock_uom_id
         LEFT JOIN LATERAL (${RELEASED_SQL('l.id')}) rel ON true
        WHERE l.agreement_id = $1 ORDER BY l.line_no`,
      [id],
    );
    const releases = await tx.query(
      `SELECT r.id, r.release_no AS "releaseNo", r.po_id AS "poId", p.number AS "poNumber", p.status AS "poStatus", p.total::float AS "poTotal",
              r.amount::float AS amount, r.created_at AS "createdAt", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
         FROM scm_agreement_releases r JOIN scm_purchase_orders p ON p.id = r.po_id LEFT JOIN core_users u ON u.id = r.created_by
        WHERE r.agreement_id = $1 ORDER BY r.release_no DESC`,
      [id],
    );
    const releasedValue = money(lines.reduce((s, l) => s + Number(l.releasedAmount), 0));
    const committedValue = head.kind === 'amount'
      ? Number(head.committedAmount ?? 0)
      : money(lines.reduce((s, l) => s + (l.committedQty ?? 0) * Number(l.netPrice), 0));
    return {
      ...head,
      committedValue: committedValue || null,
      releasedValue,
      remainingValue: committedValue ? money(Math.max(committedValue - releasedValue, 0)) : null,
      lines: lines.map((l) => ({ ...l, remainingQty: l.committedQty === null ? null : qty(Math.max(l.committedQty - l.releasedQty, 0)) })),
      releases,
    };
  }

  async createAgreement(actor: Actor, workspaceId: string, input: z.infer<typeof agreementBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.require(scope, S.agreements, AccessLevel.WRITE);
      const vendor = await this.assertVendor(tx, workspaceId, input.vendorId);
      const normal = await this.normaliseAgreement(tx, workspaceId, input);
      const id = randomUUID();
      const number = await nextNumber(tx, scope.organizationId, 'agreement', scope.settings.prefixes);
      await tx.query(
        `INSERT INTO scm_purchase_agreements (id, organization_id, workspace_id, number, vendor_id, contract_id, title, kind, currency, start_date, end_date,
                                              committed_amount, payment_terms, payment_terms_days, delivery_warehouse_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [id, scope.organizationId, workspaceId, number, input.vendorId, input.contractId ?? null, input.title, input.kind,
          input.currency ?? vendor.currency ?? scope.settings.baseCurrency, input.startDate, input.endDate,
          input.kind === 'amount' ? input.committedAmount : null, input.paymentTerms ?? null, input.paymentTermsDays ?? null,
          input.deliveryWarehouseId ?? null, input.notes ?? null, scope.userId],
      );
      await this.writeAgreementLines(tx, workspaceId, id, normal);
      await auditOf(tx, scope, 'purchase_agreement', id, 'created', { vendorId: input.vendorId, lines: normal.length }, number);
      if (input.submit) return { number, ...(await this.submitTx(tx, scope, id)) };
      return { id, number, status: 'draft' };
    });
  }

  private async normaliseAgreement(tx: SqlExecutor, workspaceId: string, input: Partial<z.infer<typeof agreementBody>>) {
    if (input.startDate && input.endDate && input.endDate < input.startDate) throw new ValidationError({ endDate: 'The end date must be on or after the start date' });
    if (input.kind === 'amount' && !input.committedAmount) throw new ValidationError({ committedAmount: 'Value agreements need a committed amount' });
    if (input.kind === 'quantity' && input.lines?.some((l) => !l.committedQty)) {
      throw new ValidationError({ lines: 'Quantity agreements need a committed quantity on every line' });
    }
    if (input.contractId) {
      const c = await tx.query(`SELECT 1 AS x FROM scm_contracts WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.contractId, workspaceId]);
      if (c.length === 0) throw new ValidationError({ contractId: 'Unknown contract' });
    }
    if (input.deliveryWarehouseId) {
      const w = await tx.query(`SELECT 1 AS x FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.deliveryWarehouseId, workspaceId]);
      if (w.length === 0) throw new ValidationError({ deliveryWarehouseId: 'Unknown warehouse' });
    }
    const lines = input.lines ?? [];
    const seen = new Set<string>();
    lines.forEach((l, index) => {
      if (seen.has(l.itemId)) throw new ValidationError({ [`lines.${index}.itemId`]: 'Each item can appear once per agreement' });
      seen.add(l.itemId);
      if (l.committedQty && l.minReleaseQty > l.committedQty) throw new ValidationError({ [`lines.${index}.minReleaseQty`]: 'The minimum release cannot exceed the commitment' });
    });
    const items = await this.assertItems(tx, workspaceId, lines.map((l) => l.itemId));
    return lines.map((l) => ({ ...l, description: l.description ?? items.get(l.itemId)!.name }));
  }

  private async writeAgreementLines(tx: SqlExecutor, workspaceId: string, agreementId: string, lines: (z.infer<typeof agreementLine> & { description: string })[]) {
    await tx.query(`DELETE FROM scm_agreement_lines WHERE agreement_id = $1`, [agreementId]);
    await bulkInsert(
      tx,
      'scm_agreement_lines',
      ['id', 'agreement_id', 'workspace_id', 'line_no', 'item_id', 'description', 'unit_price', 'discount_pct', 'committed_qty', 'min_release_qty'],
      lines.map((l, index) => [randomUUID(), agreementId, workspaceId, index + 1, l.itemId, l.description, l.unitPrice, l.discountPct, l.committedQty ?? null, l.minReleaseQty]),
    );
  }

  private async lockAgreement(tx: SqlExecutor, workspaceId: string, id: string): Promise<AgreementRow> {
    const rows = await tx.query<AgreementRow>(
      `SELECT id, number, status, vendor_id AS "vendorId", kind, currency, start_date::text AS "startDate", end_date::text AS "endDate",
              committed_amount::float AS "committedAmount", payment_terms AS "paymentTerms", payment_terms_days AS "paymentTermsDays",
              delivery_warehouse_id AS "deliveryWarehouseId", title
         FROM scm_purchase_agreements WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Purchase agreement', id);
    return row;
  }

  async updateAgreement(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof agreementPatch>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.require(scope, S.agreements, AccessLevel.UPDATE);
      const a = await this.lockAgreement(tx, workspaceId, id);
      if (!['draft', 'rejected'].includes(a.status)) throw new ConflictError('AGREEMENT_STATE', `${a.number} is ${a.status.replace(/_/g, ' ')}; only drafts can be edited`);
      const kind = input.kind ?? a.kind;
      const merged = {
        ...input,
        kind,
        startDate: input.startDate ?? a.startDate,
        endDate: input.endDate ?? a.endDate,
        committedAmount: input.committedAmount === undefined ? a.committedAmount : input.committedAmount,
      };
      const normal = await this.normaliseAgreement(tx, workspaceId, { ...merged, lines: input.lines });
      await tx.query(
        `UPDATE scm_purchase_agreements SET title = coalesce($3, title), kind = $4, currency = coalesce($5, currency), start_date = $6, end_date = $7,
                committed_amount = $8, contract_id = CASE WHEN $9::boolean THEN $10::uuid ELSE contract_id END,
                payment_terms = CASE WHEN $11::boolean THEN $12 ELSE payment_terms END,
                payment_terms_days = CASE WHEN $13::boolean THEN $14::int ELSE payment_terms_days END,
                delivery_warehouse_id = CASE WHEN $15::boolean THEN $16::uuid ELSE delivery_warehouse_id END,
                notes = CASE WHEN $17::boolean THEN $18 ELSE notes END, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, input.title ?? null, kind, input.currency ?? null, merged.startDate, merged.endDate, kind === 'amount' ? merged.committedAmount : null,
          input.contractId !== undefined, input.contractId ?? null, input.paymentTerms !== undefined, input.paymentTerms ?? null,
          input.paymentTermsDays !== undefined, input.paymentTermsDays ?? null, input.deliveryWarehouseId !== undefined, input.deliveryWarehouseId ?? null,
          input.notes !== undefined, input.notes ?? null],
      );
      if (input.lines !== undefined) await this.writeAgreementLines(tx, workspaceId, id, normal);
      else if (kind === 'quantity') {
        const missing = await tx.query(`SELECT 1 AS x FROM scm_agreement_lines WHERE agreement_id = $1 AND committed_qty IS NULL LIMIT 1`, [id]);
        if (missing.length) throw new ValidationError({ lines: 'Quantity agreements need a committed quantity on every line' });
      }
      await auditOf(tx, scope, 'purchase_agreement', id, 'updated', { fields: Object.keys(input) }, a.number);
      return { id };
    });
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.require(scope, S.agreements, AccessLevel.WRITE);
      return this.submitTx(tx, scope, id);
    });
  }

  private async submitTx(tx: SqlExecutor, scope: SupplyScope, id: string) {
    const a = await this.lockAgreement(tx, scope.workspaceId, id);
    if (!['draft', 'rejected'].includes(a.status)) throw new ConflictError('AGREEMENT_STATE', `${a.number} is ${a.status.replace(/_/g, ' ')}`);
    const vendor = await this.assertVendor(tx, scope.workspaceId, a.vendorId);
    if (vendor.status !== 'active') throw new ConflictError('VENDOR_NOT_ACTIVE', `${vendor.name} must be approved before an agreement can be signed`);
    if (a.endDate < todayIso()) throw new ConflictError('AGREEMENT_EXPIRED', 'The agreement period has already ended');
    const value = await tx.query<{ v: number; n: number }>(
      `SELECT coalesce(sum(committed_qty * unit_price * (1 - discount_pct / 100)), 0)::float AS v, count(*)::int AS n FROM scm_agreement_lines WHERE agreement_id = $1`,
      [id],
    );
    if ((value[0]?.n ?? 0) === 0) throw new ValidationError({ lines: 'Add at least one line' });
    const amount = a.kind === 'amount' ? (a.committedAmount ?? 0) : money(value[0]?.v ?? 0);
    await tx.query(`UPDATE scm_purchase_agreements SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
    const result = await this.ctx.approvals.submit(tx, {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId, entityType: APPROVAL_TYPES.agreement, entityId: id, entityRef: a.number,
      title: `${a.number}: ${a.title}`, amount, currency: a.currency, context: { kind: a.kind, vendorId: a.vendorId },
      requestedBy: scope.userId, requesterEmployeeId: scope.selfEmployeeId, actionUrl: pageLink(scope.organizationId, scope.workspaceId, `agreements?open=${id}`),
    });
    if (result.status === 'approved') {
      await tx.query(`UPDATE scm_purchase_agreements SET status = 'active', approved_at = now(), updated_at = now() WHERE id = $1`, [id]);
    } else if (result.status === 'pending') {
      await tx.query(`UPDATE scm_purchase_agreements SET approval_request_id = $2 WHERE id = $1`, [id, result.requestId]);
    }
    await auditOf(tx, scope, 'purchase_agreement', id, 'submitted', { amount }, a.number);
    return { id, status: result.status === 'approved' ? 'active' : 'pending_approval' };
  }

  readonly onAgreementDecision = async (tx: SqlExecutor, request: ApprovalRequestRow, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) => {
    const rows = await tx.query<{ status: string; number: string }>(`SELECT status, number FROM scm_purchase_agreements WHERE id = $1 FOR UPDATE`, [request.entityId]);
    const a = rows[0];
    if (!a || a.status !== 'pending_approval') return;
    const status = outcome === 'approved' ? 'active' : outcome === 'rejected' ? 'rejected' : 'draft';
    await tx.query(
      `UPDATE scm_purchase_agreements SET status = $2, approval_request_id = $3, approved_at = CASE WHEN $2 = 'active' THEN now() ELSE approved_at END, updated_at = now() WHERE id = $1`,
      [request.entityId, status, request.id],
    );
    await audit(tx, {
      organizationId: request.organizationId, workspaceId: request.workspaceId, actor: { type: actorId ? 'user' : 'system', id: actorId },
      entity: 'purchase_agreement', entityId: request.entityId, entityRef: a.number, action: outcome, data: { comment },
    });
  };

  /**
   * Call-off against an active agreement: locks the agreement (so concurrent releases serialise),
   * checks each line's remaining commitment and minimum release, checks the value cap, then raises
   * a PO at the agreed prices in the same transaction and records the release.
   */
  async release(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof releaseBody>) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.require(scope, S.agreements, AccessLevel.WRITE);
      this.ctx.access.require(scope, S.purchaseOrders, AccessLevel.WRITE, 'Releasing an agreement raises a purchase order; you need purchase order access');
      const a = await this.lockAgreement(tx, workspaceId, id);
      if (a.status !== 'active') throw new ConflictError('AGREEMENT_STATE', `${a.number} is ${a.status.replace(/_/g, ' ')}; only active agreements can be released`);
      const today = todayIso();
      if (today < a.startDate || today > a.endDate) throw new ConflictError('AGREEMENT_PERIOD', `${a.number} is valid ${a.startDate} to ${a.endDate}`);

      const ids = input.lines.map((l) => l.agreementLineId);
      if (new Set(ids).size !== ids.length) throw new ValidationError({ lines: 'Each agreement line can appear once per release' });
      const lines = await tx.query<{ id: string; itemId: string; description: string; unitPrice: number; discountPct: number; committedQty: number | null; minReleaseQty: number; releasedQty: number; releasedAmount: number }>(
        `SELECT l.id, l.item_id AS "itemId", l.description, l.unit_price::float AS "unitPrice", l.discount_pct::float AS "discountPct",
                l.committed_qty::float AS "committedQty", l.min_release_qty::float AS "minReleaseQty",
                coalesce(rel.qty, 0)::float AS "releasedQty", coalesce(rel.amount, 0)::float AS "releasedAmount"
           FROM scm_agreement_lines l LEFT JOIN LATERAL (${RELEASED_SQL('l.id')}) rel ON true
          WHERE l.agreement_id = $1 AND l.id = ANY($2::uuid[])`,
        [id, ids],
      );
      const byId = new Map(lines.map((l) => [l.id, l]));
      let releaseAmount = 0;
      const plan = input.lines.map((want, index) => {
        const line = byId.get(want.agreementLineId);
        if (!line) throw new ValidationError({ [`lines.${index}.agreementLineId`]: 'That line is not on this agreement' });
        if (want.quantity + 1e-9 < line.minReleaseQty) throw new ValidationError({ [`lines.${index}.quantity`]: `Release at least ${line.minReleaseQty}` });
        if (line.committedQty !== null && qty(line.releasedQty + want.quantity) > qty(line.committedQty) + 1e-9) {
          throw new ConflictError('AGREEMENT_EXCEEDED', `"${line.description}" has only ${qty(Math.max(line.committedQty - line.releasedQty, 0))} left on ${a.number}`, { agreementLineId: line.id });
        }
        const amount = money(want.quantity * line.unitPrice * (1 - line.discountPct / 100));
        releaseAmount += amount;
        return { line, quantity: want.quantity, amount };
      });
      if (a.kind === 'amount') {
        const used = await tx.query<{ v: number }>(
          `SELECT coalesce(sum(rel.amount), 0)::float AS v FROM scm_agreement_lines l LEFT JOIN LATERAL (${RELEASED_SQL('l.id')}) rel ON true WHERE l.agreement_id = $1`,
          [id],
        );
        const left = money((a.committedAmount ?? 0) - (used[0]?.v ?? 0));
        if (money(releaseAmount) > left + 0.005) throw new ConflictError('AGREEMENT_EXCEEDED', `${a.number} has ${left} ${a.currency} left; this release is ${money(releaseAmount)}`);
      }

      const releaseNo = ((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM scm_agreement_releases WHERE agreement_id = $1`, [id]))[0]?.n ?? 0) + 1;
      const po = await this.pos.createTx(tx, scope, {
        vendorId: a.vendorId, currency: a.currency, exchangeRate: 1, shippingTotal: 0, otherCharges: 0,
        paymentTerms: a.paymentTerms, paymentTermsDays: a.paymentTermsDays, expectedDeliveryDate: input.expectedDeliveryDate ?? null,
        deliveryWarehouseId: input.deliveryWarehouseId ?? a.deliveryWarehouseId, submit: false,
        notes: [`Release ${releaseNo} against ${a.number} (${a.title}).`, input.notes].filter(Boolean).join('\n'),
        lines: plan.map((p) => ({ itemId: p.line.itemId, description: p.line.description, quantity: p.quantity, unitPrice: p.line.unitPrice, discountPct: p.line.discountPct })),
      });
      const poLines = await tx.query<{ id: string; lineNo: number }>(`SELECT id, line_no AS "lineNo" FROM scm_po_lines WHERE po_id = $1 ORDER BY line_no`, [po.id]);
      if (poLines.length !== plan.length) throw new ConflictError('AGREEMENT_RELEASE_FAILED', 'The purchase order lines did not match the release');
      const releaseId = randomUUID();
      await tx.query(
        `INSERT INTO scm_agreement_releases (id, agreement_id, workspace_id, release_no, po_id, amount, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [releaseId, id, workspaceId, releaseNo, po.id, money(releaseAmount), scope.userId],
      );
      await bulkInsert(
        tx,
        'scm_agreement_release_lines',
        ['id', 'release_id', 'workspace_id', 'agreement_line_id', 'po_line_id', 'quantity', 'amount'],
        plan.map((p, i) => [randomUUID(), releaseId, workspaceId, p.line.id, poLines[i]!.id, p.quantity, p.amount]),
      );
      await auditOf(tx, scope, 'purchase_agreement', id, 'released', { releaseNo, poId: po.id, amount: money(releaseAmount) }, a.number);
      const submitted = input.submit ? await this.pos.submitTx(tx, scope, po.id) : null;
      return { id: releaseId, releaseNo, poId: po.id, poNumber: po.number, amount: money(releaseAmount), poStatus: submitted?.status ?? 'draft' };
    });
  }

  async close(actor: Actor, workspaceId: string, id: string, reason: string) {
    return this.ctx.sql.run(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId, S.agreements);
      this.ctx.access.require(scope, S.agreements, AccessLevel.UPDATE);
      const a = await this.lockAgreement(tx, workspaceId, id);
      const next = ['draft', 'rejected', 'pending_approval'].includes(a.status) ? 'cancelled' : a.status === 'active' ? 'closed' : null;
      if (!next) throw new ConflictError('AGREEMENT_STATE', `${a.number} is already ${a.status}`);
      if (a.status === 'pending_approval') await this.ctx.approvals.cancelFor(tx, APPROVAL_TYPES.agreement, id, scope.userId, reason);
      await tx.query(`UPDATE scm_purchase_agreements SET status = $2, closed_at = now(), close_reason = $3, updated_at = now() WHERE id = $1`, [id, next, reason]);
      await auditOf(tx, scope, 'purchase_agreement', id, next, { reason }, a.number);
      return { id, status: next };
    });
  }
}
