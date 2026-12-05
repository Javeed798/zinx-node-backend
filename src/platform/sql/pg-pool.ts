import pg from 'pg';

/** Singleton: one pool per process. */
export class PgPoolSingleton {
  private static pool: pg.Pool | null = null;

  static get(connectionString: string): pg.Pool {
    if (this.pool === null) {
      this.pool = new pg.Pool({
        connectionString,
        max: 8,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 5_000,
      });
    }

    return this.pool;
  }

  static async close(): Promise<void> {
    if (this.pool === null) {
      return;
    }

    const pool = this.pool;
    this.pool = null;
    await pool.end();
  }
}
