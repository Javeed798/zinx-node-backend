import pg from 'pg';

import { postgresSsl } from '../../database/postgres-ssl.js';

/** Singleton: one pool per process. */
export class PgPoolSingleton {
  private static pool: pg.Pool | null = null;

  static get(connectionString: string): pg.Pool {
    if (this.pool === null) {
      this.pool = new pg.Pool({
        connectionString,
        ssl: postgresSsl(),
        max: 8,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 5_000,
        // Ceilings so one runaway query or abandoned transaction cannot hold row locks indefinitely.
        statement_timeout: envMs('DB_STATEMENT_TIMEOUT_MS', 30_000),
        lock_timeout: envMs('DB_LOCK_TIMEOUT_MS', 15_000),
        idle_in_transaction_session_timeout: envMs('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', 60_000),
      });
    }

    return this.pool;
  }

  /** Pool saturation for metrics; null before the first connection. */
  static stats(): { total: number; idle: number; waiting: number; max: number } | null {
    const pool = this.pool;
    return pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options.max ?? 0 } : null;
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

/** Milliseconds from the environment; 0 disables the limit, anything unparsable keeps the default. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}
