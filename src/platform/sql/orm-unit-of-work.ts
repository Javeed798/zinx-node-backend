import type pg from 'pg';
import type { DataSource, EntityManager } from 'typeorm';

import type { Logger } from '../../common/logger.js';
import { LoggingSqlDecorator } from './logging-sql.js';
import { PgSqlSession, type SqlExecutor } from './sql-session.js';

/** One transaction seen two ways: TypeORM for entities, raw SQL for the ledger, numbering, audit and reporting helpers. */
export type OrmTx = { em: EntityManager; sql: SqlExecutor };

/**
 * Unit of work on a TypeORM query runner. The raw executor runs on the runner's own pg connection, so entity
 * writes and existing SQL helpers (which take a `SqlExecutor`) commit or roll back together.
 */
export class OrmUnitOfWork {
  constructor(
    private readonly dataSource: DataSource,
    private readonly logger: Logger,
  ) {}

  run<T>(work: (tx: OrmTx) => Promise<T>): Promise<T> {
    return this.execute(work, false);
  }

  read<T>(work: (tx: OrmTx) => Promise<T>): Promise<T> {
    return this.execute(work, true);
  }

  private async execute<T>(work: (tx: OrmTx) => Promise<T>, readOnly: boolean): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    const client = (await runner.connect()) as pg.PoolClient;
    const session = new PgSqlSession(client);
    const sql = new LoggingSqlDecorator(session, this.logger);
    try {
      await runner.startTransaction();
      if (readOnly) await client.query('SET TRANSACTION READ ONLY');
      const result = await work({ em: runner.manager, sql });
      await session.drain();
      await runner.commitTransaction();
      return result;
    } catch (error) {
      try {
        await session.drain();
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } catch {
        // The original error is the one that matters.
      }
      throw error;
    } finally {
      await runner.release();
    }
  }
}
