import { LIVE_SUBSCRIPTION_STATUSES, type SubscriptionStatus } from './catalog.js';

const LIVE = new Set<string>(LIVE_SUBSCRIPTION_STATUSES);

export type SubscriptionClockRow = {
  status: string;
  trialEndsAt?: string | Date | null;
  currentPeriodEnd?: string | Date | null;
  graceEndsAt?: string | Date | null;
  complimentaryUntil?: string | Date | null;
};

function time(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function subscriptionIsLive(row: SubscriptionClockRow, now: Date = new Date()): boolean {
  if (!LIVE.has(row.status)) return false;
  const t = now.getTime();
  if (row.status === 'trialing') {
    const end = time(row.complimentaryUntil ?? row.trialEndsAt);
    return end === null || end >= t;
  }
  if (row.status === 'past_due') {
    const grace = time(row.graceEndsAt);
    return grace !== null && grace >= t;
  }
  if (row.status === 'active') {
    const complimentary = time(row.complimentaryUntil);
    if (complimentary !== null && complimentary < t) return false;
    const period = time(row.currentPeriodEnd);
    if (period !== null && period < t) {
      const grace = time(row.graceEndsAt);
      return grace !== null && grace >= t;
    }
    return true;
  }
  return false;
}

export function publicStatus(row: SubscriptionClockRow, now: Date = new Date()): SubscriptionStatus {
  if (subscriptionIsLive(row, now)) return row.status as SubscriptionStatus;
  if (row.status === 'canceled') return 'canceled';
  return 'expired';
}
