import { createHash } from 'node:crypto';

import { money } from '../supply/common.js';

export type TaxRegime = 'IN' | 'EU' | 'US' | 'GB';
export type SupplyType = 'intra' | 'inter' | 'export' | 'b2c' | 'reverse_charge' | 'domestic';

export type TaxSettings = {
  regime: TaxRegime;
  gstin: string | null;
  legalName: string | null;
  homeState: string;
  homeCountry: string;
  originPostcode: string | null;
  einvoiceEnabled: boolean;
  ewayEnabled: boolean;
  ewayThreshold: number;
};

export type TaxNexus = {
  country: string;
  region: string;
  registered: boolean;
  taxId: string | null;
  rate: number;
};

export type TaxParty = {
  taxId: string | null;
  region: string | null;
  country: string | null;
};

export type TaxLineInput = {
  id: string;
  itemType: string | null;
  hsnCode: string | null;
  taxClass: string | null;
  description: string;
  netAmount: number;
  taxRate: number;
  taxAmount: number;
};

export type TaxLineResult = {
  id: string;
  hsnCode: string;
  taxRate: number;
  taxAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  vatAmount: number;
  salesTaxAmount: number;
  placeOfSupply: string;
};

export type InvoiceTaxResult = {
  regime: TaxRegime;
  placeOfSupply: string;
  supplyType: SupplyType;
  reverseCharge: boolean;
  taxTotal: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  vatTotal: number;
  salesTaxTotal: number;
  lines: TaxLineResult[];
};

export type EinvoicePayload = {
  irn: string;
  ackNo: string;
  qr: string;
  ewayBillNo: string | null;
  ewayValidUntil: string | null;
};

const GST_STATE_CODES: Record<string, string> = {
  '01': 'JK', JK: 'JK', 'JAMMU AND KASHMIR': 'JK', 'JAMMU & KASHMIR': 'JK',
  '02': 'HP', HP: 'HP', 'HIMACHAL PRADESH': 'HP',
  '03': 'PB', PB: 'PB', PUNJAB: 'PB',
  '04': 'CH', CH: 'CH', CHANDIGARH: 'CH',
  '05': 'UK', UK: 'UK', UT: 'UK', UTTARAKHAND: 'UK',
  '06': 'HR', HR: 'HR', HARYANA: 'HR',
  '07': 'DL', DL: 'DL', DELHI: 'DL', 'NEW DELHI': 'DL',
  '08': 'RJ', RJ: 'RJ', RAJASTHAN: 'RJ',
  '09': 'UP', UP: 'UP', 'UTTAR PRADESH': 'UP',
  '10': 'BR', BR: 'BR', BIHAR: 'BR',
  '11': 'SK', SK: 'SK', SIKKIM: 'SK',
  '12': 'AR', AR: 'AR', 'ARUNACHAL PRADESH': 'AR',
  '13': 'NL', NL: 'NL', NAGALAND: 'NL',
  '14': 'MN', MN: 'MN', MANIPUR: 'MN',
  '15': 'MZ', MZ: 'MZ', MIZORAM: 'MZ',
  '16': 'TR', TR: 'TR', TRIPURA: 'TR',
  '17': 'ML', ML: 'ML', MEGHALAYA: 'ML',
  '18': 'AS', AS: 'AS', ASSAM: 'AS',
  '19': 'WB', WB: 'WB', 'WEST BENGAL': 'WB',
  '20': 'JH', JH: 'JH', JHARKHAND: 'JH',
  '21': 'OD', OD: 'OD', OR: 'OD', ODISHA: 'OD', ORISSA: 'OD',
  '22': 'CT', CT: 'CT', CG: 'CT', CHHATTISGARH: 'CT',
  '23': 'MP', MP: 'MP', 'MADHYA PRADESH': 'MP',
  '24': 'GJ', GJ: 'GJ', GUJARAT: 'GJ',
  '26': 'DN', DN: 'DN', 'DADRA AND NAGAR HAVELI': 'DN',
  '27': 'MH', MH: 'MH', MAHARASHTRA: 'MH',
  '29': 'KA', KA: 'KA', KARNATAKA: 'KA',
  '30': 'GA', GA: 'GA', GOA: 'GA',
  '31': 'LD', LD: 'LD', LAKSHADWEEP: 'LD',
  '32': 'KL', KL: 'KL', KERALA: 'KL',
  '33': 'TN', TN: 'TN', 'TAMIL NADU': 'TN',
  '34': 'PY', PY: 'PY', PUDUCHERRY: 'PY', PONDICHERRY: 'PY',
  '35': 'AN', AN: 'AN', 'ANDAMAN AND NICOBAR': 'AN',
  '36': 'TG', TG: 'TG', TS: 'TG', TELANGANA: 'TG',
  '37': 'AP', AP: 'AP', 'ANDHRA PRADESH': 'AP',
  '38': 'LA', LA: 'LA', LADAKH: 'LA',
};

