import { PRODUCT_KEYS, type ProductKey } from '../catalog/product-modules.js';

export const PLAN_IDS = ['starter', 'growth', 'scale', 'enterprise'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export type BillingPlan = {
  readonly id: PlanId;
  readonly name: string;
  readonly tagline: string;
  readonly amountInr: number;
  readonly seatLimit: number;
  readonly products: readonly ProductKey[];
  readonly features: readonly string[];
};

const STARTER_PRODUCTS = ['wrk', 'crm'] as const satisfies readonly ProductKey[];
const GROWTH_PRODUCTS = [...STARTER_PRODUCTS, 'peo', 'sls', 'ins', 'aut'] as const satisfies readonly ProductKey[];
const SCALE_PRODUCTS = [...GROWTH_PRODUCTS, 'fin', 'svc'] as const satisfies readonly ProductKey[];

export const BILLING_PLANS: readonly BillingPlan[] = [
  {
    id: 'starter',
    name: 'Starter',
    tagline: 'Work and CRM for a small team getting the operating system in place.',
    amountInr: 1699,
    seatLimit: 10,
    products: STARTER_PRODUCTS,
    features: ['Core Work screens', 'Core CRM screens', 'Roles and permissions', '10 seats'],
  },
  {
    id: 'growth',
    name: 'Growth',
    tagline: 'Add people, selling, insights, and automations on the same login.',
    amountInr: 4199,
    seatLimit: 25,
    products: GROWTH_PRODUCTS,
    features: ['Full Work and selling CRM', 'Core People, Sales, Insights, and Automations', '25 seats'],
  },
  {
    id: 'scale',
    name: 'Scale',
    tagline: 'Finance and service for a growing company.',
    amountInr: 8499,
    seatLimit: 75,
    products: SCALE_PRODUCTS,
    features: ['Everything in Growth', 'Finance', 'Service desk', '75 seats'],
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    tagline: 'The full suite, including supply, manufacturing, and commerce.',
    amountInr: 16999,
    seatLimit: 250,
    products: PRODUCT_KEYS,
    features: ['Everything in Scale', 'Supply chain and manufacturing', 'Point of sale and storefront', '250 seats'],
  },
];

export const TRIAL_PLAN_ID: PlanId = 'starter';
export const TRIAL_DAYS = 7;
export const PAID_PERIOD_DAYS = 30;
export const PAID_GRACE_DAYS = 3;
export const EXISTING_ORG_COMPLIMENTARY_DAYS = 7;

const PLAN_BY_ID = new Map(BILLING_PLANS.map((plan) => [plan.id, plan]));

export function planById(id: string): BillingPlan | null {
  return PLAN_BY_ID.get(id as PlanId) ?? null;
}

export function requirePlan(id: string): BillingPlan {
  const plan = planById(id);
  if (!plan) throw new Error(`Unknown billing plan: ${id}`);
  return plan;
}

export function planRank(id: string): number {
  return PLAN_IDS.indexOf(id as PlanId);
}

export function gstAmount(subtotalInr: number, gstPercent: number): number {
  return Math.round(subtotalInr * gstPercent) / 100;
}

export function invoiceTotal(subtotalInr: number, gstPercent: number): { subtotal: number; gst: number; total: number } {
  const gst = gstAmount(subtotalInr, gstPercent);
  return { subtotal: subtotalInr, gst, total: Math.round((subtotalInr + gst) * 100) / 100 };
}

export const LIVE_SUBSCRIPTION_STATUSES = ['trialing', 'active', 'past_due'] as const;
export type SubscriptionStatus = (typeof LIVE_SUBSCRIPTION_STATUSES)[number] | 'expired' | 'canceled';
