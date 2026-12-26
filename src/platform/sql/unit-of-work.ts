import type pg from 'pg';

import type { Logger } from '../../common/logger.js';
import { LoggingSqlDecorator } from './logging-sql.js';
import { PgPoolSingleton } from './pg-pool.js';
import { PgSqlSession, type SqlExecutor } from './sql-session.js';

/**
 * Template method: begin → work → commit, and rollback on any throw.
 * Subclasses only supply the connection and the decorator.
 */
export abstract class UnitOfWork {
  async run<T>(work: (sql: SqlExecutor) => Promise<T>): Promise<T> {
    return this.execute(work, false);
  }

  async read<T>(work: (sql: SqlExecutor) => Promise<T>): Promise<T> {
    return this.execute(work, true);
  }

  private async execute<T>(
    work: (sql: SqlExecutor) => Promise<T>,
    readOnly: boolean,
  ): Promise<T> {
    const client = await this.acquire();
    const session = new PgSqlSession(client);
    const sql = this.decorate(session);

    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      const result = await work(sql);
      await session.drain();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await session.drain();
        await client.query('ROLLBACK');
      } catch {
        // The original error is the one that matters.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  protected abstract acquire(): Promise<pg.PoolClient>;

  protected decorate(sql: SqlExecutor): SqlExecutor {
    return sql;
  }
}

export class PgUnitOfWork extends UnitOfWork {
  constructor(
    private readonly connectionString: string,
    private readonly logger: Logger,
  ) {
    super();
  }

  protected acquire(): Promise<pg.PoolClient> {
    return PgPoolSingleton.get(this.connectionString).connect();
  }

  protected override decorate(sql: SqlExecutor): SqlExecutor {
    return new LoggingSqlDecorator(sql, this.logger);
  }
}
