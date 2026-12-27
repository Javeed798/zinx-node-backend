import type { Logger } from '../common/logger.js';
import type { CrmMarketingService } from './crm-marketing.service.js';

/** Sends scheduled campaigns and due journey steps. */
export class CrmMarketingScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly marketing: CrmMarketingService,
    private readonly logger: Logger,
    private readonly tickMs = 30_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.marketing.tick();
      if (result.campaigns > 0 || result.journeys > 0) {
        this.logger.info(result, 'marketing mail dispatched');
      }
    } catch (error) {
      this.logger.error({ err: error }, 'marketing mail tick failed');
    } finally {
      this.running = false;
    }
  }
}
