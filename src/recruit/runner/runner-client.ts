import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

import type { Logger } from '../../common/logger.js';
import { AppError } from '../../errors/app-error.js';
import { RUNNER_HEARTBEAT, RUNNER_QUEUE, runnerResultKey, type RunJob, type RunResult, type RunnerHeartbeat } from './protocol.js';

/** API-side producer: enqueues jobs for the isolated runner and waits for the result. */
export class CodeRunnerClient {
  private client: Redis | null = null;

  constructor(
    private readonly redisUrl: string,
    private readonly logger: Logger,
  ) {}

  private conn(): Redis {
    if (!this.client) {
      this.client = new Redis(this.redisUrl, { maxRetriesPerRequest: 1, lazyConnect: false });
      this.client.on('error', (err: Error) => this.logger.warn({ err: err.message }, 'code-runner redis error'));
    }
    return this.client;
  }

  async status(): Promise<RunnerHeartbeat | null> {
    try {
      const raw = await this.conn().get(RUNNER_HEARTBEAT);
      return raw ? (JSON.parse(raw) as RunnerHeartbeat) : null;
    } catch {
      return null;
    }
  }

  async run(input: Omit<RunJob, 'id' | 'enqueuedAt'>): Promise<RunResult> {
    const beat = await this.status();
    if (!beat) {
      throw new AppError('CODE_RUNNER_OFFLINE', 'The code execution service is offline. Start it with `npm run code-runner`.', 503);
    }
    if (!beat.languages.includes(input.language)) {
      throw new AppError('LANGUAGE_UNAVAILABLE', `${input.language} is not installed on the code execution service.`, 422);
    }
    const job: RunJob = { ...input, id: randomUUID(), enqueuedAt: Date.now() };
    const waitSeconds = Math.min(120, Math.ceil((input.limits.timeMs * Math.max(1, input.tests.length) + 30_000) / 1000));
    const blocking = this.conn().duplicate();
    blocking.on('error', () => undefined);
    try {
      await this.conn().lpush(RUNNER_QUEUE, JSON.stringify(job));
      const raw = await blocking.brpop(runnerResultKey(job.id), waitSeconds);
      if (!raw) throw new AppError('CODE_RUNNER_TIMEOUT', 'Code execution did not finish in time. Please try again.', 504);
      return JSON.parse(raw[1]) as RunResult;
    } finally {
      blocking.disconnect();
    }
  }

  stop(): void {
    this.client?.disconnect();
    this.client = null;
  }
}
