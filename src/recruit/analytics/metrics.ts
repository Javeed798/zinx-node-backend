/**
 * Pure recruiting metric rules. SQL fetches facts; the definitions that need judgement (when
 * is a job filled, what counts as an aligned recommendation, where did a candidate drop out)
 * live here so they are unit-tested and match `METRIC_DEFINITIONS` word for word.
 */

const DAY_MS = 86_400_000;

export const round1 = (n: number | null | undefined): number | null => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

export function percent(part: number, whole: number): number | null {
  return whole > 0 ? round1((part / whole) * 100) : null;
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round1(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function mean(values: readonly number[]): number | null {
  return values.length ? round1(values.reduce((s, v) => s + v, 0) / values.length) : null;
}

// --- Time to fill -------------------------------------------------------------------------

export type JobFillFacts = {
  jobId: string;
  title: string;
  /** When the job first went live; drafts that never published have no fill time. */
  openedAt: string | null;
  vacancies: number;
  /** One instant per filled seat: offer accepted, else hired. Unsorted is fine. */
  fills: string[];
};

export type JobFill = {
  jobId: string;
  title: string;
  vacancies: number;
  filledSeats: number;
  remaining: number;
  /** The instant the last vacancy was filled, when all are. */
  filledAt: string | null;
  timeToFillDays: number | null;
  /** Days since opening for a job that is still not filled. */
  daysOpen: number | null;
};

/**
 * A job is filled when its `vacancies`-th seat is filled; time to fill runs from opening to that
 * moment. Seats filled before the job was published (internal moves) count as day 0.
 */
export function jobFill(job: JobFillFacts, now: Date): JobFill {
  const fills = job.fills.map((f) => new Date(f).getTime()).sort((a, b) => a - b);
  const vacancies = Math.max(1, job.vacancies);
  const opened = job.openedAt ? new Date(job.openedAt).getTime() : null;
  const last = fills.length >= vacancies ? fills[vacancies - 1]! : null;
  return {
    jobId: job.jobId,
    title: job.title,
    vacancies,
    filledSeats: Math.min(fills.length, vacancies),
    remaining: Math.max(0, vacancies - fills.length),
    filledAt: last === null ? null : new Date(last).toISOString(),
    timeToFillDays: last !== null && opened !== null ? round1(Math.max(0, last - opened) / DAY_MS) : null,
    daysOpen: last === null && opened !== null ? Math.floor(Math.max(0, now.getTime() - opened) / DAY_MS) : null,
  };
}

// --- Interviewer calibration ----------------------------------------------------------------

export type Recommendation = 'strong_hire' | 'hire' | 'hold' | 'reject';

/** Below this many decided candidates an alignment rate says more about luck than judgement. */
export const MIN_ALIGNMENT_SAMPLE = 5;

/**
 * Share of an interviewer's decisive recommendations that matched the final outcome: (strong)
 * hire for candidates who were hired, reject for candidates who were rejected. "Hold" and
 * candidates who withdrew or are still in process are left out. Null under the minimum sample.
 * A calibration aid for coaching, not a score: the outcome is itself a human decision.
 */
export function recommendationAlignment(items: readonly { recommendation: Recommendation; outcome: 'hired' | 'rejected' }[], minSample = MIN_ALIGNMENT_SAMPLE): number | null {
  const decisive = items.filter((i) => i.recommendation !== 'hold');
  if (decisive.length < minSample) return null;
  const aligned = decisive.filter((i) => (i.outcome === 'hired' ? i.recommendation === 'strong_hire' || i.recommendation === 'hire' : i.recommendation === 'reject')).length;
  return percent(aligned, decisive.length);
}

// --- Drop-off -------------------------------------------------------------------------------

export type StageExit = { category: string; kind: 'withdrawn' | 'rejected'; n: number };

export type StageDropOff = {
  key: string;
  label: string;
  reached: number;
  withdrew: number;
  rejected: number;
  /** Candidates who withdrew at this stage, of those who reached it. */
  withdrawRate: number | null;
  rejectRate: number | null;
};

/**
 * Per funnel stage: how many candidates reached it, and how many left from it by withdrawing
 * (drop-off) or being rejected. Exits from stages outside the funnel (custom categories) are
 * attributed to the nearest earlier funnel stage by order of `funnel`.
 */
export function dropOffByStage(funnel: readonly { key: string; label: string; count: number }[], exits: readonly StageExit[]): StageDropOff[] {
  const index = new Map(funnel.map((f, i) => [f.key, i]));
  const withdrew = new Array<number>(funnel.length).fill(0);
  const rejected = new Array<number>(funnel.length).fill(0);
  for (const exit of exits) {
    const i = index.get(exit.category) ?? 0;
    (exit.kind === 'withdrawn' ? withdrew : rejected)[i]! += exit.n;
  }
  return funnel.map((f, i) => ({
    key: f.key,
    label: f.label,
    reached: f.count,
    withdrew: withdrew[i]!,
    rejected: rejected[i]!,
    withdrawRate: percent(withdrew[i]!, f.count),
    rejectRate: percent(rejected[i]!, f.count),
  }));
}
