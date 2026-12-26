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

/**
 * One connection executes one statement at a time, so overlapping calls
 * (e.g. `Promise.all` over the same transaction) are chained FIFO here
 * instead of relying on the driver's deprecated internal queue.
 */
export class PgSqlSession implements SqlExecutor {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly client: pg.PoolClient) {}

  query<T extends Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    const run = this.tail.then(() => this.client.query(text, [...params]));
    this.tail = run.catch(() => undefined);
    return run.then((result) => result.rows as T[]);
  }

  /** Resolves once every statement issued so far has settled. */
  drain(): Promise<void> {
    return this.tail.then(() => undefined);
  }
}
