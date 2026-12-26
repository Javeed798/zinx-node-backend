import type { Logger } from '../common/logger.js';
import { BackgroundJobRunner } from '../platform/jobs/background-jobs.js';
import { PgJobLeaseStore } from '../platform/jobs/job-lease.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { EntitlementService } from './entitlement.service.js';

export class BillingJobs {
  private readonly runner: BackgroundJobRunner;

  constructor(
    sql: UnitOfWork,
    logger: Logger,
    private readonly entitlements: EntitlementService,
  ) {
    this.runner = new BackgroundJobRunner(new PgJobLeaseStore(sql), logger);
    this.runner.register({
      name: 'billing.expire',
      intervalMs: 5 * 60_000,
      run: async () => this.entitlements.expireDue(),
    });
  }

  start(): void {
    this.runner.start();
  }

  async stop(): Promise<void> {
    await this.runner.stop();
  }
}
