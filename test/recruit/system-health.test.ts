import { describe, expect, it } from 'vitest';

import { assessHealth, isJobOverdue, type JobHealth } from '../../src/recruit/system.service.js';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const mail = { pending: 0, scheduled: 0, sending: 0, failed24h: 0, sent24h: 3, oldestDueAt: null };
const job = (patch: Partial<JobHealth> = {}): JobHealth => ({
  name: 'recruit.x',
  intervalMs: 60_000,
  singleton: true,
  lastStatus: 'ok',
  lastStartedAt: null,
  lastFinishedAt: new Date(NOW - 30_000).toISOString(),
  lastDurationMs: 12,
  lastError: null,
  lastResult: null,
  runCount: 1,
  failureCount: 0,
  overdue: false,
  ...patch,
});

describe('system health', () => {
  it('is ok when jobs ran, mail flows and the runner is up', () => {
    expect(assessHealth({ jobs: [job()], mail, runnerOnline: true, now: NOW })).toEqual({ status: 'ok', issues: [] });
  });

  it('reports each degradation with a human-readable reason', () => {
    const result = assessHealth({
      jobs: [job({ lastStatus: 'failed', lastError: 'db down' }), job({ name: 'recruit.y', overdue: true })],
      mail: { ...mail, failed24h: 2, oldestDueAt: new Date(NOW - 10 * 60_000).toISOString() },
      runnerOnline: false,
      now: NOW,
    });
    expect(result.status).toBe('degraded');
    expect(result.issues).toHaveLength(5);
    expect(result.issues.join('\n')).toMatch(/db down/);
    expect(result.issues.join('\n')).toMatch(/backing up/);
    expect(result.issues.join('\n')).toMatch(/Code runner is offline/);
  });

  it('does not flag a briefly delayed mail queue', () => {
    expect(assessHealth({ jobs: [], mail: { ...mail, pending: 4, oldestDueAt: new Date(NOW - 60_000).toISOString() }, runnerOnline: true, now: NOW }).status).toBe('ok');
  });

  it('treats a job as overdue after three missed intervals plus slack', () => {
    const finished = (ms: number) => new Date(NOW - ms).toISOString();
    expect(isJobOverdue(finished(3 * 60_000), 60_000, NOW)).toBe(false);
    expect(isJobOverdue(finished(4 * 60_000 + 1), 60_000, NOW)).toBe(true);
    expect(isJobOverdue(null, 60_000, NOW)).toBe(false);
    expect(isJobOverdue(null, 60_000, NOW, finished(10 * 60_000))).toBe(true);
  });
});
