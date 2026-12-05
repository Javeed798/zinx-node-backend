import type pg from 'pg';

/**
 * Bridge: the session API stays stable. The Postgres driver sits on the
 * other side and can be replaced without touching callers.
 */
export interface SqlExecutor {
  query<T extends Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
}

export class PgSqlSession implements SqlExecutor {
  constructor(private readonly client: pg.PoolClient) {}

  async query<T extends Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    const result = await this.client.query(text, [...params]);
    return result.rows as T[];
  }
}
