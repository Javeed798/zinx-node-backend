import { randomUUID } from 'node:crypto';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { AccessLevel } from '../rbac/access-level.js';
import { applyInvoiceTax } from '../finance/invoice-tax.js';
import { AVAILABLE_SQL, PICKABLE_SQL, priceLine, SLS_PREFIXES } from '../sales/common.js';
import { SalesStock } from '../sales/stock.js';
import type { SupplyScope, SupplySettings } from '../supply/access.js';
import { ensureSupplyDefaults, loadSettings } from '../supply/access.js';
import { money, nextNumber, qty } from '../supply/common.js';
import type { StockLedger } from '../supply/ledger.js';
import type { Actor } from '../types/actor.js';

export type SellableItem = {
  id: string;
  name: string;
  sku: string;
  description: string | null;
  itemType: string;
  taxRate: number;
  trackSerial: boolean;
  unitPrice: number;
  available: number;
  currency: string;
};

export type RetailLine = {
  itemId: string;
  name: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  itemType: string;
  trackSerial: boolean;
  lineTotal: number;
  taxAmount: number;
};

export type RetailBooks = {
  companyId: string;
  salesOrderId: string;
  salesOrderNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  paymentId: string | null;
  payToken: string | null;
};

function money2(value: number) {
  return money(value);
}

export async function retailSettings(tx: SqlExecutor, organizationId: string, workspaceId: string): Promise<SupplySettings> {
  await ensureSupplyDefaults(tx, organizationId, workspaceId);
  return loadSettings(tx, workspaceId);
}

export async function workspaceActor(tx: SqlExecutor, organizationId: string, workspaceId: string, actor: Actor | null): Promise<Actor> {
  if (actor) return actor;
  const rows = await tx.query<{ userId: string }>(
    `SELECT user_id AS "userId" FROM core_members
      WHERE workspace_id = $1 AND deleted_at IS NULL
      ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`,
    [workspaceId],
  );
  const userId = rows[0]?.userId;
  if (!userId) throw new ValidationError({ shop: 'This shop cannot reserve stock until a workspace member exists' });
  return {
    userId,
    organizationId,
    workspaceId,
    roleIds: [],
    isSuper: false,
    isOrgAdmin: true,
    canInvite: false,
    sessionId: 'commerce',
  };
}

export function retailScope(
  actor: Actor,
  organizationId: string,
  workspaceId: string,
  settings: SupplySettings,
): SupplyScope {
  return {
    userId: actor.userId,
    organizationId,
    workspaceId,
    privileged: true,
    level: AccessLevel.ALL,
    isHr: true,
    selfEmployeeId: null,
    actor,
    levels: {},
    settings,
    auditActor: { type: 'user', id: actor.userId },
  };
}

