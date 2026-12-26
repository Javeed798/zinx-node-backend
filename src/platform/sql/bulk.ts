import type { SqlExecutor } from './sql-session.js';

/** Postgres caps a statement at 65535 bind parameters. */
const MAX_PARAMS = 65_000;
const IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Multi-row INSERT in as few statements as the parameter cap allows. Each VALUES
 * row is coerced to the target column types, so no per-column casts are needed.
 * `table` and `columns` must be trusted identifiers (they are validated, not quoted).
 * Rows produced by a `RETURNING` suffix are concatenated across chunks.
 */
export async function bulkInsert<T extends Record<string, unknown> = Record<string, unknown>>(
  tx: SqlExecutor,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  suffix = '',
): Promise<T[]> {
  if (rows.length === 0) return [];
  if (!IDENT.test(table) || !columns.every((c) => IDENT.test(c))) throw new Error(`bulkInsert: invalid identifier in ${table}`);
  const width = columns.length;
  const perChunk = Math.max(1, Math.floor(MAX_PARAMS / width));
  const out: T[] = [];
  for (let start = 0; start < rows.length; start += perChunk) {
    const chunk = rows.slice(start, start + perChunk);
    const params: unknown[] = [];
    const tuples = chunk.map((row) => {
      if (row.length !== width) throw new Error(`bulkInsert: row width ${row.length} != ${width} for ${table}`);
      const base = params.length;
      params.push(...row);
      return `(${row.map((_, i) => `$${base + i + 1}`).join(',')})`;
    });
    out.push(...(await tx.query<T>(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(',')} ${suffix}`, params)));
  }
  return out;
}
