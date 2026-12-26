import type { SqlExecutor } from '../platform/sql/sql-session.js';

/**
 * Recomputes a quote's money columns from its lines. Optional lines only count once selected;
 * `subtotal` is after line discounts, and tax is charged on the subtotal at the quote's rate.
 */
export async function refreshQuoteTotals(tx: SqlExecutor, quoteId: string): Promise<void> {
  await tx.query(
    `UPDATE crm_quotes q
        SET subtotal = x.net, discount_total = x.gross - x.net,
            tax_total = round(x.net * q.tax_rate / 100, 2), total = x.net + round(x.net * q.tax_rate / 100, 2),
            updated_at = now()
       FROM (SELECT coalesce(sum(round(l.quantity * l.unit_price, 2)), 0) AS gross,
                    coalesce(sum(round(l.quantity * l.unit_price * (1 - l.discount_pct / 100), 2)), 0) AS net
               FROM crm_quote_lines l WHERE l.quote_id = $1 AND l.selected) x
      WHERE q.id = $1`,
    [quoteId],
  );
}