export const DEFAULT_TAX_SETTINGS: TaxSettings = {
  regime: 'IN',
  gstin: null,
  legalName: null,
  homeState: 'KA',
  homeCountry: 'IN',
  originPostcode: null,
  einvoiceEnabled: true,
  ewayEnabled: true,
  ewayThreshold: 50000,
};

export function regimeFromCurrency(currency: string): TaxRegime {
  const code = currency.toUpperCase();
  if (code === 'INR') return 'IN';
  if (code === 'GBP') return 'GB';
  if (code === 'EUR') return 'EU';
  return 'US';
}

export function defaultsForCurrency(currency: string): TaxSettings {
  const regime = regimeFromCurrency(currency);
  if (regime === 'IN') return { ...DEFAULT_TAX_SETTINGS, regime, homeCountry: 'IN', homeState: 'KA' };
  if (regime === 'GB') return { ...DEFAULT_TAX_SETTINGS, regime, homeCountry: 'GB', homeState: 'ENG', einvoiceEnabled: false, ewayEnabled: false };
  if (regime === 'EU') return { ...DEFAULT_TAX_SETTINGS, regime, homeCountry: 'DE', homeState: 'BE', einvoiceEnabled: false, ewayEnabled: false };
  return { ...DEFAULT_TAX_SETTINGS, regime: 'US', homeCountry: 'US', homeState: 'CA', einvoiceEnabled: false, ewayEnabled: false };
}

export function gstinState(gstin: string | null | undefined): string | null {
  const value = (gstin ?? '').trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z0-9]{13}$/.test(value)) return null;
  return GST_STATE_CODES[value.slice(0, 2)] ?? null;
}

export function normalizeRegion(value: string | null | undefined): string | null {
  if (!value) return null;
  const raw = value.trim().toUpperCase();
  if (!raw) return null;
  if (GST_STATE_CODES[raw]) return GST_STATE_CODES[raw];
  const gstin = gstinState(raw);
  if (gstin) return gstin;
  if (/^[A-Z]{2}$/.test(raw)) return raw;
  return raw.slice(0, 40);
}

export function defaultHsn(itemType: string | null, taxClass: string | null): string {
  if (taxClass === 'exempt' || taxClass === 'zero') return itemType === 'service' ? '999799' : '000000';
  return itemType === 'service' ? '998314' : '847130';
}

export function placeOfSupply(settings: TaxSettings, party: TaxParty): { place: string; country: string } {
  const country = (party.country ?? gstinCountry(party.taxId) ?? settings.homeCountry).toUpperCase();
  const region = normalizeRegion(party.region) ?? gstinState(party.taxId) ?? settings.homeState;
  if (settings.regime === 'IN') return { place: region, country: country === 'IN' || !party.country ? 'IN' : country };
  if (settings.regime === 'US') return { place: region, country: country || 'US' };
  return { place: country, country };
}

function gstinCountry(taxId: string | null): string | null {
  return gstinState(taxId) ? 'IN' : null;
}

export function supplyTypeFor(settings: TaxSettings, party: TaxParty, place: { place: string; country: string }): SupplyType {
  if (place.country !== settings.homeCountry) return 'export';
  if (settings.regime === 'IN') {
    if (!party.taxId) return place.place === settings.homeState ? 'b2c' : 'inter';
    return place.place === settings.homeState ? 'intra' : 'inter';
  }
  if ((settings.regime === 'EU' || settings.regime === 'GB') && party.taxId && place.country !== settings.homeCountry) return 'reverse_charge';
  if (settings.regime === 'EU' && party.taxId && place.place !== settings.homeCountry) return 'reverse_charge';
  return 'domestic';
}

export function nexusRate(settings: TaxSettings, nexus: readonly TaxNexus[], place: { place: string; country: string }): number | null {
  if (settings.regime !== 'US' || nexus.length === 0) return null;
  const hit = nexus.find((row) => row.registered && row.country.toUpperCase() === place.country && normalizeRegion(row.region) === normalizeRegion(place.place));
  if (!hit) return 0;
  return hit.rate;
}

