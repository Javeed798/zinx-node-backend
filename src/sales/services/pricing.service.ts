import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { SupplyAccess } from '../../supply/access.js';
import { Params, qty } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import { ISO_DATE, SLS_SLUGS as S, slsAudit } from '../common.js';

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const date = z.string().regex(ISO_DATE);

export const priceListBody = z.object({
  name: z.string().trim().min(1).max(120),
  description: text(1000),
  isDefault: z.boolean().default(false),
  isActive: z.boolean().default(true),
  validFrom: date.nullable().optional(),
  validTo: date.nullable().optional(),
});
export const priceListPatch = priceListBody.partial();
export const priceListItemsBody = z.object({
  items: z.array(z.object({
    itemId: z.string().uuid(),
    minQty: z.coerce.number().gt(0).max(1e9).default(1),
    unitPrice: z.coerce.number().min(0).max(1e12),
    discountPct: z.coerce.number().min(0).max(100).default(0),
  })).max(2000),
});

/** A price list in force today. */
export const LIVE_LIST_SQL = (list: string) => `${list}.deleted_at IS NULL AND ${list}.is_active
  AND (${list}.valid_from IS NULL OR ${list}.valid_from <= current_date) AND (${list}.valid_to IS NULL OR ${list}.valid_to >= current_date)`;

/**
 * Lateral join yielding the price tiers for item `item` from the customer's own list, else the default list.
 * Columns: `list_id`, `list_name`, `customer_list`, `tiers` (json, ascending `minQty`).
 */
export const PRICE_TIERS_SQL = (workspace: string, item: string, company: string) => `LATERAL (
  SELECT pl.id AS list_id, pl.name AS list_name, (pl.id = ct.price_list_id) AS customer_list,
         json_agg(json_build_object('minQty', pli.min_qty::float, 'unitPrice', pli.unit_price::float, 'discountPct', pli.discount_pct::float)
                  ORDER BY pli.min_qty) AS tiers
    FROM sls_price_lists pl
    JOIN sls_price_list_items pli ON pli.price_list_id = pl.id AND pli.item_id = ${item}
    LEFT JOIN sls_customer_terms ct ON ct.company_id = ${company}::uuid
   WHERE pl.workspace_id = ${workspace} AND ${LIVE_LIST_SQL('pl')} AND (pl.id = ct.price_list_id OR pl.is_default)
   GROUP BY pl.id, pl.name, ct.price_list_id
   ORDER BY (pl.id = ct.price_list_id) DESC NULLS LAST
   LIMIT 1)`;

