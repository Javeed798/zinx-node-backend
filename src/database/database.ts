import type { DataSource, EntityManager } from 'typeorm';

import type { Logger } from '../common/logger.js';
import type { HealthProbe } from '../ports/health-probe.port.js';
import { bindOrm } from './orm.js';

export class Database implements HealthProbe {
  readonly name = 'postgres' as const;

  constructor(
    private readonly dataSource: DataSource,
    private readonly logger: Logger,
  ) {}

  get manager(): EntityManager {
    return this.dataSource.manager;
  }

  async transaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.dataSource.transaction(work);
  }

  async ping(): Promise<boolean> {
    try {
      await this.dataSource.query('select 1');
      return true;
    } catch (error) {
      this.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'postgres ping failed',
      );
      return false;
    }
  }

  async assertConnected(): Promise<void> {
    if (!this.dataSource.isInitialized) {
      await this.dataSource.initialize();
    }
    bindOrm(this.dataSource);

    const ok = await this.ping();
    if (!ok) {
      throw new Error(
        'Postgres is unreachable. Check DATABASE_URL and that the server is running.',
      );
    }

    this.logger.info({}, 'postgres connected');
  }

  async close(): Promise<void> {
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
  }
}