export function computeInvoiceTax(input: {
  settings: TaxSettings;
  party: TaxParty;
  nexus: readonly TaxNexus[];
  lines: readonly TaxLineInput[];
  reprice?: boolean;
}): InvoiceTaxResult {
  const place = placeOfSupply(input.settings, input.party);
  const supplyType = supplyTypeFor(input.settings, input.party, place);
  const reverseCharge = supplyType === 'reverse_charge' || supplyType === 'export';
  const usRate = nexusRate(input.settings, input.nexus, place);
  const lines: TaxLineResult[] = input.lines.map((line) => {
    const exempt = line.taxClass === 'exempt' || line.taxClass === 'zero' || (Boolean(input.reprice) && reverseCharge);
    let taxRate = line.taxRate;
    let taxAmount = line.taxAmount;
    if (input.reprice && usRate != null) {
      taxRate = exempt ? 0 : usRate;
      taxAmount = money(line.netAmount * (taxRate / 100));
    }
    if (exempt) {
      taxRate = 0;
      taxAmount = 0;
    }
    const hsnCode = line.hsnCode?.trim() || defaultHsn(line.itemType, line.taxClass);
    const intra = input.settings.regime === 'IN' && (supplyType === 'intra' || supplyType === 'b2c') && place.place === input.settings.homeState;
    let cgstAmount = 0;
    let sgstAmount = 0;
    let igstAmount = 0;
    let vatAmount = 0;
    let salesTaxAmount = 0;
    if (input.settings.regime === 'IN') {
      if (intra) {
        cgstAmount = money(taxAmount / 2);
        sgstAmount = money(taxAmount - cgstAmount);
      } else {
        igstAmount = taxAmount;
      }
    } else if (input.settings.regime === 'US') {
      salesTaxAmount = taxAmount;
    } else {
      vatAmount = taxAmount;
    }
    return {
      id: line.id,
      hsnCode,
      taxRate,
      taxAmount,
      cgstAmount,
      sgstAmount,
      igstAmount,
      vatAmount,
      salesTaxAmount,
      placeOfSupply: place.place,
    };
  });
  const taxTotal = money(lines.reduce((sum, line) => sum + line.taxAmount, 0));
  return {
    regime: input.settings.regime,
    placeOfSupply: place.place,
    supplyType,
    reverseCharge,
    taxTotal,
    cgstTotal: money(lines.reduce((sum, line) => sum + line.cgstAmount, 0)),
    sgstTotal: money(lines.reduce((sum, line) => sum + line.sgstAmount, 0)),
    igstTotal: money(lines.reduce((sum, line) => sum + line.igstAmount, 0)),
    vatTotal: money(lines.reduce((sum, line) => sum + line.vatAmount, 0)),
    salesTaxTotal: money(lines.reduce((sum, line) => sum + line.salesTaxAmount, 0)),
    lines,
  };
}

export function issueEinvoice(input: {
  settings: TaxSettings;
  invoiceNumber: string;
  issuedOn: string;
  amount: number;
  hasGoods: boolean;
}): EinvoicePayload {
  const seller = (input.settings.gstin ?? 'UNREGISTERED').toUpperCase();
  const irn = createHash('sha256').update(`${seller}|${input.invoiceNumber}|${input.issuedOn}|${money(input.amount)}`).digest('hex');
  const ackNo = `ACK${irn.slice(0, 12).toUpperCase()}`;
  const qr = JSON.stringify({
    SellerGstin: seller,
    DocNo: input.invoiceNumber,
    DocDt: input.issuedOn,
    TotInvVal: money(input.amount),
    Irn: irn,
  });
  const needsEway = input.settings.ewayEnabled && input.hasGoods && input.amount >= input.settings.ewayThreshold;
  const ewayBillNo = needsEway ? irn.replace(/\D/g, '').slice(0, 12).padEnd(12, '0') : null;
  return {
    irn,
    ackNo,
    qr,
    ewayBillNo,
    ewayValidUntil: needsEway ? addDays(input.issuedOn, 1) : null,
  };
}

export function gstReturnBoxes(input: {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  invoices: number;
  einvoices: number;
  inputTax: number;
}): Record<string, number> {
  const output = money(input.cgst + input.sgst + input.igst);
  return {
    '3.1a_taxable': money(input.taxable),
    '3.1a_igst': money(input.igst),
    '3.1a_cgst': money(input.cgst),
    '3.1a_sgst': money(input.sgst),
    '3.1a_output': output,
    '4a_itc': money(input.inputTax),
    'invoices': input.invoices,
    'einvoices': input.einvoices,
    net_payable: money(output - input.inputTax),
  };
}

export function vatReturnBoxes(input: { outputTax: number; inputTax: number; taxable: number }): Record<string, number> {
  return {
    box1_vat_due: money(input.outputTax),
    box4_vat_reclaimed: money(input.inputTax),
    box5_net: money(input.outputTax - input.inputTax),
    box6_sales: money(input.taxable),
  };
}

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
