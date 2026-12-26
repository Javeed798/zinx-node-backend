import { createHmac, timingSafeEqual } from 'node:crypto';

import { DomainError } from '../../errors/domain-error.js';

export const PROVIDERS = ['stripe', 'razorpay'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const PROVIDER_LABEL: Record<Provider, string> = { stripe: 'Stripe', razorpay: 'Razorpay' };

/** Currencies Razorpay settles natively; Stripe takes nearly any. */
export const RAZORPAY_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'SGD', 'AED', 'AUD', 'CAD', 'MYR', 'HKD', 'JPY', 'SAR', 'QAR', 'ZAR', 'NPR', 'LKR'] as const;

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** Amount in the currency's minor unit (cents, paise), as both providers expect. */
export function minorUnits(amount: number, currency: string): number {
  const c = currency.toUpperCase();
  const digits = ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
  return Math.round(amount * 10 ** digits);
}

export type GatewayKeys = { keyId: string; secret: string };

export type CheckoutRequest = {
  attemptId: string;
  linkToken: string;
  title: string;
  description: string;
  amount: number;
  currency: string;
  customerEmail: string | null;
  successUrl: string;
  cancelUrl: string;
};

export type Checkout = {
  providerRef: string;
  /** Where to send the customer (Stripe); null when the page opens the provider's own widget (Razorpay). */
  redirectUrl: string | null;
  /** What the page needs to open the widget. */
  client: Record<string, string | number | null>;
};

/** What the provider says about a checkout right now. */
export type CheckoutState =
  | { status: 'paid'; amount: number; currency: string; paymentRef: string }
  | { status: 'pending' }
  | { status: 'failed'; reason: string };

export type GatewayBases = { stripe: string; razorpay: string };

async function call<T>(provider: Provider, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new DomainError('PAY_PROVIDER_UNREACHABLE', `${PROVIDER_LABEL[provider]} did not respond; try again in a moment`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; description?: string } };
  if (!res.ok) {
    const message = body.error?.message ?? body.error?.description ?? `HTTP ${res.status}`;
    throw new DomainError('PAY_PROVIDER_ERROR', `${PROVIDER_LABEL[provider]}: ${message}`, { status: res.status });
  }
  return body;
}

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

function fromMinor(minor: number, currency: string): number {
  const c = currency.toUpperCase();
  const digits = ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
  return Math.round((minor / 10 ** digits) * 100) / 100;
}

// ---------------------------------------------------------------- Stripe

type StripeSession = {
  id: string;
  url: string | null;
  status: 'open' | 'complete' | 'expired';
  payment_status: 'paid' | 'unpaid' | 'no_payment_required';
  amount_total: number | null;
  currency: string | null;
  payment_intent: string | null;
};

