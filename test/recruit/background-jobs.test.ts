import { afterEach, describe, expect, it } from 'vitest';

import type { Logger } from '../../src/common/logger.js';
import { BackgroundJobRunner } from '../../src/platform/jobs/background-jobs.js';
import { InMemoryJobLeaseStore } from '../../src/platform/jobs/job-lease.js';

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const runners: BackgroundJobRunner[] = [];
function runner(leases: InMemoryJobLeaseStore, owner: string) {
  const r = new BackgroundJobRunner(leases, silent, { owner, random: () => 0.5 });
  runners.push(r);
  return r;
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop(100)));
});

describe('BackgroundJobRunner', () => {
  it('runs a singleton job on only one instance per interval', async () => {
    let now = 1_000_000;
    const leases = new InMemoryJobLeaseStore(() => now);
    let runs = 0;
    const job = { name: 'recruit.test', intervalMs: 60_000, run: async () => void (runs += 1) };
    const a = runner(leases, 'a').register(job);
    const b = runner(leases, 'b').register(job);

    expect(await a.runNow('recruit.test')).toBe(true);
    expect(await b.runNow('recruit.test')).toBe(false);
    expect(await a.runNow('recruit.test')).toBe(false);
    expect(runs).toBe(1);

    now += 60_001;
    expect(await b.runNow('recruit.test')).toBe(true);
    expect(runs).toBe(2);
    expect(b.stats()[0]).toMatchObject({ runs: 1, failures: 0 });
    expect(a.stats()[0]?.skippedNoLease).toBe(1);
  });

  it('recovers a lease abandoned by a crashed owner after its timeout', async () => {
    let now = 0;
    const leases = new InMemoryJobLeaseStore(() => now);
    expect(await leases.acquire('recruit.crash', 'dead', 5_000)).toBe(true);
    let ran = false;
    const r = runner(leases, 'alive').register({ name: 'recruit.crash', intervalMs: 60_000, timeoutMs: 5_000, run: async () => void (ran = true) });
    expect(await r.runNow('recruit.crash')).toBe(false);
    now = 5_001;
    expect(await r.runNow('recruit.crash')).toBe(true);
    expect(ran).toBe(true);
  });

  it('lets every instance run non-singleton jobs', async () => {
    const leases = new InMemoryJobLeaseStore();
    let runs = 0;
    const job = { name: 'recruit.drain', intervalMs: 10_000, singleton: false, run: async () => void (runs += 1) };
    const a = runner(leases, 'a').register(job);
    const b = runner(leases, 'b').register(job);
    await a.runNow('recruit.drain');
    await b.runNow('recruit.drain');
    expect(runs).toBe(2);
    expect(await leases.list()).toEqual([]);
  });

  it('never overlaps runs of the same job within one process', async () => {
    const leases = new InMemoryJobLeaseStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let concurrent = 0;
    let peak = 0;
    const r = runner(leases, 'a').register({
      name: 'recruit.slow',
      intervalMs: 1_000,
      singleton: false,
      run: async () => {
        concurrent += 1;
        peak = Math.max(peak, concurrent);
        await gate;
        concurrent -= 1;
      },
    });
    const first = r.runNow('recruit.slow');
    expect(await r.runNow('recruit.slow')).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(peak).toBe(1);
  });

  it('records failures and timeouts in the lease telemetry', async () => {
    const leases = new InMemoryJobLeaseStore();
    const r = runner(leases, 'a')
      .register({ name: 'recruit.boom', intervalMs: 60_000, run: async () => Promise.reject(new Error('kaboom')) })
      .register({ name: 'recruit.hang', intervalMs: 60_000, timeoutMs: 20, run: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(null))) });
    await r.runNow('recruit.boom');
    await r.runNow('recruit.hang');
    const byName = Object.fromEntries((await leases.list()).map((l) => [l.name, l]));
    expect(byName['recruit.boom']).toMatchObject({ lastStatus: 'failed', lastError: 'kaboom', failureCount: 1 });
    expect(byName['recruit.hang']?.lastStatus).toBe('failed');
    expect(byName['recruit.hang']?.lastError).toMatch(/exceeded 20 ms/);
  });

  it('rejects duplicate registrations and bad intervals', () => {
    const r = runner(new InMemoryJobLeaseStore(), 'a').register({ name: 'recruit.x', intervalMs: 1_000, run: async () => null });
    expect(() => r.register({ name: 'recruit.x', intervalMs: 1_000, run: async () => null })).toThrow(/already registered/);
    expect(() => r.register({ name: 'recruit.y', intervalMs: 0, run: async () => null })).toThrow(/positive interval/);
  });

  it('polls singleton jobs faster than their interval, within bounds', () => {
    const r = runner(new InMemoryJobLeaseStore(), 'a');
    const poll = (intervalMs: number, singleton = true) =>
      r.pollMs({ name: 'n', intervalMs, singleton, timeoutMs: 1, initialDelayMs: 0, run: async () => null });
    expect(poll(60_000)).toBe(15_000);
    expect(poll(10_000)).toBe(5_000);
    expect(poll(24 * 3_600_000)).toBe(5 * 60_000);
    expect(poll(10_000, false)).toBe(10_000);
  });
});
