import { createHash, timingSafeEqual } from 'node:crypto';

import { DomainError } from '../errors/domain-error.js';

export type PayuConfig = {
  merchantKey: string;
  merchantSalt: string;
  env: 'test' | 'prod';
  paymentBase: string;
  infoBase: string;
  stub: boolean;
  s2sCards: boolean;
};

export type PayuRequestFields = {
  key: string;
  txnid: string;
  amount: string;
  productinfo: string;
  firstname: string;
  email: string;
  phone: string;
  surl: string;
  furl: string;
  udf1: string;
  udf2: string;
  udf3: string;
  udf4: string;
  udf5: string;
  hash: string;
};

export type PayuCallbackPayload = Record<string, string>;

function sha512(value: string): string {
  return createHash('sha512').update(value).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase());
  const right = Buffer.from(b.toLowerCase());
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function formatPayuAmount(amount: number): string {
  return amount.toFixed(2);
}

export function requestHash(input: {
  key: string;
  txnid: string;
  amount: string;
  productinfo: string;
  firstname: string;
  email: string;
  udf1?: string;
  udf2?: string;
  udf3?: string;
  udf4?: string;
  udf5?: string;
  salt: string;
}): string {
  const parts = [
    input.key,
    input.txnid,
    input.amount,
    input.productinfo,
    input.firstname,
    input.email,
    input.udf1 ?? '',
    input.udf2 ?? '',
    input.udf3 ?? '',
    input.udf4 ?? '',
    input.udf5 ?? '',
    '',
    '',
    '',
    '',
    '',
    input.salt,
  ];
  return sha512(parts.join('|'));
}

export function reverseHash(payload: PayuCallbackPayload, salt: string): string {
  const status = payload.status ?? '';
  const udf1 = payload.udf1 ?? '';
  const udf2 = payload.udf2 ?? '';
  const udf3 = payload.udf3 ?? '';
  const udf4 = payload.udf4 ?? '';
  const udf5 = payload.udf5 ?? '';
  const base = [
    salt,
    status,
    '',
    '',
    '',
    '',
    '',
    udf5,
    udf4,
    udf3,
    udf2,
    udf1,
    payload.email ?? '',
    payload.firstname ?? '',
    payload.productinfo ?? '',
    payload.amount ?? '',
    payload.txnid ?? '',
    payload.key ?? '',
  ].join('|');
  const additional = payload.additionalCharges ?? payload.additional_charges;
  return sha512(additional ? `${additional}|${base}` : base);
}

export function verifyReverseHash(payload: PayuCallbackPayload, salt: string): boolean {
  const incoming = payload.hash ?? '';
  if (!incoming) return false;
  return safeEqual(incoming, reverseHash(payload, salt));
}

export function commandHash(key: string, command: string, var1: string, salt: string): string {
  return sha512(`${key}|${command}|${var1}|${salt}`);
}

export function buildHostedFields(config: PayuConfig, input: Omit<PayuRequestFields, 'key' | 'hash'>): PayuRequestFields {
  const fields: PayuRequestFields = {
    key: config.merchantKey,
    ...input,
    hash: '',
  };
  fields.hash = requestHash({ ...fields, salt: config.merchantSalt });
  return fields;
}

export type PayuVerifyResult =
  | { status: 'paid'; amount: number; mihpayid: string; raw: Record<string, unknown> }
  | { status: 'pending' }
  | { status: 'failed'; reason: string };

export class PayuClient {
  constructor(private readonly config: PayuConfig) {}

  get configured(): boolean {
    return this.config.stub || (this.config.merchantKey.length > 0 && this.config.merchantSalt.length > 0);
  }

  hostedFields(input: Omit<PayuRequestFields, 'key' | 'hash'>): PayuRequestFields {
    this.assertConfigured();
    return buildHostedFields(this.config, input);
  }

  paymentAction(): string {
    return `${this.config.paymentBase.replace(/\/$/, '')}/_payment`;
  }

  async initiateS2s(fields: PayuRequestFields, extra: Record<string, string>): Promise<{ redirectUrl: string | null; acsHtml: string | null; raw: Record<string, unknown> }> {
    this.assertConfigured();
    if (this.config.stub) {
      return { redirectUrl: null, acsHtml: null, raw: { stub: true, txnid: fields.txnid } };
    }
    const body = new URLSearchParams({ ...fields, ...extra, txn_s2s_flow: extra.txn_s2s_flow ?? '4' });
    const res = await fetch(this.paymentAction(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(20_000),
      redirect: 'manual',
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { html: text.slice(0, 2000) };
    }
    const result = (parsed.result ?? parsed) as Record<string, unknown>;
    const redirectUrl =
      (typeof result.acsUrl === 'string' && result.acsUrl) ||
      (typeof result.postUrl === 'string' && result.postUrl) ||
      (typeof parsed.redirectUrl === 'string' && parsed.redirectUrl) ||
      res.headers.get('location');
    const acsHtml = typeof result.acsTemplate === 'string' ? Buffer.from(result.acsTemplate, 'base64').toString('utf8') : null;
    if (!res.ok && res.status >= 400) {
      throw new DomainError('PAYU_S2S_FAILED', 'PayU did not accept the payment request', { status: res.status });
    }
    return { redirectUrl: redirectUrl || null, acsHtml, raw: parsed };
  }

  async verifyPayment(txnid: string): Promise<PayuVerifyResult> {
    this.assertConfigured();
    if (this.config.stub) {
      return { status: 'pending' };
    }
    const hash = commandHash(this.config.merchantKey, 'verify_payment', txnid, this.config.merchantSalt);
    const body = new URLSearchParams({
      key: this.config.merchantKey,
      command: 'verify_payment',
      var1: txnid,
      hash,
    });
    const res = await fetch(`${this.config.infoBase.replace(/\/$/, '')}/merchant/postservice.php?form=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      status?: number | string;
      transaction_details?: Record<string, { status?: string; amt?: string; mihpayid?: string; unmappedstatus?: string }>;
    };
    const detail = json.transaction_details?.[txnid];
    if (!detail) return { status: 'failed', reason: 'PayU did not return this transaction' };
    const state = (detail.status ?? detail.unmappedstatus ?? '').toLowerCase();
    if (state === 'success' || state === 'captured') {
      return {
        status: 'paid',
        amount: Number(detail.amt ?? 0),
        mihpayid: detail.mihpayid ?? '',
        raw: detail as Record<string, unknown>,
      };
    }
    if (state === 'pending' || state === 'initiated') return { status: 'pending' };
    return { status: 'failed', reason: detail.status ?? 'Payment was not captured' };
  }

  private assertConfigured(): void {
    if (!this.configured) {
      throw new DomainError('PAYU_NOT_CONFIGURED', 'PayU merchant key and salt are not configured');
    }
  }
}

export function payuConfigFromEnv(input: {
  merchantKey?: string;
  merchantSalt?: string;
  env: 'test' | 'prod';
  paymentBase?: string;
  infoBase?: string;
  stub: boolean;
  s2sCards: boolean;
}): PayuConfig {
  const test = input.env !== 'prod';
  return {
    merchantKey: input.merchantKey ?? '',
    merchantSalt: input.merchantSalt ?? '',
    env: input.env,
    paymentBase: (input.paymentBase ?? (test ? 'https://test.payu.in' : 'https://secure.payu.in')).replace(/\/$/, ''),
    infoBase: (input.infoBase ?? (test ? 'https://test.payu.in' : 'https://info.payu.in')).replace(/\/$/, ''),
    stub: input.stub,
    s2sCards: input.s2sCards,
  };
}
