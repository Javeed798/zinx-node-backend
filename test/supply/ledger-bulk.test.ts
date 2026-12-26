import { describe, expect, it } from 'vitest';

import { bulkInsert } from '../../src/platform/sql/bulk.js';
import type { SqlExecutor } from '../../src/platform/sql/sql-session.js';
import { FifoLayers } from '../../src/supply/ledger.js';

function recorder(respond: (text: string) => Record<string, unknown>[] = () => []) {
  const calls: { text: string; params: readonly unknown[] }[] = [];
  const tx: SqlExecutor = {
    query: async <T extends Record<string, unknown>>(text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params });
      return respond(text) as T[];
    },
  };
  return { tx, calls };
}

describe('FifoLayers', () => {
  it('loads each queue once, consumes oldest first across movements, and writes back once', async () => {
    const { tx, calls } = recorder((text) =>
      text.includes('FROM scm_cost_layers')
        ? [
            { id: 'L1', remaining: 5, unitCost: 10 },
            { id: 'L2', remaining: 10, unitCost: 20 },
          ]
        : [],
    );
    const fifo = new FifoLayers();
    expect(await fifo.consume(tx, 'item', 'wh', 3)).toEqual({ cost: 30, uncovered: 0 });
    expect(await fifo.consume(tx, 'item', 'wh', 4)).toEqual({ cost: 2 * 10 + 2 * 20, uncovered: 0 });
    expect(await fifo.consume(tx, 'item', 'wh', 20)).toEqual({ cost: 8 * 20, uncovered: 12 });
    expect(calls.filter((c) => c.text.includes('FROM scm_cost_layers'))).toHaveLength(1);

    await fifo.persist(tx);
    const update = calls.at(-1)!;
    expect(update.text).toContain('UPDATE scm_cost_layers');
    expect(update.params).toEqual([['L1', 'L2'], [5, 10]]);
  });

  it('persists nothing when no layer was touched', async () => {
    const { tx, calls } = recorder();
    await new FifoLayers().persist(tx);
    expect(calls).toHaveLength(0);
  });
});

describe('bulkInsert', () => {
  it('numbers placeholders across rows and appends the conflict clause', async () => {
    const { tx, calls } = recorder();
    await bulkInsert(tx, 'scm_x', ['a', 'b'], [[1, 2], [3, 4]], 'ON CONFLICT DO NOTHING');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe('INSERT INTO scm_x (a, b) VALUES ($1,$2),($3,$4) ON CONFLICT DO NOTHING');
    expect(calls[0]!.params).toEqual([1, 2, 3, 4]);
  });

  it('splits under the bind-parameter cap and skips empty input', async () => {
    const { tx, calls } = recorder();
    await bulkInsert(tx, 'scm_x', ['a'], []);
    expect(calls).toHaveLength(0);
    await bulkInsert(tx, 'scm_x', Array.from({ length: 10 }, (_, i) => `c${i}`), Array.from({ length: 7_000 }, () => Array(10).fill(0)));
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.params.length <= 65_000)).toBe(true);
  });

  it('rejects unsafe identifiers and ragged rows', async () => {
    const { tx } = recorder();
    await expect(bulkInsert(tx, 'x; drop table y', ['a'], [[1]])).rejects.toThrow(/invalid identifier/);
    await expect(bulkInsert(tx, 'scm_x', ['a', 'b'], [[1]])).rejects.toThrow(/row width/);
  });
});
