import { randomUUID } from 'node:crypto';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { money } from '../supply/common.js';
import {
  computeInvoiceTax,
  defaultsForCurrency,
  gstReturnBoxes,
  issueEinvoice,
  type TaxNexus,
  type TaxRegime,
  type TaxSettings,
  vatReturnBoxes,
} from './tax-engine.js';

export type TaxSettingsRow = TaxSettings & { workspaceId: string };

type InvoiceRow = {
  id: string;
  number: string;
  status: string;
  companyId: string | null;
  amount: number;
  subtotal: number;
  taxTotal: number;
  amountPaid: number;
  issuedOn: string;
  salesOrderId: string | null;
  irn: string | null;
  einvoiceStatus: string;
};

export async function loadTaxSettings(tx: SqlExecutor, workspaceId: string, currency = 'INR'): Promise<TaxSettingsRow> {
  const [row] = await tx.query<{
    regime: TaxRegime; gstin: string | null; legalName: string | null; homeState: string; homeCountry: string;
    originPostcode: string | null; einvoiceEnabled: boolean; ewayEnabled: boolean; ewayThreshold: number;
  }>(
    `SELECT regime, gstin, legal_name AS "legalName", home_state AS "homeState", home_country AS "homeCountry",
            origin_postcode AS "originPostcode", einvoice_enabled AS "einvoiceEnabled", eway_enabled AS "ewayEnabled",
            eway_threshold::float AS "ewayThreshold"
       FROM fin_tax_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  if (row) return { workspaceId, ...row };
  const defaults = defaultsForCurrency(currency);
  await tx.query(
    `INSERT INTO fin_tax_settings (workspace_id, regime, gstin, legal_name, home_state, home_country, origin_postcode,
                                   einvoice_enabled, eway_enabled, eway_threshold)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (workspace_id) DO NOTHING`,
    [workspaceId, defaults.regime, defaults.gstin, defaults.legalName, defaults.homeState, defaults.homeCountry,
      defaults.originPostcode, defaults.einvoiceEnabled, defaults.ewayEnabled, defaults.ewayThreshold],
  );
  return { workspaceId, ...defaults };
}

export async function loadTaxNexus(tx: SqlExecutor, workspaceId: string): Promise<TaxNexus[]> {
  return tx.query<TaxNexus>(
    `SELECT country, region, registered, tax_id AS "taxId", rate::float AS rate
       FROM fin_tax_nexus WHERE workspace_id = $1 ORDER BY country, region`,
    [workspaceId],
  );
}

export async function saveTaxSettings(tx: SqlExecutor, workspaceId: string, patch: Partial<TaxSettings>, currency: string): Promise<TaxSettingsRow> {
  const current = await loadTaxSettings(tx, workspaceId, currency);
  const next: TaxSettings = {
    regime: patch.regime ?? current.regime,
    gstin: patch.gstin === undefined ? current.gstin : patch.gstin,
    legalName: patch.legalName === undefined ? current.legalName : patch.legalName,
    homeState: patch.homeState ?? current.homeState,
    homeCountry: patch.homeCountry ?? current.homeCountry,
    originPostcode: patch.originPostcode === undefined ? current.originPostcode : patch.originPostcode,
    einvoiceEnabled: patch.einvoiceEnabled ?? current.einvoiceEnabled,
    ewayEnabled: patch.ewayEnabled ?? current.ewayEnabled,
    ewayThreshold: patch.ewayThreshold ?? current.ewayThreshold,
  };
  await tx.query(
    `INSERT INTO fin_tax_settings (workspace_id, regime, gstin, legal_name, home_state, home_country, origin_postcode,
                                   einvoice_enabled, eway_enabled, eway_threshold, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())
     ON CONFLICT (workspace_id) DO UPDATE SET
       regime = EXCLUDED.regime, gstin = EXCLUDED.gstin, legal_name = EXCLUDED.legal_name,
       home_state = EXCLUDED.home_state, home_country = EXCLUDED.home_country, origin_postcode = EXCLUDED.origin_postcode,
       einvoice_enabled = EXCLUDED.einvoice_enabled, eway_enabled = EXCLUDED.eway_enabled,
       eway_threshold = EXCLUDED.eway_threshold, updated_at = now()`,
    [workspaceId, next.regime, next.gstin, next.legalName, next.homeState, next.homeCountry, next.originPostcode,
      next.einvoiceEnabled, next.ewayEnabled, next.ewayThreshold],
  );
  return { workspaceId, ...next };
}

export async function upsertNexus(tx: SqlExecutor, workspaceId: string, body: TaxNexus): Promise<TaxNexus> {
  await tx.query(
    `INSERT INTO fin_tax_nexus (id, workspace_id, country, region, registered, tax_id, rate)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (workspace_id, country, region) DO UPDATE SET
       registered = EXCLUDED.registered, tax_id = EXCLUDED.tax_id, rate = EXCLUDED.rate`,
    [randomUUID(), workspaceId, body.country.toUpperCase(), body.region.toUpperCase(), body.registered, body.taxId, body.rate],
  );
  return { ...body, country: body.country.toUpperCase(), region: body.region.toUpperCase() };
}

export async function applyInvoiceTax(
  tx: SqlExecutor,
  workspaceId: string,
  invoiceId: string,
  options: { reprice?: boolean; issue?: boolean; currency?: string } = {},
): Promise<{ amount: number; taxTotal: number; subtotal: number }> {
  const invoice = await loadInvoiceRow(tx, workspaceId, invoiceId);
  const settings = await loadTaxSettings(tx, workspaceId, options.currency ?? 'INR');
  const nexus = await loadTaxNexus(tx, workspaceId);
  const party = await loadParty(tx, invoice.companyId);
  const lines = await tx.query<{
    id: string; itemId: string | null; itemType: string | null; hsnCode: string | null; taxClass: string | null;
    description: string; netAmount: number; taxRate: number; taxAmount: number;
  }>(
    `SELECT l.id, l.item_id AS "itemId", i.item_type AS "itemType", coalesce(l.hsn_code, i.hsn_code) AS "hsnCode",
            i.tax_class AS "taxClass", l.description, l.net_amount::float AS "netAmount", l.tax_rate::float AS "taxRate",
            l.tax_amount::float AS "taxAmount"
       FROM sls_invoice_lines l LEFT JOIN scm_items i ON i.id = l.item_id
      WHERE l.invoice_id = $1 ORDER BY l.line_no`,
    [invoiceId],
  );
  const computed = computeInvoiceTax({
    settings,
    party,
    nexus,
    reprice: Boolean(options.reprice) && invoice.amountPaid <= 0,
    lines: lines.length ? lines : [{
      id: invoice.id, itemType: 'service', hsnCode: null, taxClass: 'standard', description: invoice.number,
      netAmount: invoice.subtotal, taxRate: invoice.subtotal > 0 ? money((invoice.taxTotal / invoice.subtotal) * 100) : 0,
      taxAmount: invoice.taxTotal,
    }],
  });

  const rewriteAmounts = Boolean(options.reprice) && invoice.amountPaid <= 0;
  for (const line of computed.lines) {
    if (line.id === invoice.id) continue;
    if (rewriteAmounts) {
      await tx.query(
        `UPDATE sls_invoice_lines SET hsn_code = $2, tax_rate = $3, tax_amount = $4, cgst_amount = $5, sgst_amount = $6,
                igst_amount = $7, vat_amount = $8, sales_tax_amount = $9, place_of_supply = $10
          WHERE id = $1`,
        [line.id, line.hsnCode, line.taxRate, line.taxAmount, line.cgstAmount, line.sgstAmount, line.igstAmount,
          line.vatAmount, line.salesTaxAmount, line.placeOfSupply],
      );
    } else {
      await tx.query(
        `UPDATE sls_invoice_lines SET hsn_code = $2, cgst_amount = $3, sgst_amount = $4,
                igst_amount = $5, vat_amount = $6, sales_tax_amount = $7, place_of_supply = $8
          WHERE id = $1`,
        [line.id, line.hsnCode, line.cgstAmount, line.sgstAmount, line.igstAmount,
          line.vatAmount, line.salesTaxAmount, line.placeOfSupply],
      );
    }
  }

  const taxTotal = computed.taxTotal;
  const subtotal = invoice.subtotal;
  const amount = money(subtotal + taxTotal);
  const shippingGap = money(invoice.amount - invoice.subtotal - invoice.taxTotal);
  const nextAmount = money(amount + Math.max(shippingGap, 0));
  if (options.reprice && invoice.amountPaid <= 0 && (taxTotal !== invoice.taxTotal || nextAmount !== invoice.amount)) {
    await tx.query(
      `UPDATE crm_invoices SET tax_total = $2, amount = $3, updated_at = now() WHERE id = $1`,
      [invoiceId, taxTotal, nextAmount],
    );
    if (invoice.salesOrderId) {
      await tx.query(
        `UPDATE sls_orders SET tax_total = $2, total = subtotal - discount_total + $2, updated_at = now() WHERE id = $1`,
        [invoice.salesOrderId, taxTotal],
      );
    }
  }

  await tx.query(
    `UPDATE crm_invoices SET place_of_supply = $2, supply_type = $3, tax_regime = $4, reverse_charge = $5, updated_at = now()
      WHERE id = $1`,
    [invoiceId, computed.placeOfSupply, computed.supplyType, computed.regime, computed.reverseCharge],
  );

  if (options.issue && settings.einvoiceEnabled && invoice.status !== 'draft' && invoice.status !== 'void' && !invoice.irn) {
    if (settings.regime !== 'IN' || settings.gstin) await issueInvoiceEinvoice(tx, workspaceId, invoiceId, settings);
  }

  const [fresh] = await tx.query<{ amount: number; taxTotal: number; subtotal: number }>(
    `SELECT amount::float AS amount, tax_total::float AS "taxTotal", coalesce(subtotal, amount)::float AS subtotal
       FROM crm_invoices WHERE id = $1`,
    [invoiceId],
  );
  return fresh ?? { amount: nextAmount, taxTotal, subtotal };
}

export async function issueInvoiceEinvoice(tx: SqlExecutor, workspaceId: string, invoiceId: string, settings?: TaxSettings): Promise<void> {
  const invoice = await loadInvoiceRow(tx, workspaceId, invoiceId);
  if (invoice.status === 'void') throw new ConflictError('TAX_EINVOICE_VOID', 'A void invoice cannot be e-invoiced');
  if (invoice.status === 'draft') throw new ConflictError('TAX_EINVOICE_DRAFT', 'Issue the invoice before generating an IRN');
  if (invoice.irn) return;
  const tax = settings ?? await loadTaxSettings(tx, workspaceId);
  if (!tax.einvoiceEnabled) throw new ConflictError('TAX_EINVOICE_OFF', 'E-invoicing is turned off for this workspace');
  if (tax.regime === 'IN' && !tax.gstin) throw new ConflictError('TAX_GSTIN', 'Set the company GSTIN before issuing an e-invoice');
  const [goods] = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM sls_invoice_lines l LEFT JOIN scm_items i ON i.id = l.item_id
      WHERE l.invoice_id = $1 AND coalesce(i.item_type, 'stock') <> 'service'`,
    [invoiceId],
  );
  const payload = issueEinvoice({
    settings: tax,
    invoiceNumber: invoice.number,
    issuedOn: invoice.issuedOn,
    amount: invoice.amount,
    hasGoods: (goods?.n ?? 0) > 0,
  });
  await tx.query(
    `UPDATE crm_invoices SET irn = $2, irn_ack_no = $3, irn_ack_at = now(), einvoice_status = 'issued', einvoice_qr = $4,
            eway_bill_no = $5, eway_valid_until = $6, updated_at = now()
      WHERE id = $1`,
    [invoiceId, payload.irn, payload.ackNo, payload.qr, payload.ewayBillNo, payload.ewayValidUntil],
  );
}

