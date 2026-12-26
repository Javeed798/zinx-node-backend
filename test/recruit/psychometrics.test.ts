import { describe, expect, it } from 'vitest';

import {
  cronbachAlpha,
  type ItemObservation,
  itemStats,
  MIN_ITEM_SAMPLE,
  optionShares,
  pearson,
  percentileRank,
  quantile,
  scoreHistogram,
} from '../../src/recruit/assessments/psychometrics.js';

/** n attempts with whole-attempt scores spread 0..100; `fraction(i)` decides the item score. */
const cohort = (n: number, fraction: (i: number, pct: number) => number, answered = () => true): ItemObservation[] =>
  Array.from({ length: n }, (_, i) => {
    const pct = (i / (n - 1)) * 100;
    return { fraction: fraction(i, pct), answered: answered(), rest: pct / 100, attemptPct: pct };
  });

describe('itemStats', () => {
  it('a question strong candidates get right discriminates well', () => {
    const s = itemStats(cohort(20, (_i, pct) => (pct >= 50 ? 1 : 0)));
    expect(s.difficulty).toBe(0.5);
    expect(s.discrimination).toBe(1);
    expect(s.itemRest!).toBeGreaterThan(0.8);
    expect(s.flags).toEqual([]);
  });

  it('flags a question weak candidates get right more often (likely a wrong key)', () => {
    const s = itemStats(cohort(20, (_i, pct) => (pct < 50 ? 1 : 0)));
    expect(s.flags).toContain('negative_discrimination');
  });

  it('flags trivial and impossible questions, without also calling them non-discriminating', () => {
    expect(itemStats(cohort(20, () => 1)).flags).toEqual(['too_easy']);
    expect(itemStats(cohort(20, () => 0)).flags).toEqual(['too_hard']);
  });

  it('still flags an inverted key on a very hard question', () => {
    const s = itemStats(cohort(20, (i) => (i < 3 ? 1 : 0)));
    expect(s.flags).toEqual(['too_hard', 'negative_discrimination']);
  });

  it('flags questions many candidates skip', () => {
    let i = 0;
    const s = itemStats(cohort(20, (_i, pct) => (pct >= 50 ? 1 : 0), () => i++ % 3 !== 0));
    expect(s.flags).toContain('often_skipped');
  });

  it('reports numbers but no flags below the minimum sample', () => {
    const s = itemStats(cohort(MIN_ITEM_SAMPLE - 1, () => 1));
    expect(s.sufficient).toBe(false);
    expect(s.difficulty).toBe(1);
    expect(s.flags).toEqual([]);
  });

  it('handles no observations', () => {
    expect(itemStats([])).toMatchObject({ n: 0, difficulty: null, flags: [] });
  });
});

describe('cronbachAlpha', () => {
  it('is high when items move together and null below the sample or with random subsets', () => {
    const consistent = Array.from({ length: 12 }, (_, i) => [i % 4, i % 4, i % 4]);
    expect(cronbachAlpha(consistent)).toBe(1);
    expect(cronbachAlpha(consistent.slice(0, 5))).toBeNull();
    expect(cronbachAlpha([...consistent.slice(0, 11), [1, 2]])).toBeNull();
  });

  it('is low when items are unrelated', () => {
    const unrelated = Array.from({ length: 12 }, (_, i) => [i % 2, Math.floor(i / 2) % 2, Math.floor(i / 4) % 2]);
    expect(cronbachAlpha(unrelated)!).toBeLessThan(0.3);
  });
});

describe('distribution helpers', () => {
  it('percentile rank counts ties as half', () => {
    expect(percentileRank([10, 20, 30, 40], 30)).toBe(62.5);
    expect(percentileRank([], 50)).toBeNull();
  });

  it('quantiles interpolate', () => {
    expect(quantile([0, 10, 20, 30], 0.5)).toBe(15);
    expect(quantile([5], 0.25)).toBe(5);
  });

  it('histogram puts 100 in the last bucket', () => {
    const h = scoreHistogram([0, 9.9, 10, 55, 100]);
    expect(h.map((b) => b.n)).toEqual([2, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });

  it('option shares ignore unanswered attempts', () => {
    expect(optionShares([['a'], ['b'], ['a'], []], ['a', 'b', 'c'])).toEqual({ a: 0.67, b: 0.33, c: 0 });
  });

  it('pearson needs variance', () => {
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
  });
});