export async function defaultWarehouseId(tx: SqlExecutor, workspaceId: string, preferred?: string | null): Promise<string | null> {
  if (preferred) {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM scm_warehouses WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND status = 'active'`,
      [preferred, workspaceId],
    );
    if (rows[0]) return rows[0].id;
  }
  const rows = await tx.query<{ id: string }>(
    `SELECT id FROM scm_warehouses
      WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'
      ORDER BY is_default DESC, created_at ASC LIMIT 1`,
    [workspaceId],
  );
  return rows[0]?.id ?? null;
}

export async function ensureWarehouse(tx: SqlExecutor, organizationId: string, workspaceId: string, preferred?: string | null) {
  const existing = await defaultWarehouseId(tx, workspaceId, preferred);
  if (existing) return existing;
  const id = randomUUID();
  await tx.query(
    `INSERT INTO scm_warehouses (id, organization_id, workspace_id, code, name, kind, status, is_default, qr_token)
     VALUES ($1,$2,$3,'STORE','Store','store','active',true,$4)`,
    [id, organizationId, workspaceId, randomUUID()],
  );
  return id;
}

export async function listWarehouses(tx: SqlExecutor, workspaceId: string) {
  return tx.query<{ id: string; name: string; isDefault: boolean }>(
    `SELECT id, name, is_default AS "isDefault" FROM scm_warehouses
      WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'
      ORDER BY is_default DESC, name`,
    [workspaceId],
  );
}

async function defaultUomId(tx: SqlExecutor, organizationId: string, workspaceId: string) {
  await ensureSupplyDefaults(tx, organizationId, workspaceId);
  const rows = await tx.query<{ id: string }>(
    `SELECT id FROM scm_uoms WHERE workspace_id = $1 ORDER BY CASE WHEN upper(code) = 'EA' THEN 0 ELSE 1 END, code LIMIT 1`,
    [workspaceId],
  );
  if (!rows[0]) throw new ValidationError({ catalog: 'Create a unit of measure in Supply before selling' });
  return rows[0].id;
}

async function priceFor(tx: SqlExecutor, workspaceId: string, itemId: string, quantity: number, sku: string) {
  const listed = await tx.query<{ unitPrice: number; discountPct: number }>(
    `SELECT pli.unit_price::float AS "unitPrice", pli.discount_pct::float AS "discountPct"
       FROM sls_price_list_items pli
       JOIN sls_price_lists pl ON pl.id = pli.price_list_id
      WHERE pl.workspace_id = $1 AND pl.is_default AND pl.is_active AND pl.deleted_at IS NULL
        AND pli.item_id = $2 AND pli.min_qty <= $3
      ORDER BY pli.min_qty DESC LIMIT 1`,
    [workspaceId, itemId, quantity],
  );
  if (listed[0]) return money2(listed[0].unitPrice * (1 - listed[0].discountPct / 100));
  const crm = await tx.query<{ unitPrice: number }>(
    `SELECT unit_price::float AS "unitPrice" FROM crm_products
      WHERE workspace_id = $1 AND deleted_at IS NULL AND active AND sku IS NOT NULL AND lower(sku) = lower($2)
      ORDER BY updated_at DESC LIMIT 1`,
    [workspaceId, sku],
  );
  if (crm[0]) return money2(crm[0].unitPrice);
  const item = await tx.query<{ standardCost: number }>(
    `SELECT standard_cost::float AS "standardCost" FROM scm_items WHERE id = $1`,
    [itemId],
  );
  return money2(item[0]?.standardCost ?? 0);
}

export async function loadSellableItem(
  tx: SqlExecutor,
  organizationId: string,
  workspaceId: string,
  id: string,
  warehouseId: string | null,
  quantity = 1,
): Promise<SellableItem> {
  const items = await tx.query<{
    id: string; name: string; sku: string; description: string | null; itemType: string; taxRate: number; trackSerial: boolean;
  }>(
    `SELECT id, name, sku, description, item_type AS "itemType", tax_rate::float AS "taxRate", track_serial AS "trackSerial"
       FROM scm_items WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND is_active`,
    [id, workspaceId],
  );
  let item = items[0];
  if (!item) {
    const products = await tx.query<{ id: string; name: string; sku: string | null; description: string | null; unitPrice: number }>(
      `SELECT id, name, sku, description, unit_price::float AS "unitPrice" FROM crm_products
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND active`,
      [id, workspaceId],
    );
    const product = products[0];
    if (!product) throw new NotFoundError('Product');
    const sku = product.sku?.trim() || `CRM-${product.id.slice(0, 8)}`;
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM scm_items WHERE workspace_id = $1 AND lower(sku) = lower($2) AND deleted_at IS NULL`,
      [workspaceId, sku],
    );
    if (existing[0]) {
      return loadSellableItem(tx, organizationId, workspaceId, existing[0].id, warehouseId, quantity);
    }
    const itemId = randomUUID();
    const uomId = await defaultUomId(tx, organizationId, workspaceId);
    await tx.query(
      `INSERT INTO scm_items (id, organization_id, workspace_id, sku, qr_token, name, description, item_type, stock_uom_id, standard_cost, tax_rate, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'service',$8,$9,0,true)`,
      [itemId, organizationId, workspaceId, sku, randomUUID(), product.name, product.description, uomId, product.unitPrice],
    );
    item = { id: itemId, name: product.name, sku, description: product.description, itemType: 'service', taxRate: 0, trackSerial: false };
  }
  const settings = await loadSettings(tx, workspaceId);
  const available = item.itemType === 'service' || !warehouseId
    ? 0
    : Number((await tx.query<{ available: number }>(
      `SELECT ${AVAILABLE_SQL('$1', '$2')}::float AS available`,
      [item.id, warehouseId],
    ))[0]?.available ?? 0);
  return {
    ...item,
    unitPrice: await priceFor(tx, workspaceId, item.id, quantity, item.sku),
    available: item.itemType === 'service' ? Number.POSITIVE_INFINITY : available,
    currency: settings.baseCurrency,
  };
}

