import type pg from 'pg';
import { describe, expect, it } from 'vitest';

import { PgSqlSession } from '../../src/platform/sql/sql-session.js';

function fakeClient(delays: Record<string, number>, fail: Set<string> = new Set()) {
  const log: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const client = {
    query: async (text: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      log.push(`start ${text}`);
      await new Promise((r) => setTimeout(r, delays[text] ?? 0));
      log.push(`end ${text}`);
      inFlight -= 1;
      if (fail.has(text)) throw new Error(`boom ${text}`);
      return { rows: [{ text }] };
    },
  } as unknown as pg.PoolClient;
  return { client, log, max: () => maxInFlight };
}

describe('PgSqlSession', () => {
  it('runs overlapping calls one at a time in FIFO order', async () => {
    const f = fakeClient({ a: 15, b: 1, c: 5 });
    const s = new PgSqlSession(f.client);
    const rows = await Promise.all([s.query('a'), s.query('b'), s.query('c')]);
    expect(rows.map((r) => r[0]!.text)).toEqual(['a', 'b', 'c']);
    expect(f.max()).toBe(1);
    expect(f.log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('keeps the queue moving after a failure and reports it to the caller only', async () => {
    const f = fakeClient({}, new Set(['bad']));
    const s = new PgSqlSession(f.client);
    const results = await Promise.allSettled([s.query('bad'), s.query('ok')]);
    expect(results[0]!.status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: [{ text: 'ok' }] });
  });

  it('drain waits for queued work', async () => {
    const f = fakeClient({ slow: 10 });
    const s = new PgSqlSession(f.client);
    void s.query('slow');
    await s.drain();
    expect(f.log).toContain('end slow');
  });
});
