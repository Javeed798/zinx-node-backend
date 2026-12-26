import type { UnitOfWork } from '../sql/unit-of-work.js';

export type JobOutcome = {
  status: 'ok' | 'failed';
  durationMs: number;
  error?: string | null;
  result?: unknown;
};

export type JobLeaseStatus = {
  name: string;
  owner: string | null;
  lockedUntil: string;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastStatus: 'running' | 'ok' | 'failed' | null;
  lastError: string | null;
  lastDurationMs: number | null;
  lastResult: unknown;
  runCount: number;
  failureCount: number;
};

/**
 * Cluster-wide singleton lease for a background job.
 *
 * `locked_until` doubles as a "not before" marker: `acquire` sets it to the run
 * deadline (so a crashed owner is recovered after `timeoutMs`), and `complete`
 * sets it to `started + intervalMs`, which keeps the cluster-wide cadence at the
 * job interval no matter how many instances poll.
 */
export interface JobLeaseStore {
  acquire(name: string, owner: string, timeoutMs: number): Promise<boolean>;
  complete(name: string, owner: string, intervalMs: number, outcome: JobOutcome): Promise<void>;
  list(): Promise<JobLeaseStatus[]>;
}

export class PgJobLeaseStore implements JobLeaseStore {
  constructor(private readonly sql: UnitOfWork) {}

  async acquire(name: string, owner: string, timeoutMs: number): Promise<boolean> {
    const rows = await this.sql.run((tx) =>
      tx.query<{ name: string }>(
        `INSERT INTO platform_job_leases (name, owner, locked_until, last_started_at, last_status)
         VALUES ($1, $2, now() + ($3::int * interval '1 millisecond'), now(), 'running')
         ON CONFLICT (name) DO UPDATE
            SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until, last_started_at = now(), last_status = 'running'
          WHERE platform_job_leases.locked_until < now()
         RETURNING name`,
        [name, owner, Math.max(1_000, Math.round(timeoutMs))],
      ),
    );
    return rows.length > 0;
  }

  async complete(name: string, owner: string, intervalMs: number, outcome: JobOutcome): Promise<void> {
    await this.sql.run((tx) =>
      tx.query(
        `UPDATE platform_job_leases
            SET locked_until = GREATEST(now(), last_started_at + ($3::int * interval '1 millisecond')),
                last_finished_at = now(),
                last_status = $4,
                last_error = $5,
                last_duration_ms = $6,
                last_result = $7::jsonb,
                run_count = run_count + 1,
                failure_count = failure_count + CASE WHEN $4 = 'failed' THEN 1 ELSE 0 END
          WHERE name = $1 AND owner = $2`,
        [
          name,
          owner,
          Math.max(0, Math.round(intervalMs)),
          outcome.status,
          outcome.error?.slice(0, 1000) ?? null,
          Math.round(outcome.durationMs),
          outcome.result === undefined ? null : JSON.stringify(outcome.result),
        ],
      ),
    );
  }

  async list(): Promise<JobLeaseStatus[]> {
    const rows = await this.sql.read((tx) =>
      tx.query<JobLeaseStatus & { runCount: string | number; failureCount: string | number }>(
        `SELECT name, owner, locked_until AS "lockedUntil", last_started_at AS "lastStartedAt", last_finished_at AS "lastFinishedAt",
                last_status AS "lastStatus", last_error AS "lastError", last_duration_ms AS "lastDurationMs", last_result AS "lastResult",
                run_count AS "runCount", failure_count AS "failureCount"
           FROM platform_job_leases ORDER BY name`,
      ),
    );
    return rows.map((r) => ({ ...r, runCount: Number(r.runCount), failureCount: Number(r.failureCount) }));
  }
}

/** Single-process lease store for tests and tooling. */
export class InMemoryJobLeaseStore implements JobLeaseStore {
  private readonly rows = new Map<string, JobLeaseStatus & { lockedUntilMs: number; startedMs: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async acquire(name: string, owner: string, timeoutMs: number): Promise<boolean> {
    const t = this.now();
    const row = this.rows.get(name);
    if (row && row.lockedUntilMs >= t) return false;
    this.rows.set(name, {
      name,
      owner,
      lockedUntil: new Date(t + timeoutMs).toISOString(),
      lockedUntilMs: t + timeoutMs,
      startedMs: t,
      lastStartedAt: new Date(t).toISOString(),
      lastFinishedAt: row?.lastFinishedAt ?? null,
      lastStatus: 'running',
      lastError: row?.lastError ?? null,
      lastDurationMs: row?.lastDurationMs ?? null,
      lastResult: row?.lastResult ?? null,
      runCount: row?.runCount ?? 0,
      failureCount: row?.failureCount ?? 0,
    });
    return true;
  }

  async complete(name: string, owner: string, intervalMs: number, outcome: JobOutcome): Promise<void> {
    const row = this.rows.get(name);
    if (!row || row.owner !== owner) return;
    const t = this.now();
    const until = Math.max(t, row.startedMs + intervalMs);
    Object.assign(row, {
      lockedUntilMs: until,
      lockedUntil: new Date(until).toISOString(),
      lastFinishedAt: new Date(t).toISOString(),
      lastStatus: outcome.status,
      lastError: outcome.error ?? null,
      lastDurationMs: outcome.durationMs,
      lastResult: outcome.result ?? null,
      runCount: row.runCount + 1,
      failureCount: row.failureCount + (outcome.status === 'failed' ? 1 : 0),
    });
  }

  async list(): Promise<JobLeaseStatus[]> {
    return [...this.rows.values()].map(({ lockedUntilMs: _l, startedMs: _s, ...r }) => r);
  }
}