export async function cancelInvoiceEinvoice(tx: SqlExecutor, invoiceId: string): Promise<void> {
  await tx.query(
    `UPDATE crm_invoices SET einvoice_status = CASE WHEN irn IS NULL THEN 'none' ELSE 'cancelled' END, updated_at = now() WHERE id = $1`,
    [invoiceId],
  );
}

export async function invoiceTaxBoxes(
  tx: SqlExecutor,
  workspaceId: string,
  periodStart: string,
  periodEnd: string,
  inputTax: number,
  settings: TaxSettings,
) {
  const missing = await tx.query<{ id: string }>(
    `SELECT id FROM crm_invoices
      WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('sent','paid')
        AND coalesce(issued_on, created_at::date) BETWEEN $2 AND $3
        AND place_of_supply IS NULL`,
    [workspaceId, periodStart, periodEnd],
  );
  for (const row of missing) await applyInvoiceTax(tx, workspaceId, row.id, { currency: settings.homeCountry === 'IN' ? 'INR' : 'USD' });

  const [sales] = await tx.query<{
    taxable: number; tax: number; cgst: number; sgst: number; igst: number; vat: number; salesTax: number; invoices: number; einvoices: number;
  }>(
    `SELECT coalesce(sum(coalesce(x.subtotal, x.amount - x.tax_total)), 0)::float AS taxable,
            coalesce(sum(x.tax_total), 0)::float AS tax,
            coalesce(sum((SELECT sum(l.cgst_amount) FROM sls_invoice_lines l WHERE l.invoice_id = x.id)), 0)::float AS cgst,
            coalesce(sum((SELECT sum(l.sgst_amount) FROM sls_invoice_lines l WHERE l.invoice_id = x.id)), 0)::float AS sgst,
            coalesce(sum((SELECT sum(l.igst_amount) FROM sls_invoice_lines l WHERE l.invoice_id = x.id)), 0)::float AS igst,
            coalesce(sum((SELECT sum(l.vat_amount) FROM sls_invoice_lines l WHERE l.invoice_id = x.id)), 0)::float AS vat,
            coalesce(sum((SELECT sum(l.sales_tax_amount) FROM sls_invoice_lines l WHERE l.invoice_id = x.id)), 0)::float AS "salesTax",
            count(*)::int AS invoices,
            count(*) FILTER (WHERE x.irn IS NOT NULL)::int AS einvoices
       FROM crm_invoices x
      WHERE x.workspace_id = $1 AND x.deleted_at IS NULL AND x.status IN ('sent','paid')
        AND coalesce(x.issued_on, x.created_at::date) BETWEEN $2 AND $3`,
    [workspaceId, periodStart, periodEnd],
  );
  const [purchases] = await tx.query<{ inputTax: number; taxable: number }>(
    `SELECT coalesce(sum(tax_total), 0)::float AS "inputTax", coalesce(sum(subtotal), 0)::float AS taxable
       FROM scm_vendor_invoices
      WHERE workspace_id = $1 AND invoice_date BETWEEN $2 AND $3
        AND status IN ('approved','partially_paid','paid') AND kind = 'invoice'`,
    [workspaceId, periodStart, periodEnd],
  );
  const invoiceInput = money(purchases?.inputTax ?? 0);
  const recovered = invoiceInput > 0 ? invoiceInput : inputTax;
  const boxes = settings.regime === 'IN'
    ? gstReturnBoxes({
      taxable: sales?.taxable ?? 0,
      cgst: sales?.cgst ?? 0,
      sgst: sales?.sgst ?? 0,
      igst: sales?.igst ?? 0,
      invoices: sales?.invoices ?? 0,
      einvoices: sales?.einvoices ?? 0,
      inputTax: recovered,
    })
    : vatReturnBoxes({ outputTax: sales?.tax ?? 0, inputTax: recovered, taxable: sales?.taxable ?? 0 });
  return {
    invoiceOutput: money(sales?.tax ?? 0),
    invoiceInput: recovered,
    taxableSales: money(sales?.taxable ?? 0),
    cgst: money(sales?.cgst ?? 0),
    sgst: money(sales?.sgst ?? 0),
    igst: money(sales?.igst ?? 0),
    invoices: sales?.invoices ?? 0,
    einvoices: sales?.einvoices ?? 0,
    boxes,
  };
}

