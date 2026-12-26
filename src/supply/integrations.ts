import type { Logger } from '../common/logger.js';

/**
 * Replaceable integration boundaries for Supply Chain. Every port has a
 * no-op default so the module works stand-alone; real adapters (QuickBooks,
 * Xero, SAP, Shopify, carriers, tax engines, payment rails, marketplaces)
 * register themselves here without touching the domain services.
 */

export type SyncResult = { ok: boolean; externalRef: string | null; message?: string };

export interface AccountingPort {
  readonly name: string;
  pushVendor(input: { workspaceId: string; vendorId: string; payload: Record<string, unknown> }): Promise<SyncResult>;
  pushBill(input: { workspaceId: string; invoiceId: string; payload: Record<string, unknown> }): Promise<SyncResult>;
  pushPayment(input: { workspaceId: string; paymentId: string; payload: Record<string, unknown> }): Promise<SyncResult>;
  pushInventoryJournal(input: { workspaceId: string; correlationId: string; lines: Record<string, unknown>[] }): Promise<SyncResult>;
}

export interface ErpPort {
  readonly name: string;
  pushPurchaseOrder(input: { workspaceId: string; poId: string; payload: Record<string, unknown> }): Promise<SyncResult>;
}

export interface CommercePort {
  readonly name: string;
  pushStockLevels(input: { workspaceId: string; levels: { sku: string; available: number }[] }): Promise<SyncResult>;
}

export interface ShippingPort {
  readonly name: string;
  track(input: { carrier: string; trackingNo: string }): Promise<{ status: string; eta: string | null; events: { at: string; text: string }[] }>;
}

export interface TaxPort {
  readonly name: string;
  quote(input: { workspaceId: string; lines: { amount: number; taxCode: string | null; rate: number }[] }): Promise<{ lines: { tax: number }[] }>;
}

export interface PaymentPort {
  readonly name: string;
  initiate(input: { workspaceId: string; paymentId: string; amount: number; currency: string; vendor: Record<string, unknown> }): Promise<SyncResult & { status: 'processing' | 'paid' | 'failed' }>;
}

export interface MarketplacePort {
  readonly name: string;
  searchOffers(input: { query: string }): Promise<{ title: string; price: number; currency: string; url: string }[]>;
}

export interface BarcodePort {
  readonly name: string;
  /** Normalises scanner input (e.g. strips GS1 application identifiers). */
  normalise(raw: string): string;
}

class NoopAccounting implements AccountingPort {
  readonly name = 'none';
  async pushVendor() { return { ok: true, externalRef: null, message: 'No accounting integration configured' }; }
  async pushBill() { return { ok: true, externalRef: null, message: 'No accounting integration configured' }; }
  async pushPayment() { return { ok: true, externalRef: null, message: 'No accounting integration configured' }; }
  async pushInventoryJournal() { return { ok: true, externalRef: null, message: 'No accounting integration configured' }; }
}

class NoopErp implements ErpPort {
  readonly name = 'none';
  async pushPurchaseOrder() { return { ok: true, externalRef: null }; }
}

class NoopCommerce implements CommercePort {
  readonly name = 'none';
  async pushStockLevels() { return { ok: true, externalRef: null }; }
}

class ManualShipping implements ShippingPort {
  readonly name = 'manual';
  async track(input: { carrier: string; trackingNo: string }) {
    return { status: 'unknown', eta: null, events: [{ at: new Date().toISOString(), text: `Tracking ${input.trackingNo} with ${input.carrier} is not connected` }] };
  }
}

class RateTax implements TaxPort {
  readonly name = 'rate';
  async quote(input: { lines: { amount: number; rate: number }[] }) {
    return { lines: input.lines.map((l) => ({ tax: Math.round(l.amount * l.rate) / 100 })) };
  }
}

class ManualPayments implements PaymentPort {
  readonly name = 'manual';
  async initiate() { return { ok: true, externalRef: null, status: 'paid' as const }; }
}

class NoopMarketplace implements MarketplacePort {
  readonly name = 'none';
  async searchOffers() { return []; }
}

class Gs1Barcode implements BarcodePort {
  readonly name = 'gs1';
  normalise(raw: string): string {
    const trimmed = raw.replace(/[\u0000-\u001f]/g, '').trim();
    const gtin = /^\(?01\)?(\d{14})/.exec(trimmed);
    return gtin ? gtin[1]! : trimmed;
  }
}

export class IntegrationRegistry {
  accounting: AccountingPort = new NoopAccounting();
  erp: ErpPort = new NoopErp();
  commerce: CommercePort = new NoopCommerce();
  shipping: ShippingPort = new ManualShipping();
  tax: TaxPort = new RateTax();
  payments: PaymentPort = new ManualPayments();
  marketplace: MarketplacePort = new NoopMarketplace();
  barcode: BarcodePort = new Gs1Barcode();

  constructor(private readonly logger: Logger) {}

  describe() {
    return {
      accounting: this.accounting.name,
      erp: this.erp.name,
      commerce: this.commerce.name,
      shipping: this.shipping.name,
      tax: this.tax.name,
      payments: this.payments.name,
      marketplace: this.marketplace.name,
      barcode: this.barcode.name,
    };
  }

  /** Fire-and-forget sync with logging; integration failures never roll back business data. */
  async safely(label: string, fn: () => Promise<SyncResult>): Promise<SyncResult> {
    try {
      return await fn();
    } catch (error) {
      this.logger.warn({ err: error, label }, 'supply integration call failed');
      return { ok: false, externalRef: null, message: error instanceof Error ? error.message : 'failed' };
    }
  }
}
