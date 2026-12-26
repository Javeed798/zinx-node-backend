import type { ActivityDelta } from '../schemas.js';
import type { RiskFinding } from './proctoring-risk.js';

/**
 * Behaviour analytics for one attempt. The browser sends per-question aggregates on each heartbeat
 * (time on task, key and character counts, inter-key interval sums) — never keystrokes or text.
 * After submission they are compared with the final answers and with the cohort to surface
 * patterns worth a reviewer's look. Like every proctoring signal, findings never change a score.
 */

export type QuestionActivity = {
  ms: number;
  visits: number;
  keys: number;
  deletes: number;
  insertedChars: number;
  pastedChars: number;
  ikiN: number;
  ikiSum: number;
  ikiSumSq: number;
};

export type AttemptActivity = {
  questions?: Record<string, QuestionActivity>;
  lastQuestionId?: string | null;
  lastSeenAt?: string;
  heartbeats?: number;
  visible?: boolean;
};

const EMPTY: QuestionActivity = { ms: 0, visits: 0, keys: 0, deletes: 0, insertedChars: 0, pastedChars: 0, ikiN: 0, ikiSum: 0, ikiSumSq: 0 };
/** Time a heartbeat may claim beyond the wall-clock gap since the previous one (network jitter). */
const HEARTBEAT_SLACK_MS = 5_000;
/** First heartbeat (or after a long gap): never credit more than this. */
const MAX_UNANCHORED_MS = 30_000;

/**
 * Folds heartbeat deltas into the stored aggregates. Claimed time is clamped to the wall-clock gap
 * since the previous heartbeat, so a tampered client cannot inflate time on task.
 */
export function mergeActivity(prev: AttemptActivity, deltas: Record<string, ActivityDelta>, opts: { now: number; questionId: string | null; allowed: ReadonlySet<string>; visible: boolean }): AttemptActivity {
  const last = prev.lastSeenAt ? Date.parse(prev.lastSeenAt) : NaN;
  const gap = Number.isFinite(last) ? Math.max(0, opts.now - last) + HEARTBEAT_SLACK_MS : MAX_UNANCHORED_MS;
  let budget = Math.min(gap, 120_000);
  const questions: Record<string, QuestionActivity> = { ...(prev.questions ?? {}) };
  for (const [qid, d] of Object.entries(deltas)) {
    if (!opts.allowed.has(qid)) continue;
    const cur = { ...EMPTY, ...questions[qid] };
    const ms = Math.min(d.ms, budget);
    budget -= ms;
    questions[qid] = {
      ms: cur.ms + ms,
      visits: cur.visits + d.visits,
      keys: cur.keys + d.keys,
      deletes: cur.deletes + d.deletes,
      insertedChars: cur.insertedChars + d.insertedChars,
      pastedChars: cur.pastedChars + d.pastedChars,
      ikiN: cur.ikiN + d.ikiN,
      ikiSum: cur.ikiSum + d.ikiSum,
      ikiSumSq: cur.ikiSumSq + d.ikiSumSq,
    };
  }
  return {
    questions,
    lastQuestionId: opts.questionId && opts.allowed.has(opts.questionId) ? opts.questionId : (prev.lastQuestionId ?? null),
    lastSeenAt: new Date(opts.now).toISOString(),
    heartbeats: (prev.heartbeats ?? 0) + 1,
    visible: opts.visible,
  };
}

export type BehaviourQuestion = {
  questionId: string;
  type: string;
  difficulty: string;
  correct: boolean | null;
  /** Characters in the final answer beyond what the candidate was given (starter code). */
  authoredChars: number;
};

export type BehaviourFlag = 'fast_correct' | 'untyped_answer' | 'even_rhythm' | 'mostly_pasted';

export type BehaviourRow = {
  questionId: string;
  ms: number;
  cohortMedianMs: number | null;
  cohortSize: number;
  keys: number;
  typedChars: number;
  pastedChars: number;
  authoredChars: number;
  /** Mean and coefficient of variation of inter-key intervals, when enough keys were typed. */
  rhythm: { meanMs: number; cv: number } | null;
  flags: BehaviourFlag[];
};

export type BehaviourReport = { questions: BehaviourRow[]; findings: RiskFinding[]; tracked: boolean };

