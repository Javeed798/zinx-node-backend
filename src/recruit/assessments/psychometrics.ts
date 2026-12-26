/**
 * Classical test theory for assessment quality, as pure functions over graded attempts.
 *
 * These numbers describe the *test*, not the candidate: a question nearly everyone gets right
 * (or wrong) tells you little, and a question strong candidates miss more often than weak ones
 * usually has a wrong answer key. Flags are only raised with enough attempts to mean something.
 */

import { round1 } from '../analytics/metrics.js';

/** Attempts needed before item flags and reliability are reported. */
export const MIN_ITEM_SAMPLE = 10;
/** Share of attempts in the upper and lower groups for the discrimination index (Kelley's 27%). */
export const GROUP_FRACTION = 0.27;

export const ITEM_THRESHOLDS = { tooEasy: 0.9, tooHard: 0.2, lowDiscrimination: 0.2, oftenSkipped: 0.8 } as const;

export type ItemFlag = 'too_easy' | 'too_hard' | 'low_discrimination' | 'negative_discrimination' | 'often_skipped';

/** One graded attempt's result on one question. */
export type ItemObservation = {
  /** Score on this question as a share of its points, 0..1. */
  fraction: number;
  answered: boolean;
  /** Score on the rest of the attempt as a share of its remaining points, 0..1 (null when nothing else was scored). */
  rest: number | null;
  /** Whole-attempt score, 0..100: ranks attempts into upper and lower groups. */
  attemptPct: number;
};

export type ItemStats = {
  n: number;
  answeredRate: number | null;
  /** Difficulty index p: mean share of points earned (higher = easier). */
  difficulty: number | null;
  /** Upper-group minus lower-group mean fraction, -1..1. */
  discrimination: number | null;
  /** Corrected item-total correlation: this question against the rest of the attempt. */
  itemRest: number | null;
  flags: ItemFlag[];
  sufficient: boolean;
};

const r2 = (n: number | null) => (n === null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const avg = (xs: readonly number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

export function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const mx = avg(xs.slice(0, n))!;
  const my = avg(ys.slice(0, n))!;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

export function itemStats(obs: readonly ItemObservation[], minSample = MIN_ITEM_SAMPLE): ItemStats {
  const n = obs.length;
  if (!n) return { n: 0, answeredRate: null, difficulty: null, discrimination: null, itemRest: null, flags: [], sufficient: false };
  const difficulty = avg(obs.map((o) => o.fraction))!;
  const answeredRate = obs.filter((o) => o.answered).length / n;

  const ranked = [...obs].sort((a, b) => a.attemptPct - b.attemptPct);
  const g = Math.max(1, Math.round(n * GROUP_FRACTION));
  const discrimination = n >= 2 ? avg(ranked.slice(-g).map((o) => o.fraction))! - avg(ranked.slice(0, g).map((o) => o.fraction))! : null;
  const paired = obs.filter((o): o is ItemObservation & { rest: number } => o.rest !== null);
  const itemRest = pearson(paired.map((o) => o.fraction), paired.map((o) => o.rest));

  const sufficient = n >= minSample;
  const flags: ItemFlag[] = [];
  if (sufficient) {
    if (difficulty >= ITEM_THRESHOLDS.tooEasy) flags.push('too_easy');
    if (difficulty <= ITEM_THRESHOLDS.tooHard) flags.push('too_hard');
    // Very easy or hard questions have little variance, so weak discrimination is expected and not
    // flagged; strong candidates doing *worse* is always flagged (usually a wrong key).
    const d = itemRest ?? discrimination;
    const extreme = flags.includes('too_easy') || flags.includes('too_hard');
    if (d !== null && d < 0) flags.push('negative_discrimination');
    else if (d !== null && !extreme && d < ITEM_THRESHOLDS.lowDiscrimination) flags.push('low_discrimination');
    if (answeredRate < ITEM_THRESHOLDS.oftenSkipped) flags.push('often_skipped');
  }
  return { n, answeredRate: r2(answeredRate), difficulty: r2(difficulty), discrimination: r2(discrimination), itemRest: r2(itemRest), flags, sufficient };
}

/**
 * Cronbach's alpha (internal consistency) over attempts that saw every item. Null when the
 * assessment draws random subsets, or with too few attempts or items to estimate.
 */
export function cronbachAlpha(matrix: readonly (readonly number[])[], minSample = MIN_ITEM_SAMPLE): number | null {
  const k = matrix[0]?.length ?? 0;
  if (matrix.length < minSample || k < 2 || matrix.some((row) => row.length !== k)) return null;
  const variance = (xs: number[]) => {
    const m = avg(xs)!;
    return xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);
  };
  const itemVar = Array.from({ length: k }, (_, j) => variance(matrix.map((row) => row[j]!))).reduce((s, v) => s + v, 0);
  const totalVar = variance(matrix.map((row) => row.reduce((s, x) => s + x, 0)));
  return totalVar === 0 ? null : r2((k / (k - 1)) * (1 - itemVar / totalVar));
}

/** Share of the cohort scoring below `x`, counting ties as half (0..100). */
export function percentileRank(cohort: readonly number[], x: number): number | null {
  if (!cohort.length) return null;
  const below = cohort.filter((v) => v < x).length;
  const equal = cohort.filter((v) => v === x).length;
  return round1(((below + equal / 2) / cohort.length) * 100);
}

/** Linear-interpolated quantile, q in 0..1. */
export function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return round1(s[lo]! + (s[hi]! - s[lo]!) * (pos - lo));
}

/** Ten 10-point buckets over 0..100; 100 falls in the last one. */
export function scoreHistogram(pcts: readonly number[]): { from: number; to: number; n: number }[] {
  const bins = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i * 10 + 10, n: 0 }));
  for (const p of pcts) bins[Math.min(9, Math.max(0, Math.floor(p / 10)))]!.n += 1;
  return bins;
}

/** How often each option was picked among attempts that answered a choice question. */
export function optionShares(choices: readonly (readonly string[])[], optionIds: readonly string[]): Record<string, number | null> {
  const answered = choices.filter((c) => c.length > 0);
  const out: Record<string, number | null> = {};
  for (const id of optionIds) out[id] = answered.length ? r2(answered.filter((c) => c.includes(id)).length / answered.length) : null;
  return out;
}