export async function listPosCatalog(tx: SqlExecutor, organizationId: string, workspaceId: string, warehouseId: string | null, q?: string) {
  await ensureSupplyDefaults(tx, organizationId, workspaceId);
  const settings = await loadSettings(tx, workspaceId);
  const params: unknown[] = [workspaceId, warehouseId];
  let where = `i.workspace_id = $1 AND i.deleted_at IS NULL AND i.is_active AND i.item_type IN ('stock','consumable','service')`;
  if (q) {
    params.push(`%${q}%`);
    where += ` AND (i.name ILIKE $3 OR i.sku ILIKE $3 OR coalesce(i.barcode,'') ILIKE $3)`;
  }
  const items = await tx.query<SellableItem>(
    `SELECT i.id, i.name, i.sku, i.description, i.item_type AS "itemType", i.tax_rate::float AS "taxRate",
            i.track_serial AS "trackSerial",
            CASE WHEN i.item_type = 'service' THEN 999999 ELSE ${AVAILABLE_SQL('i.id', '$2')} END::float AS available
       FROM scm_items i
      WHERE ${where}
      ORDER BY i.name LIMIT 200`,
    params,
  );
  const priced: SellableItem[] = [];
  for (const item of items) {
    priced.push({
      ...item,
      unitPrice: await priceFor(tx, workspaceId, item.id, 1, item.sku),
      currency: settings.baseCurrency,
    });
  }
  const seen = new Set(priced.map((item) => item.sku.toLowerCase()));
  const crmParams: unknown[] = [workspaceId];
  let crmWhere = `workspace_id = $1 AND deleted_at IS NULL AND active = true`;
  if (q) {
    crmParams.push(`%${q}%`);
    crmWhere += ` AND (name ILIKE $2 OR coalesce(sku,'') ILIKE $2)`;
  }
  const products = await tx.query<{ id: string; name: string; sku: string | null; unitPrice: number; currency: string }>(
    `SELECT id, name, sku, unit_price::float AS "unitPrice", currency FROM crm_products WHERE ${crmWhere} ORDER BY name LIMIT 200`,
    crmParams,
  );
  for (const product of products) {
    const sku = (product.sku ?? '').toLowerCase();
    if (sku && seen.has(sku)) continue;
    priced.push({
      id: product.id,
      name: product.name,
      sku: product.sku ?? '',
      description: null,
      itemType: 'service',
      taxRate: 0,
      trackSerial: false,
      unitPrice: product.unitPrice,
      available: 999999,
      currency: product.currency,
    });
  }
  return priced.slice(0, 200);
}

