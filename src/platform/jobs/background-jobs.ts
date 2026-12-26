import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import type { Logger } from '../../common/logger.js';
import type { JobLeaseStore } from './job-lease.js';

export type BackgroundJob = {
  /** Stable, cluster-unique name; used as the lease key. */
  name: string;
  intervalMs: number;
  /** Hard deadline for one run; also the lease TTL that recovers a crashed owner. Defaults to `min(intervalMs, 10 min)`. */
  timeoutMs?: number;
  /**
   * `true` (default): at most one instance in the cluster runs the job per interval.
   * `false`: every instance runs it — only for work that is already concurrency-safe
   * (e.g. claims rows with `FOR UPDATE SKIP LOCKED`).
   */
  singleton?: boolean;
  initialDelayMs?: number;
  run: (signal: AbortSignal) => Promise<unknown>;
};

export type JobRuntimeStats = {
  name: string;
  singleton: boolean;
  intervalMs: number;
  running: boolean;
  runs: number;
  failures: number;
  skippedNoLease: number;
  lastRunAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
};

type Entry = {
  job: Required<Omit<BackgroundJob, 'initialDelayMs'>> & { initialDelayMs: number };
  timer: NodeJS.Timeout | null;
  inFlight: Promise<void> | null;
  stats: JobRuntimeStats;
};

export class JobTimeoutError extends Error {
  constructor(name: string, ms: number) {
    super(`Job ${name} exceeded ${ms} ms`);
  }
}

/**
 * Runs periodic background work safely across a horizontally scaled deployment:
 * jittered polling, in-process overlap protection, cluster leases for singleton
 * jobs, cooperative timeouts via `AbortSignal`, and graceful shutdown.
 */
export class BackgroundJobRunner {
  readonly owner: string;
  private readonly entries = new Map<string, Entry>();
  private started = false;
  private stopping = false;

  constructor(
    private readonly leases: JobLeaseStore,
    private readonly logger: Logger,
    private readonly options: { owner?: string; random?: () => number } = {},
  ) {
    this.owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  }

  register(job: BackgroundJob): this {
    if (this.entries.has(job.name)) throw new Error(`Background job "${job.name}" is already registered`);
    if (!(job.intervalMs > 0)) throw new Error(`Background job "${job.name}" needs a positive interval`);
    const resolved = {
      name: job.name,
      intervalMs: job.intervalMs,
      timeoutMs: job.timeoutMs ?? Math.min(job.intervalMs, 10 * 60_000),
      singleton: job.singleton ?? true,
      initialDelayMs: job.initialDelayMs ?? 5_000,
      run: job.run,
    };
    this.entries.set(job.name, {
      job: resolved,
      timer: null,
      inFlight: null,
      stats: {
        name: job.name,
        singleton: resolved.singleton,
        intervalMs: job.intervalMs,
        running: false,
        runs: 0,
        failures: 0,
        skippedNoLease: 0,
        lastRunAt: null,
        lastDurationMs: null,
        lastError: null,
      },
    });
    if (this.started) this.schedule(this.entries.get(job.name)!, resolved.initialDelayMs);
    return this;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    for (const entry of this.entries.values()) this.schedule(entry, entry.job.initialDelayMs);
  }

  /** Stops scheduling and waits (bounded) for in-flight runs to finish. */
  async stop(graceMs = 10_000): Promise<void> {
    this.stopping = true;
    this.started = false;
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
    const inFlight = [...this.entries.values()].map((e) => e.inFlight).filter((p): p is Promise<void> => p !== null);
    if (!inFlight.length) return;
    await Promise.race([Promise.allSettled(inFlight), new Promise((r) => setTimeout(r, graceMs).unref())]);
  }

  /** Runs one job immediately (still honouring its lease). Resolves `false` if it did not run. */
  async runNow(name: string): Promise<boolean> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Unknown background job "${name}"`);
    return this.tick(entry);
  }

  stats(): JobRuntimeStats[] {
    return [...this.entries.values()].map((e) => ({ ...e.stats }));
  }

  /**
   * Singleton jobs poll more often than their interval so the cluster cadence stays
   * close to `intervalMs`; the lease decides who actually runs.
   */
  pollMs(job: Entry['job']): number {
    const base = job.singleton ? Math.min(Math.max(job.intervalMs / 4, 5_000), 5 * 60_000) : job.intervalMs;
    const random = this.options.random ?? Math.random;
    return Math.round(base * (0.9 + random() * 0.2));
  }

  private schedule(entry: Entry, delayMs: number): void {
    if (this.stopping) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.tick(entry).finally(() => this.schedule(entry, this.pollMs(entry.job)));
    }, delayMs);
    entry.timer.unref();
  }

  private async tick(entry: Entry): Promise<boolean> {
    if (entry.inFlight || this.stopping) return false;
    const { job } = entry;
    if (job.singleton) {
      let acquired = false;
      try {
        acquired = await this.leases.acquire(job.name, this.owner, job.timeoutMs);
      } catch (error) {
        this.logger.warn({ job: job.name, err: message(error) }, 'background job lease unavailable');
        return false;
      }
      if (!acquired) {
        entry.stats.skippedNoLease += 1;
        return false;
      }
    }
    const run = this.execute(entry);
    entry.inFlight = run;
    try {
      await run;
    } finally {
      entry.inFlight = null;
    }
    return true;
  }

  private async execute(entry: Entry): Promise<void> {
    const { job, stats } = entry;
    const controller = new AbortController();
    const started = Date.now();
    stats.running = true;
    stats.lastRunAt = new Date(started).toISOString();
    let timer: NodeJS.Timeout | null = null;
    let outcome: { status: 'ok' | 'failed'; error: string | null; result: unknown };
    try {
      const result = await Promise.race([
        job.run(controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Reject before aborting: a job that resolves on abort must not win the race.
            reject(new JobTimeoutError(job.name, job.timeoutMs));
            controller.abort();
          }, job.timeoutMs);
          timer.unref();
        }),
      ]);
      outcome = { status: 'ok', error: null, result: summarize(result) };
    } catch (error) {
      outcome = { status: 'failed', error: message(error), result: null };
      stats.failures += 1;
      this.logger.error({ job: job.name, err: outcome.error }, 'background job failed');
    } finally {
      if (timer) clearTimeout(timer);
    }
    const durationMs = Date.now() - started;
    stats.running = false;
    stats.runs += 1;
    stats.lastDurationMs = durationMs;
    stats.lastError = outcome.error;
    if (job.singleton) {
      await this.leases
        .complete(job.name, this.owner, job.intervalMs, { ...outcome, durationMs })
        .catch((error: unknown) => this.logger.warn({ job: job.name, err: message(error) }, 'background job lease release failed'));
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps telemetry small: only plain objects / scalars are recorded. */
function summarize(result: unknown): unknown {
  if (result === undefined || result === null) return null;
  if (typeof result !== 'object') return result;
  try {
    const json = JSON.stringify(result);
    return json.length <= 2_000 ? (JSON.parse(json) as unknown) : { truncated: true };
  } catch {
    return null;
  }
}
