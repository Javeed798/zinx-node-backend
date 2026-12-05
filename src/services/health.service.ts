import type { Clock } from '../common/clock.js';
import type { AppConfig } from '../config/app-config.js';
import { HealthResponseDto } from '../dtos/health-response.dto.js';
import type { HealthProbe } from '../ports/health-probe.port.js';

export class HealthService {
  constructor(
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly startedAt: Date,
    private readonly probes: readonly HealthProbe[],
  ) {}

  async getHealth(): Promise<HealthResponseDto> {
    const results = await Promise.all(
      this.probes.map(async (probe) => {
        const up = await probe.ping();
        return [probe.name, up] as const;
      }),
    );

    const checks = Object.fromEntries(results) as Record<string, boolean>;

    return new HealthResponseDto({
      service: this.config.serviceName,
      startedAt: this.startedAt,
      now: this.clock.now(),
      postgres: checks.postgres === true,
      redis: checks.redis === true,
    });
  }
}
