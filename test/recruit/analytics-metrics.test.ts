import { describe, expect, it } from 'vitest';

import { METRIC_DEFINITIONS } from '../../src/recruit/analytics/metric-definitions.js';
import { dropOffByStage, jobFill, mean, median, percent, recommendationAlignment } from '../../src/recruit/analytics/metrics.js';

const now = new Date('2027-03-31T00:00:00Z');

describe('time to fill', () => {
  it('is filled when the last vacancy is, and measured from opening', () => {
    const fill = jobFill({ jobId: 'j', title: 'SRE', openedAt: '2027-03-01T00:00:00Z', vacancies: 2, fills: ['2027-03-21T12:00:00Z', '2027-03-11T00:00:00Z'] }, now);
    expect(fill).toMatchObject({ filledSeats: 2, remaining: 0, filledAt: '2027-03-21T12:00:00.000Z', timeToFillDays: 20.5, daysOpen: null });
  });

  it('reports days open while seats remain, and ignores extra hires', () => {
    expect(jobFill({ jobId: 'j', title: 'SRE', openedAt: '2027-03-01T00:00:00Z', vacancies: 3, fills: ['2027-03-11T00:00:00Z'] }, now)).toMatchObject({
      filledSeats: 1,
      remaining: 2,
      filledAt: null,
      timeToFillDays: null,
      daysOpen: 30,
    });
    expect(jobFill({ jobId: 'j', title: 'SRE', openedAt: '2027-03-01T00:00:00Z', vacancies: 1, fills: ['2027-03-03T00:00:00Z', '2027-03-05T00:00:00Z'] }, now)).toMatchObject({
      filledSeats: 1,
      remaining: 0,
      timeToFillDays: 2,
    });
  });

  it('counts a seat filled before publishing as day 0 and treats 0 vacancies as 1', () => {
    expect(jobFill({ jobId: 'j', title: 'SRE', openedAt: '2027-03-10T00:00:00Z', vacancies: 0, fills: ['2027-03-01T00:00:00Z'] }, now).timeToFillDays).toBe(0);
  });
});

describe('recommendation alignment', () => {
  const rows = (spec: string) =>
    spec.split(' ').map((pair) => {
      const [rec, outcome] = pair.split('/') as ['strong_hire' | 'hire' | 'hold' | 'reject', 'h' | 'r'];
      return { recommendation: rec, outcome: outcome === 'h' ? ('hired' as const) : ('rejected' as const) };
    });

  it('counts hire→hired and reject→rejected as aligned, leaves holds out', () => {
    expect(recommendationAlignment(rows('strong_hire/h hire/h reject/r hire/r reject/h hold/h hold/r'))).toBe(60);
  });

  it('is withheld below the minimum sample', () => {
    expect(recommendationAlignment(rows('hire/h hire/h hire/h hire/h hold/r hold/r'))).toBeNull();
    expect(recommendationAlignment(rows('hire/h hire/h'), 2)).toBe(100);
  });
});

describe('drop-off by stage', () => {
  const funnel = [
    { key: 'applied', label: 'Applied', count: 100 },
    { key: 'screening', label: 'Screening', count: 60 },
    { key: 'interview', label: 'Interview', count: 20 },
  ];

  it('attributes exits to the stage they left from', () => {
    const out = dropOffByStage(funnel, [
      { category: 'applied', kind: 'rejected', n: 30 },
      { category: 'screening', kind: 'withdrawn', n: 6 },
      { category: 'interview', kind: 'withdrawn', n: 5 },
      { category: 'interview', kind: 'rejected', n: 4 },
    ]);
    expect(out.map((s) => [s.key, s.withdrew, s.withdrawRate, s.rejected, s.rejectRate])).toEqual([
      ['applied', 0, 0, 30, 30],
      ['screening', 6, 10, 0, 0],
      ['interview', 5, 25, 4, 20],
    ]);
  });

  it('puts exits from stages outside the funnel on the first stage, and never divides by zero', () => {
    const out = dropOffByStage([...funnel, { key: 'offer', label: 'Offer', count: 0 }], [{ category: 'custom_hold', kind: 'withdrawn', n: 2 }]);
    expect(out[0]?.withdrew).toBe(2);
    expect(out[3]?.withdrawRate).toBeNull();
  });
});

describe('helpers and definitions', () => {
  it('round consistently and handle empty input', () => {
    expect(percent(1, 3)).toBe(33.3);
    expect(percent(1, 0)).toBeNull();
    expect(median([5, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(mean([1, 2])).toBe(1.5);
  });

  it('define every metric in plain language', () => {
    for (const [id, d] of Object.entries(METRIC_DEFINITIONS)) {
      expect(d.definition.length, id).toBeGreaterThan(40);
      expect(d.definition.endsWith('.'), id).toBe(true);
    }
  });
});