async function loadInvoiceRow(tx: SqlExecutor, workspaceId: string, invoiceId: string): Promise<InvoiceRow> {
  const [row] = await tx.query<InvoiceRow>(
    `SELECT id, invoice_number AS number, status, company_id AS "companyId", amount::float AS amount,
            coalesce(subtotal, amount)::float AS subtotal, tax_total::float AS "taxTotal", amount_paid::float AS "amountPaid",
            coalesce(issued_on, created_at::date)::text AS "issuedOn", sales_order_id AS "salesOrderId",
            irn, einvoice_status AS "einvoiceStatus"
       FROM crm_invoices WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    [invoiceId, workspaceId],
  );
  if (!row) throw new NotFoundError('Invoice', invoiceId);
  return row;
}

async function loadParty(tx: SqlExecutor, companyId: string | null) {
  if (!companyId) return { taxId: null, region: null, country: null };
  const [row] = await tx.query<{ taxId: string | null; region: string | null; country: string | null; billRegion: string | null; billCountry: string | null }>(
    `SELECT c.tax_registration_number AS "taxId", c.tax_region AS region, c.tax_country AS country,
            a.region AS "billRegion", a.country_code AS "billCountry"
       FROM crm_companies c
       LEFT JOIN crm_addresses a ON a.id = c.billing_address_id
      WHERE c.id = $1`,
    [companyId],
  );
  return {
    taxId: row?.taxId ?? null,
    region: row?.region ?? row?.billRegion ?? null,
    country: row?.country ?? row?.billCountry ?? null,
  };
}