/** Price lists: a default list for everyone and customer-specific lists, each with quantity-break tiers per item. */
export class PricingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: SupplyAccess,
  ) {}

  async lists(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.pricing);
      const items = await tx.query(
        `SELECT pl.id, pl.name, pl.description, pl.is_default AS "isDefault", pl.is_active AS "isActive",
                pl.valid_from::text AS "validFrom", pl.valid_to::text AS "validTo",
                (${LIVE_LIST_SQL('pl')}) AS live,
                (SELECT count(DISTINCT item_id)::int FROM sls_price_list_items i WHERE i.price_list_id = pl.id) AS "itemCount",
                (SELECT count(*)::int FROM sls_customer_terms t WHERE t.price_list_id = pl.id) AS "customerCount",
                pl.updated_at AS "updatedAt"
           FROM sls_price_lists pl WHERE pl.workspace_id = $1 AND pl.deleted_at IS NULL
          ORDER BY pl.is_default DESC, pl.name`,
        [workspaceId],
      );
      return {
        currency: scope.settings.baseCurrency.toUpperCase(),
        canEdit: this.access.can(scope, S.pricing, AccessLevel.UPDATE),
        items,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.pricing);
      return this.load(tx, workspaceId, id, this.access.can(scope, S.pricing, AccessLevel.UPDATE), scope.settings.baseCurrency.toUpperCase());
    });
  }

  private async load(tx: SqlExecutor, workspaceId: string, id: string, canEdit: boolean, currency: string) {
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT pl.id, pl.name, pl.description, pl.is_default AS "isDefault", pl.is_active AS "isActive",
              pl.valid_from::text AS "validFrom", pl.valid_to::text AS "validTo", (${LIVE_LIST_SQL('pl')}) AS live, pl.updated_at AS "updatedAt"
         FROM sls_price_lists pl WHERE pl.id = $1 AND pl.workspace_id = $2 AND pl.deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Price list', id);
    const items = await tx.query(
      `SELECT pli.id, pli.item_id AS "itemId", i.sku, i.name AS "itemName", u.code AS uom, pli.min_qty::float AS "minQty",
              pli.unit_price::float AS "unitPrice", pli.discount_pct::float AS "discountPct",
              (pli.unit_price * (1 - pli.discount_pct / 100))::float AS "netPrice",
              nullif(coalesce(i.average_cost, 0), 0)::float AS "averageCost"
         FROM sls_price_list_items pli JOIN scm_items i ON i.id = pli.item_id LEFT JOIN scm_uoms u ON u.id = i.stock_uom_id
        WHERE pli.price_list_id = $1 ORDER BY i.name, pli.min_qty`,
      [id],
    );
    const customers = await tx.query(
      `SELECT c.id, c.name FROM sls_customer_terms t JOIN crm_companies c ON c.id = t.company_id
        WHERE t.price_list_id = $1 AND c.deleted_at IS NULL ORDER BY c.name LIMIT 200`,
      [id],
    );
    return { ...rows[0], currency, canEdit, items, customers };
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof priceListBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.pricing);
      this.checkDates(body.validFrom, body.validTo);
      await this.uniqueName(tx, workspaceId, body.name, null);
      const [{ n } = { n: 0 }] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM sls_price_lists WHERE workspace_id = $1 AND is_default AND deleted_at IS NULL`,
        [workspaceId],
      );
      const isDefault = body.isDefault || n === 0;
      if (isDefault) await tx.query(`UPDATE sls_price_lists SET is_default = false WHERE workspace_id = $1 AND is_default`, [workspaceId]);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO sls_price_lists (id, organization_id, workspace_id, name, description, is_default, is_active, valid_from, valid_to, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, scope.organizationId, workspaceId, body.name, body.description ?? null, isDefault, body.isActive, body.validFrom ?? null,
          body.validTo ?? null, actor.userId],
      );
      await slsAudit(tx, scope, 'sls_price_list', id, 'created', { isDefault }, body.name);
      return this.load(tx, workspaceId, id, true, scope.settings.baseCurrency.toUpperCase());
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof priceListPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.pricing);
      const current = await this.lock(tx, workspaceId, id);
      this.checkDates(body.validFrom === undefined ? current.validFrom : body.validFrom, body.validTo === undefined ? current.validTo : body.validTo);
      if (body.name !== undefined) await this.uniqueName(tx, workspaceId, body.name, id);
      if (body.isDefault === false && current.isDefault) throw new ConflictError('SLS_DEFAULT_LIST', 'Make another list the default instead');
      if (body.isDefault) await tx.query(`UPDATE sls_price_lists SET is_default = false WHERE workspace_id = $1 AND is_default AND id <> $2`, [workspaceId, id]);
      const p = new Params([id]);
      const sets: string[] = [];
      const set = (column: string, value: unknown) => sets.push(`${column} = ${p.add(value)}`);
      if (body.name !== undefined) set('name', body.name);
      if (body.description !== undefined) set('description', body.description);
      if (body.isDefault !== undefined) set('is_default', body.isDefault);
      if (body.isActive !== undefined) set('is_active', body.isActive);
      if (body.validFrom !== undefined) set('valid_from', body.validFrom);
      if (body.validTo !== undefined) set('valid_to', body.validTo);
      if (sets.length) await tx.query(`UPDATE sls_price_lists SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, p.values);
      await slsAudit(tx, scope, 'sls_price_list', id, 'updated', { fields: Object.keys(body) }, body.name ?? current.name);
      return this.load(tx, workspaceId, id, true, scope.settings.baseCurrency.toUpperCase());
    });
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.pricing);
      const current = await this.lock(tx, workspaceId, id);
      if (current.isDefault) throw new ConflictError('SLS_DEFAULT_LIST', 'The default price list cannot be deleted; make another list the default first');
      await tx.query(`UPDATE sls_customer_terms SET price_list_id = NULL, updated_at = now() WHERE price_list_id = $1`, [id]);
      await tx.query(`UPDATE sls_price_lists SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_price_list', id, 'deleted', {}, current.name);
      return { id, deleted: true };
    });
  }

  /** Replaces every tier on the list. */
  async setItems(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof priceListItemsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.pricing);
      const current = await this.lock(tx, workspaceId, id);
      const ids = [...new Set(body.items.map((i) => i.itemId))];
      const known = ids.length
        ? await tx.query<{ id: string }>(
          `SELECT id FROM scm_items WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL AND item_type <> 'asset'`,
          [workspaceId, ids],
        )
        : [];
      const valid = new Set(known.map((k) => k.id));
      const seen = new Set<string>();
      for (const [i, row] of body.items.entries()) {
        if (!valid.has(row.itemId)) throw new ValidationError({ [`items.${i}.itemId`]: 'Unknown or unsellable item' });
        const key = `${row.itemId}:${qty(row.minQty)}`;
        if (seen.has(key)) throw new ValidationError({ [`items.${i}.minQty`]: 'This item already has a tier at that quantity' });
        seen.add(key);
      }
      await tx.query(`DELETE FROM sls_price_list_items WHERE price_list_id = $1`, [id]);
      for (const row of body.items) {
        await tx.query(
          `INSERT INTO sls_price_list_items (id, price_list_id, item_id, min_qty, unit_price, discount_pct) VALUES ($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), id, row.itemId, qty(row.minQty), row.unitPrice, row.discountPct],
        );
      }
      await tx.query(`UPDATE sls_price_lists SET updated_at = now() WHERE id = $1`, [id]);
      await slsAudit(tx, scope, 'sls_price_list', id, 'prices_set', { tiers: body.items.length, items: ids.length }, current.name);
      return this.load(tx, workspaceId, id, true, scope.settings.baseCurrency.toUpperCase());
    });
  }

  private checkDates(from: string | null | undefined, to: string | null | undefined) {
    if (from && to && to < from) throw new ValidationError({ validTo: 'Ends before it starts' });
  }

  private async uniqueName(tx: SqlExecutor, workspaceId: string, name: string, except: string | null) {
    const rows = await tx.query(
      `SELECT 1 FROM sls_price_lists WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, name, except],
    );
    if (rows[0]) throw new ValidationError({ name: 'Another price list already has this name' });
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ name: string; isDefault: boolean; validFrom: string | null; validTo: string | null }>(
      `SELECT name, is_default AS "isDefault", valid_from::text AS "validFrom", valid_to::text AS "validTo"
         FROM sls_price_lists WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('Price list', id);
    return rows[0];
  }
}
