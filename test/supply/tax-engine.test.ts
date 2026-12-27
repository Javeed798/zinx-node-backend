import { describe, expect, it } from 'vitest';

import {
  computeInvoiceTax,
  DEFAULT_TAX_SETTINGS,
  gstReturnBoxes,
  gstinState,
  issueEinvoice,
  placeOfSupply,
} from '../../src/finance/tax-engine.js';

const intraParty = { taxId: '29AABCT1332L1ZV', region: 'KA', country: 'IN' };
const interParty = { taxId: '27AABCT1332L1Z5', region: 'MH', country: 'IN' };

describe('tax engine', () => {
  it('reads the GST state from a GSTIN', () => {
    expect(gstinState('29AABCT1332L1ZV')).toBe('KA');
    expect(gstinState('27AABCT1332L1Z5')).toBe('MH');
  });

  it('splits intra-state GST into CGST and SGST', () => {
    const result = computeInvoiceTax({
      settings: { ...DEFAULT_TAX_SETTINGS, gstin: '29AAAAA0000A1Z5' },
      party: intraParty,
      nexus: [],
      lines: [{ id: '1', itemType: 'stock', hsnCode: '847130', taxClass: 'standard', description: 'Laptop', netAmount: 10000, taxRate: 18, taxAmount: 1800 }],
    });
    expect(result.supplyType).toBe('intra');
    expect(result.placeOfSupply).toBe('KA');
    expect(result.cgstTotal).toBe(900);
    expect(result.sgstTotal).toBe(900);
    expect(result.igstTotal).toBe(0);
  });

  it('keeps historical tax when classifying an export without repricing', () => {
    const result = computeInvoiceTax({
      settings: DEFAULT_TAX_SETTINGS,
      party: { taxId: null, region: 'ON', country: 'CA' },
      nexus: [],
      lines: [{ id: '1', itemType: 'stock', hsnCode: '847130', taxClass: 'standard', description: 'Monitor', netAmount: 24000, taxRate: 18, taxAmount: 4320 }],
    });
    expect(result.supplyType).toBe('export');
    expect(result.taxTotal).toBe(4320);
    expect(result.igstTotal).toBe(4320);
  });

  it('charges IGST when the place of supply is another state', () => {
    const result = computeInvoiceTax({
      settings: DEFAULT_TAX_SETTINGS,
      party: interParty,
      nexus: [],
      lines: [{ id: '1', itemType: 'stock', hsnCode: null, taxClass: 'standard', description: 'Laptop', netAmount: 10000, taxRate: 18, taxAmount: 1800 }],
    });
    expect(result.supplyType).toBe('inter');
    expect(result.igstTotal).toBe(1800);
    expect(result.lines[0]?.hsnCode).toBe('847130');
  });

  it('zeros US sales tax outside registered nexus', () => {
    const result = computeInvoiceTax({
      settings: { ...DEFAULT_TAX_SETTINGS, regime: 'US', homeCountry: 'US', homeState: 'CA', einvoiceEnabled: false },
      party: { taxId: null, region: 'NY', country: 'US' },
      nexus: [{ country: 'US', region: 'CA', registered: true, taxId: null, rate: 7.25 }],
      reprice: true,
      lines: [{ id: '1', itemType: 'stock', hsnCode: null, taxClass: 'standard', description: 'Goods', netAmount: 100, taxRate: 8, taxAmount: 8 }],
    });
    expect(result.taxTotal).toBe(0);
    expect(result.salesTaxTotal).toBe(0);
  });

  it('issues a deterministic IRN and e-way bill above the threshold', () => {
    const payload = issueEinvoice({
      settings: { ...DEFAULT_TAX_SETTINGS, gstin: '29AAAAA0000A1Z5' },
      invoiceNumber: 'INV-100',
      issuedOn: '2026-12-27',
      amount: 59000,
      hasGoods: true,
    });
    expect(payload.irn).toHaveLength(64);
    expect(payload.ackNo.startsWith('ACK')).toBe(true);
    expect(payload.ewayBillNo).toHaveLength(12);
    expect(placeOfSupply(DEFAULT_TAX_SETTINGS, { taxId: null, region: null, country: null }).place).toBe('KA');
  });

  it('builds GSTR-3B boxes from invoice tax', () => {
    const boxes = gstReturnBoxes({ taxable: 10000, cgst: 900, sgst: 900, igst: 0, invoices: 2, einvoices: 1, inputTax: 400 });
    expect(boxes['3.1a_cgst']).toBe(900);
    expect(boxes.net_payable).toBe(1400);
  });
});
