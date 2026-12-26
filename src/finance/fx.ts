import { DomainError } from '../errors/domain-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { money } from '../supply/common.js';
import type { JournalLineInput } from './journal.js';

export type RateType = 'spot' | 'average';
export type Rate = { rate: number; rateDate: string; rateType: RateType; inverse: boolean };

/**
 * The organization's rate for `from → to` on or before `date`: the direct pair first, then the
 * inverse of the opposite pair. `average` falls back to `spot` when no average is published.
 */
export async function rateFor(
  tx: SqlExecutor,
  organizationId: string,
  from: string,
  to: string,
  date: string,
  type: RateType = 'spot',
): Promise<Rate | null> {
  const a = from.toUpperCase();
  const b = to.toUpperCase();
  if (a === b) return { rate: 1, rateDate: date, rateType: type, inverse: false };
  for (const t of type === 'average' ? (['average', 'spot'] as const) : (['spot'] as const)) {
    const rows = await tx.query<{ rate: number; rateDate: string; inverse: boolean }>(
      `SELECT CASE WHEN from_currency = $2 THEN rate ELSE 1 / rate END::float AS rate, rate_date::text AS "rateDate", from_currency <> $2 AS inverse
         FROM fin_exchange_rates
        WHERE organization_id = $1 AND rate_type = $4 AND rate_date <= $5
          AND ((from_currency = $2 AND to_currency = $3) OR (from_currency = $3 AND to_currency = $2))
        ORDER BY rate_date DESC, (from_currency = $2) DESC
        LIMIT 1`,
      [organizationId, a, b, t, date],
    );
    const row = rows[0];
    if (row) return { rate: row.rate, rateDate: row.rateDate, rateType: t, inverse: row.inverse };
  }
  return null;
}

export async function requireRate(tx: SqlExecutor, organizationId: string, from: string, to: string, date: string, type: RateType = 'spot'): Promise<Rate> {
  const rate = await rateFor(tx, organizationId, from, to, date, type);
  if (!rate) {
    throw new DomainError('FIN_RATE_MISSING', `No ${from.toUpperCase()}→${to.toUpperCase()} exchange rate on or before ${date}; add one under Currencies`, {
      from: from.toUpperCase(),
      to: to.toUpperCase(),
      date,
    });
  }
  return rate;
}

/**
 * Converts transaction-currency lines to base currency at `rate`, keeping the originals as
 * `txnDebit`/`txnCredit`. Rounding can leave the base side a cent or two out; the difference is
 * absorbed by the largest line on the short side so the entry still balances to the cent.
 */
export function convertLines(lines: readonly JournalLineInput[], rate: number): JournalLineInput[] {
  const out = lines.map((l) => ({
    ...l,
    txnDebit: money(l.debit || 0),
    txnCredit: money(l.credit || 0),
    debit: money((l.debit || 0) * rate),
    credit: money((l.credit || 0) * rate),
  }));
  const diff = money(out.reduce((s, l) => s + l.debit - l.credit, 0));
  if (diff !== 0) {
    const side: 'debit' | 'credit' = diff > 0 ? 'credit' : 'debit';
    const target = out.filter((l) => l[side] > 0).sort((x, y) => y[side] - x[side])[0];
    if (target) target[side] = money(target[side] + Math.abs(diff));
  }
  return out;
}