const CHOICE = new Set(['mcq', 'multi', 'logical', 'aptitude']);
const AUTHORED = new Set(['coding', 'sql', 'text']);

export const BEHAVIOUR_RULES = {
  /** Correct far faster than peers: under this share of the cohort median (needs a cohort). */
  fastShareOfMedian: 0.2,
  minCohort: 8,
  /** Without a cohort: absolute floors by question kind. */
  fastChoiceMs: 3_000,
  fastAuthoredMs: 45_000,
  /** Answers shorter than this are too small to judge how they were produced. */
  minAuthoredChars: 200,
  /** Typed + pasted characters below this share of the final answer. */
  untypedShare: 0.5,
  pastedShare: 0.7,
  /** Auto-typers produce unnaturally even intervals; human typing has a CV well above 0.4. */
  rhythmMinKeys: 150,
  rhythmMaxCv: 0.2,
} as const;

export function behaviourReport(questions: BehaviourQuestion[], activity: AttemptActivity, cohort: Map<string, { medianMs: number; n: number }>): BehaviourReport {
  const R = BEHAVIOUR_RULES;
  const tracked = Boolean(activity.heartbeats);
  const rows: BehaviourRow[] = questions.map((q) => {
    const a = { ...EMPTY, ...activity.questions?.[q.questionId] };
    const c = cohort.get(q.questionId);
    const flags: BehaviourFlag[] = [];
    if (tracked && q.correct === true && a.ms > 0 && q.difficulty !== 'easy') {
      const fast = c && c.n >= R.minCohort ? a.ms < c.medianMs * R.fastShareOfMedian : a.ms < (CHOICE.has(q.type) ? R.fastChoiceMs : R.fastAuthoredMs);
      if (fast) flags.push('fast_correct');
    }
    if (tracked && AUTHORED.has(q.type) && a.visits > 0 && q.authoredChars >= R.minAuthoredChars) {
      if (a.insertedChars + a.pastedChars < q.authoredChars * R.untypedShare) flags.push('untyped_answer');
      else if (a.pastedChars >= q.authoredChars * R.pastedShare) flags.push('mostly_pasted');
    }
    let rhythm: BehaviourRow['rhythm'] = null;
    if (a.ikiN >= 20) {
      const mean = a.ikiSum / a.ikiN;
      const variance = Math.max(0, a.ikiSumSq / a.ikiN - mean * mean);
      rhythm = { meanMs: Math.round(mean), cv: mean > 0 ? Math.round((Math.sqrt(variance) / mean) * 100) / 100 : 0 };
      if (a.ikiN >= R.rhythmMinKeys && rhythm.cv < R.rhythmMaxCv) flags.push('even_rhythm');
    }
    return {
      questionId: q.questionId,
      ms: a.ms,
      cohortMedianMs: c ? Math.round(c.medianMs) : null,
      cohortSize: c?.n ?? 0,
      keys: a.keys,
      typedChars: a.insertedChars,
      pastedChars: a.pastedChars,
      authoredChars: q.authoredChars,
      rhythm,
      flags,
    };
  });
  const count = (f: BehaviourFlag) => rows.filter((r) => r.flags.includes(f)).length;
  const findings: RiskFinding[] = [];
  const add = (key: BehaviourFlag, label: string, perEvent: number, cap: number, detail: (n: number) => string) => {
    const n = count(key);
    if (n) findings.push({ key, label, count: n, points: Math.min(cap, n * perEvent), detail: detail(n) });
  };
  add('even_rhythm', 'Machine-like typing rhythm', 15, 30, (n) => `${n} answer${n === 1 ? '' : 's'} typed with unnaturally even key timing`);
  add('untyped_answer', 'Answer not typed here', 12, 24, (n) => `${n} answer${n === 1 ? '' : 's'} mostly neither typed nor pasted during the attempt`);
  add('fast_correct', 'Correct unusually fast', 5, 20, (n) => `${n} harder question${n === 1 ? '' : 's'} answered correctly far faster than other candidates`);
  add('mostly_pasted', 'Answer mostly pasted', 4, 12, (n) => `${n} answer${n === 1 ? '' : 's'} mostly pasted`);
  return { questions: rows, findings, tracked };
}