export function priceRetailLines(lines: SellableItem[], quantities: number[], headerDiscount: number, fallbackTaxRate = 0): {
  lines: RetailLine[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
} {
  const retail: RetailLine[] = lines.map((item, i) => {
    const quantity = quantities[i]!;
    const taxRate = item.taxRate > 0 ? item.taxRate : fallbackTaxRate;
    const amounts = priceLine({ quantity, unitPrice: item.unitPrice, discountPct: 0, taxRate });
    return {
      itemId: item.id,
      name: item.name,
      sku: item.sku,
      quantity,
      unitPrice: item.unitPrice,
      taxRate,
      itemType: item.itemType,
      trackSerial: item.trackSerial,
      lineTotal: amounts.net,
      taxAmount: amounts.tax,
    };
  });
  const subtotal = money2(retail.reduce((sum, line) => sum + line.lineTotal, 0));
  const discount = money2(Math.min(Math.max(headerDiscount, 0), subtotal));
  const factor = subtotal > 0 ? (subtotal - discount) / subtotal : 1;
  let tax = 0;
  for (const line of retail) {
    line.lineTotal = money2(line.lineTotal * factor);
    line.taxAmount = money2(line.lineTotal * (line.taxRate / 100));
    tax += line.taxAmount;
  }
  tax = money2(tax);
  return { lines: retail, subtotal, discount, tax, total: money2(subtotal - discount + tax) };
}

export async function ensureCompany(
  tx: SqlExecutor,
  workspaceId: string,
  name: string,
  email?: string | null,
) {
  if (email) {
    const found = await tx.query<{ id: string }>(
      `SELECT id FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL AND lower(coalesce(email,'')) = lower($2) LIMIT 1`,
      [workspaceId, email],
    );
    if (found[0]) return found[0].id;
  }
  const named = await tx.query<{ id: string }>(
    `SELECT id FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL AND lower(name) = lower($2) LIMIT 1`,
    [workspaceId, name],
  );
  if (named[0]) return named[0].id;
  const id = randomUUID();
  await tx.query(
    `INSERT INTO crm_companies (id, workspace_id, name, email, lifecycle_status, status)
     VALUES ($1,$2,$3,$4,'customer','active')`,
    [id, workspaceId, name, email ?? null],
  );
  return id;
}

async function gatewayReady(tx: SqlExecutor, workspaceId: string, currency: string) {
  const rows = await tx.query<{ provider: string }>(
    `SELECT provider FROM sls_payment_gateways
      WHERE workspace_id = $1 AND enabled AND (currencies IS NULL OR $2 = ANY(currencies) OR cardinality(currencies) = 0)
      LIMIT 1`,
    [workspaceId, currency.toUpperCase()],
  );
  return Boolean(rows[0]);
}

export async function openPayLink(tx: SqlExecutor, organizationId: string, workspaceId: string, invoiceId: string, userId: string | null) {
  const existing = await tx.query<{ token: string }>(
    `SELECT token FROM sls_payment_links WHERE invoice_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [invoiceId],
  );
  if (existing[0]) return existing[0].token;
  const token = randomUUID();
  await tx.query(
    `INSERT INTO sls_payment_links (id, organization_id, workspace_id, token, invoice_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [randomUUID(), organizationId, workspaceId, token, invoiceId, userId],
  );
  return token;
}

export async function recordRetailBooks(
  tx: SqlExecutor,
  input: {
    organizationId: string;
    workspaceId: string;
    actor: Actor | null;
    companyId: string;
    warehouseId: string;
    currency: string;
    sourceNumber: string;
    shipTo?: string | null;
    notes?: string | null;
    lines: RetailLine[];
    shipping?: number;
    settle: { method: string; reference?: string | null } | null;
    collectOnline: boolean;
  },
): Promise<RetailBooks> {
  const orderId = randomUUID();
  const orderNumber = await nextNumber(tx, input.organizationId, 'sls_order', SLS_PREFIXES);
  const subtotal = money2(input.lines.reduce((sum, line) => sum + line.lineTotal, 0));
  const tax = money2(input.lines.reduce((sum, line) => sum + line.taxAmount, 0));
  const shipping = money2(input.shipping ?? 0);
  const total = money2(subtotal + tax + shipping);
  await tx.query(
    `INSERT INTO sls_orders (id, organization_id, workspace_id, number, company_id, warehouse_id, currency, status,
                             subtotal, discount_total, tax_total, total, ship_to, notes, payment_terms_days, confirmed_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'confirmed',$8,0,$9,$10,$11,$12,0,now(),$13)`,
    [orderId, input.organizationId, input.workspaceId, orderNumber, input.companyId, input.warehouseId, input.currency,
      subtotal, tax, total, input.shipTo ?? null, input.notes ?? input.sourceNumber, input.actor?.userId ?? null],
  );
  const orderLineIds: string[] = [];
  for (const [i, line] of input.lines.entries()) {
    const lineId = randomUUID();
    orderLineIds.push(lineId);
    await tx.query(
      `INSERT INTO sls_order_lines (id, order_id, workspace_id, line_no, item_id, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10,$11)`,
      [lineId, orderId, input.workspaceId, i + 1, line.itemId, line.name, line.quantity, line.unitPrice, line.taxRate, line.lineTotal, line.taxAmount],
    );
  }

  const invoiceId = randomUUID();
  const invoiceNumber = await nextNumber(tx, input.organizationId, 'sls_invoice', SLS_PREFIXES);
  await tx.query(
    `INSERT INTO crm_invoices (id, workspace_id, company_id, invoice_number, amount, subtotal, tax_total, currency, status,
                               due_on, notes, owner_user_id, sales_order_id, issued_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'sent',current_date,$9,$10,$11,current_date)`,
    [invoiceId, input.workspaceId, input.companyId, invoiceNumber, total, money2(subtotal + shipping), tax, input.currency,
      input.notes ?? input.sourceNumber, input.actor?.userId ?? null, orderId],
  );
  for (const [i, line] of input.lines.entries()) {
    await tx.query(
      `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, order_line_id, item_id, description, quantity, unit_price,
                                      discount_pct, tax_rate, net_amount, tax_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$11,$12)`,
      [randomUUID(), invoiceId, input.workspaceId, i + 1, orderLineIds[i], line.itemId, line.name, line.quantity, line.unitPrice,
        line.taxRate, line.lineTotal, line.taxAmount],
    );
  }
  if (shipping > 0) {
    await tx.query(
      `INSERT INTO sls_invoice_lines (id, invoice_id, workspace_id, line_no, description, quantity, unit_price, discount_pct, tax_rate, net_amount, tax_amount)
       VALUES ($1,$2,$3,$4,'Shipping',1,$5,0,0,$5,0)`,
      [randomUUID(), invoiceId, input.workspaceId, input.lines.length + 1, shipping],
    );
  }
  const taxed = await applyInvoiceTax(tx, input.workspaceId, invoiceId, { reprice: true, issue: true, currency: input.currency });
  const billed = taxed.amount;

  let paymentId: string | null = null;
  let payToken: string | null = null;
  if (input.settle) {
    paymentId = randomUUID();
    const paymentNumber = await nextNumber(tx, input.organizationId, 'sls_payment', SLS_PREFIXES);
    await tx.query(
      `INSERT INTO sls_payments (id, organization_id, workspace_id, number, company_id, invoice_id, amount, currency, method, reference, received_on, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,current_date,$11)`,
        [paymentId, input.organizationId, input.workspaceId, paymentNumber, input.companyId, invoiceId, billed, input.currency,
          input.settle.method, input.settle.reference ?? input.sourceNumber, input.actor?.userId ?? null],
    );
    await tx.query(`UPDATE crm_invoices SET amount_paid = $2, status = 'paid', updated_at = now() WHERE id = $1`, [invoiceId, billed]);
  } else if (input.collectOnline && await gatewayReady(tx, input.workspaceId, input.currency)) {
    payToken = await openPayLink(tx, input.organizationId, input.workspaceId, invoiceId, input.actor?.userId ?? null);
  }

  return { companyId: input.companyId, salesOrderId: orderId, salesOrderNumber: orderNumber, invoiceId, invoiceNumber, paymentId, payToken };
}

export async function reserveRetailStock(
  tx: SqlExecutor,
  ledger: StockLedger,
  scope: SupplyScope,
  order: { id: string; number: string; warehouseId: string },
  lines: { lineId: string; itemId: string; quantity: number; itemType: string; sku: string; trackSerial: boolean }[],
) {
  const stock = new SalesStock(ledger);
  const needs = [];
  for (const [i, line] of lines.entries()) {
    if (line.itemType === 'service') continue;
    if (line.trackSerial) throw new ValidationError({ [`lines.${i}`]: `${line.sku} is serial-tracked and cannot be sold from this channel yet` });
    needs.push({ lineId: line.lineId, itemId: line.itemId, quantity: line.quantity });
  }
  if (!needs.length) return;
  const held = await stock.reserve(tx, scope, order, needs);
  for (const need of needs) {
    if ((held.get(need.lineId) ?? 0) + 1e-9 < need.quantity) {
      throw new ConflictError('INSUFFICIENT_STOCK', `Not enough stock to reserve this order`);
    }
  }
}

export async function shipRetailStock(
  tx: SqlExecutor,
  ledger: StockLedger,
  scope: SupplyScope,
  input: {
    organizationId: string;
    workspaceId: string;
    warehouseId: string;
    salesOrderId: string;
    salesOrderNumber: string;
    actorId: string | null;
  },
) {
  const deliveryId = randomUUID();
  const deliveryNumber = await nextNumber(tx, input.organizationId, 'sls_delivery', SLS_PREFIXES);
  await tx.query(
    `INSERT INTO sls_deliveries (id, organization_id, workspace_id, number, order_id, warehouse_id, status, currency, created_by)
     SELECT $1,$2,$3,$4,$5,$6,'draft', currency, $7 FROM sls_orders WHERE id = $5`,
    [deliveryId, input.organizationId, input.workspaceId, deliveryNumber, input.salesOrderId, input.warehouseId, input.actorId],
  );
  const orderLines = await tx.query<{ id: string; itemId: string | null; sku: string | null; quantity: number; itemType: string | null }>(
    `SELECT l.id, l.item_id AS "itemId", i.sku, l.quantity::float AS quantity, i.item_type AS "itemType"
       FROM sls_order_lines l LEFT JOIN scm_items i ON i.id = l.item_id WHERE l.order_id = $1 ORDER BY l.line_no`,
    [input.salesOrderId],
  );
  const shipLines = [];
  for (const line of orderLines) {
    if (!line.itemId || line.itemType === 'service') {
      await tx.query(`UPDATE sls_order_lines SET delivered_qty = quantity WHERE id = $1`, [line.id]);
      continue;
    }
    const deliveryLineId = randomUUID();
    await tx.query(
      `INSERT INTO sls_delivery_lines (id, delivery_id, workspace_id, order_line_id, item_id, quantity) VALUES ($1,$2,$3,$4,$5,$6)`,
      [deliveryLineId, deliveryId, input.workspaceId, line.id, line.itemId, line.quantity],
    );
    shipLines.push({ deliveryLineId, orderLineId: line.id, itemId: line.itemId, sku: line.sku ?? line.itemId, quantity: line.quantity });
  }
  if (shipLines.length) {
    const stock = new SalesStock(ledger);
    await stock.ship(tx, scope, { id: deliveryId, number: deliveryNumber, warehouseId: input.warehouseId, orderNumber: input.salesOrderNumber }, shipLines);
    for (const line of shipLines) {
      await tx.query(`UPDATE sls_order_lines SET delivered_qty = quantity WHERE id = $1`, [line.orderLineId]);
    }
  }
  await tx.query(`UPDATE sls_deliveries SET status = 'shipped', shipped_at = now(), ship_date = current_date, shipped_by = $2 WHERE id = $1`, [deliveryId, input.actorId]);
  await tx.query(`UPDATE sls_orders SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1`, [input.salesOrderId]);
  return deliveryId;
}

export async function restockRetail(
  tx: SqlExecutor,
  ledger: StockLedger,
  scope: SupplyScope,
  warehouseId: string,
  sourceId: string,
  sourceRef: string,
  lines: { itemId: string; quantity: number; itemType: string }[],
) {
  const movements = [];
  for (const line of lines) {
    if (line.itemType === 'service' || line.quantity <= 0) continue;
    movements.push({
      itemId: line.itemId,
      warehouseId,
      locationId: null as string | null,
      batchId: null as string | null,
      bucket: 'on_hand' as const,
      quantity: qty(line.quantity),
      movementType: 'customer_return' as const,
      reasonCode: 'customer_return' as const,
      reason: `Restock ${sourceRef}`,
      sourceType: 'pos_void',
      sourceId,
      sourceRef,
    });
  }
  if (movements.length) await ledger.post(tx, { organizationId: scope.organizationId, workspaceId: scope.workspaceId, actor: scope.auditActor, settings: scope.settings }, movements);
}

export async function releaseRetailReservations(tx: SqlExecutor, ledger: StockLedger, scope: SupplyScope, salesOrderId: string, reason: string) {
  const lines = await tx.query<{ id: string }>(`SELECT id FROM sls_order_lines WHERE order_id = $1`, [salesOrderId]);
  await new SalesStock(ledger).release(tx, scope, lines.map((l) => l.id), reason);
  await tx.query(`UPDATE sls_orders SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1 AND status <> 'cancelled'`, [salesOrderId]);
}

export async function voidRetailBooks(tx: SqlExecutor, invoiceId: string | null) {
  if (!invoiceId) return;
  await tx.query(`UPDATE sls_payments SET status = 'reversed', reversed_at = now(), updated_at = now() WHERE invoice_id = $1 AND status = 'recorded'`, [invoiceId]);
  await tx.query(`UPDATE sls_payment_links SET status = 'cancelled', updated_at = now() WHERE invoice_id = $1 AND status = 'open'`, [invoiceId]);
  await tx.query(`UPDATE crm_invoices SET status = 'void', amount_paid = 0, updated_at = now() WHERE id = $1`, [invoiceId]);
}

export async function markCommercePaid(tx: SqlExecutor, invoiceId: string) {
  await tx.query(`UPDATE pos_orders SET status = 'paid' WHERE invoice_id = $1 AND status = 'awaiting_payment'`, [invoiceId]);
  await tx.query(`UPDATE shp_orders SET status = 'paid', updated_at = now() WHERE invoice_id = $1 AND status = 'placed'`, [invoiceId]);
}

export { PICKABLE_SQL };
