import type { OptionalPage } from '../../http/page.js';
import type { SqlExecutor } from './sql-session.js';

const TRAILING_LIMIT = /\s+LIMIT\s+\d+\s*$/i;

/**
 * Runs a list query ending in `ORDER BY … LIMIT <cap>`. With a page, the cap is replaced by the page window
 * and the total is counted over the same statement, so filters and visibility rules cannot drift apart.
 */
export async function pagedQuery<T extends Record<string, unknown>>(
  tx: SqlExecutor,
  text: string,
  params: readonly unknown[],
  page: OptionalPage | null,
): Promise<{ rows: T[]; total: number }> {
  if (!page) {
    const rows = await tx.query<T>(text, params);
    return { rows, total: rows.length };
  }
  const base = text.replace(TRAILING_LIMIT, '');
  const rows = await tx.query<T>(`${base} LIMIT ${page.limit} OFFSET ${page.offset}`, params);
  const total =
    rows.length > 0 && rows.length < page.limit
      ? page.offset + rows.length
      : ((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${base}) paged_rows`, params))[0]?.n ?? 0);
  return { rows, total };
}

/** Aggregates over every row a list query can see (not just the current page), e.g. for summary tiles. */
export async function statsOver<T extends Record<string, unknown>>(tx: SqlExecutor, text: string, params: readonly unknown[], select: string): Promise<T> {
  const [row] = await tx.query<T>(`SELECT ${select} FROM (${text.replace(TRAILING_LIMIT, '')}) stats_rows`, params);
  return row as T;
}
