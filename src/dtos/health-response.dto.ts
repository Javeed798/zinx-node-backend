export type HealthStatus = 'ok' | 'degraded';
export type CheckStatus = 'up' | 'down';

export class HealthResponseDto {
  readonly status: HealthStatus;
  readonly service: string;
  readonly uptimeSeconds: number;
  readonly timestamp: string;
  readonly checks: {
    readonly postgres: CheckStatus;
    readonly redis: CheckStatus;
  };

  constructor(params: {
    service: string;
    startedAt: Date;
    now: Date;
    postgres: boolean;
    redis: boolean;
  }) {
    this.status = params.postgres && params.redis ? 'ok' : 'degraded';

    this.service = params.service;
    this.uptimeSeconds = Math.max(
      0,
      Math.floor((params.now.getTime() - params.startedAt.getTime()) / 1000),
    );
    this.timestamp = params.now.toISOString();
    this.checks = {
      postgres: params.postgres ? 'up' : 'down',
      redis: params.redis ? 'up' : 'down',
    };
  }
}