async function stripeCheckout(base: string, keys: GatewayKeys, r: CheckoutRequest): Promise<Checkout> {
  const form = new URLSearchParams({
    mode: 'payment',
    success_url: r.successUrl,
    cancel_url: r.cancelUrl,
    client_reference_id: r.attemptId,
    'metadata[attempt_id]': r.attemptId,
    'metadata[link_token]': r.linkToken,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': r.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(minorUnits(r.amount, r.currency)),
    'line_items[0][price_data][product_data][name]': r.title,
    'line_items[0][price_data][product_data][description]': r.description,
    'payment_intent_data[description]': r.title,
  });
  if (r.customerEmail) form.set('customer_email', r.customerEmail);
  const session = await call<StripeSession>('stripe', `${base}/v1/checkout/sessions`, {
    method: 'POST',
    headers: { authorization: basic(keys.secret, ''), 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': r.attemptId },
    body: form.toString(),
  });
  return { providerRef: session.id, redirectUrl: session.url, client: {} };
}

async function stripeState(base: string, keys: GatewayKeys, ref: string): Promise<CheckoutState> {
  const s = await call<StripeSession>('stripe', `${base}/v1/checkout/sessions/${encodeURIComponent(ref)}`, { headers: { authorization: basic(keys.secret, '') } });
  if (s.payment_status === 'paid' && s.amount_total !== null && s.currency) {
    return { status: 'paid', amount: fromMinor(s.amount_total, s.currency), currency: s.currency.toUpperCase(), paymentRef: s.payment_intent ?? s.id };
  }
  if (s.status === 'expired') return { status: 'failed', reason: 'Checkout expired' };
  return { status: 'pending' };
}

/** Stripe signs `${t}.${body}` with the endpoint secret; the header lists `t=` and one or more `v1=`. */
export function verifyStripeSignature(raw: Buffer, header: string | undefined, secret: string, now = Date.now()): boolean {
  if (!header) return false;
  const parts = header.split(',').map((p) => p.trim().split('=', 2) as [string, string]);
  const t = parts.find(([k]) => k === 't')?.[1];
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !/^\d+$/.test(t) || !signatures.length) return false;
  if (Math.abs(now / 1000 - Number(t)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return signatures.some((sig) => safeEqual(sig, expected));
}

// ---------------------------------------------------------------- Razorpay

type RazorpayOrder = { id: string; amount: number; currency: string; status: 'created' | 'attempted' | 'paid' };
type RazorpayPayment = { id: string; status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed'; amount: number; currency: string };

async function razorpayCheckout(base: string, keys: GatewayKeys, r: CheckoutRequest): Promise<Checkout> {
  const order = await call<RazorpayOrder>('razorpay', `${base}/v1/orders`, {
    method: 'POST',
    headers: { authorization: basic(keys.keyId, keys.secret), 'content-type': 'application/json' },
    body: JSON.stringify({
      amount: minorUnits(r.amount, r.currency),
      currency: r.currency.toUpperCase(),
      receipt: r.attemptId,
      notes: { attempt_id: r.attemptId, link_token: r.linkToken, title: r.title },
    }),
  });
  return {
    providerRef: order.id,
    redirectUrl: null,
    client: { keyId: keys.keyId, orderId: order.id, amount: order.amount, currency: order.currency, name: r.title, description: r.description, email: r.customerEmail },
  };
}

/** The widget returns `HMAC_SHA256(order_id|payment_id)` keyed with the key secret. */
export function verifyRazorpayCheckout(secret: string, orderId: string, paymentId: string, signature: string): boolean {
  return safeEqual(createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex'), signature);
}

async function razorpayState(base: string, keys: GatewayKeys, ref: string): Promise<CheckoutState> {
  const auth = { authorization: basic(keys.keyId, keys.secret) };
  const order = await call<RazorpayOrder>('razorpay', `${base}/v1/orders/${encodeURIComponent(ref)}`, { headers: auth });
  if (order.status !== 'paid') return { status: 'pending' };
  const { items } = await call<{ items: RazorpayPayment[] }>('razorpay', `${base}/v1/orders/${encodeURIComponent(ref)}/payments`, { headers: auth });
  const paid = items.find((p) => p.status === 'captured') ?? items.find((p) => p.status === 'authorized');
  if (!paid) return { status: 'pending' };
  if (paid.status === 'authorized') {
    // Accounts on manual capture need the payment captured before the money is ours.
    await call('razorpay', `${base}/v1/payments/${encodeURIComponent(paid.id)}/capture`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: paid.amount, currency: paid.currency }),
    });
  }
  return { status: 'paid', amount: fromMinor(paid.amount, paid.currency), currency: paid.currency.toUpperCase(), paymentRef: paid.id };
}

export function verifyRazorpayWebhook(raw: Buffer, header: string | undefined, secret: string): boolean {
  return !!header && safeEqual(createHmac('sha256', secret).update(raw).digest('hex'), header);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- both

export function startCheckout(bases: GatewayBases, provider: Provider, keys: GatewayKeys, request: CheckoutRequest): Promise<Checkout> {
  return provider === 'stripe' ? stripeCheckout(bases.stripe, keys, request) : razorpayCheckout(bases.razorpay, keys, request);
}

export function checkoutState(bases: GatewayBases, provider: Provider, keys: GatewayKeys, ref: string): Promise<CheckoutState> {
  return provider === 'stripe' ? stripeState(bases.stripe, keys, ref) : razorpayState(bases.razorpay, keys, ref);
}

/** Checks the keys work by reading something harmless with them. */
export async function probeKeys(bases: GatewayBases, provider: Provider, keys: GatewayKeys): Promise<void> {
  if (provider === 'stripe') await call('stripe', `${bases.stripe}/v1/balance`, { headers: { authorization: basic(keys.secret, '') } });
  else await call('razorpay', `${bases.razorpay}/v1/orders?count=1`, { headers: { authorization: basic(keys.keyId, keys.secret) } });
}
