import { mean, median, percent, round1 } from '../analytics/metrics.js';
import type { FunnelRow, GradedAttempt, QuestionFacts } from './assessment-analytics.queries.js';
import type { BreakdownItem } from './attempts.service.js';
import { cronbachAlpha, type ItemObservation, itemStats, type ItemStats, MIN_ITEM_SAMPLE, optionShares, percentileRank, quantile, scoreHistogram } from './psychometrics.js';

/**
 * Pure assembly of assessment reports from fetched rows, so the rules (what counts as answered,
 * how the rest-score is formed, when reliability applies, what a cohort is) are unit-tested.
 */

export type AssessmentFacts = {
  id: string;
  name: string;
  kind: string;
  durationMinutes: number;
  passScorePct: number;
  randomize: boolean;
  pickCount: number | null;
  items: { questionId: string; points?: number; section?: string | null }[];
};

/** Hiring outcomes need this many decided candidates on each side before they are compared. */
export const MIN_OUTCOME_SAMPLE = 5;

const CHOICE_TYPES = new Set(['mcq', 'multi', 'logical', 'aptitude']);
const fractionOf = (b: Pick<BreakdownItem, 'score' | 'points'>) => (b.points > 0 ? Math.min(1, Math.max(0, (b.score ?? 0) / b.points)) : 0);
const sectionName = (s: string | null | undefined) => s?.trim() || 'General';

export function observationsFor(attempts: readonly GradedAttempt[]): Map<string, { item: BreakdownItem; obs: ItemObservation; choices: string[] }[]> {
  const byQuestion = new Map<string, { item: BreakdownItem; obs: ItemObservation; choices: string[] }[]>();
  for (const a of attempts) {
    for (const b of a.breakdown) {
      const restMax = a.max - b.points;
      const obs: ItemObservation = {
        fraction: fractionOf(b),
        answered: b.status !== 'unanswered',
        rest: restMax > 0 ? Math.min(1, Math.max(0, (a.score - (b.score ?? 0)) / restMax)) : null,
        attemptPct: a.pct,
      };
      const list = byQuestion.get(b.questionId) ?? [];
      list.push({ item: b, obs, choices: a.choices[b.questionId] ?? [] });
      byQuestion.set(b.questionId, list);
    }
  }
  return byQuestion;
}

export type ItemReport = {
  questionId: string;
  title: string;
  type: string;
  section: string;
  points: number;
  level: string | null;
  stats: ItemStats;
  /** Choice questions: how often each current option was picked, with the key. */
  options: { id: string; text: string; correct: boolean; share: number | null }[] | null;
};

function sectionScores(attempt: GradedAttempt): Map<string, { score: number; points: number }> {
  const out = new Map<string, { score: number; points: number }>();
  for (const b of attempt.breakdown) {
    const key = sectionName(b.section);
    const cur = out.get(key) ?? { score: 0, points: 0 };
    cur.score += b.score ?? 0;
    cur.points += b.points;
    out.set(key, cur);
  }
  return out;
}

export function buildAssessmentReport(assessment: AssessmentFacts, f: FunnelRow, attempts: readonly GradedAttempt[], questions: ReadonlyMap<string, QuestionFacts>, capped: boolean) {
  const pcts = attempts.map((a) => a.pct);
  const passed = attempts.filter((a) => a.pct >= assessment.passScorePct).length;

  const order = new Map(assessment.items.map((it, i) => [it.questionId, i]));
  const items: ItemReport[] = [...observationsFor(attempts).entries()]
    .map(([questionId, rows]) => {
      const q = questions.get(questionId);
      const first = rows[0]!.item;
      const isChoice = CHOICE_TYPES.has(q?.type ?? first.type);
      const shares = isChoice && q ? optionShares(rows.map((r) => r.choices), q.options.map((o) => o.id)) : null;
      return {
        questionId,
        title: q?.title ?? first.title,
        type: q?.type ?? first.type,
        section: sectionName(first.section),
        points: first.points,
        level: q?.difficulty ?? null,
        stats: itemStats(rows.map((r) => r.obs)),
        options: q && shares ? q.options.map((o) => ({ id: o.id, text: o.text, correct: Boolean(o.correct), share: shares[o.id] ?? null })) : null,
      };
    })
    .sort((a, b) => (order.get(a.questionId) ?? 1e9) - (order.get(b.questionId) ?? 1e9) || a.title.localeCompare(b.title));

  const sectionTotals = new Map<string, number[]>();
  for (const a of attempts) {
    for (const [name, s] of sectionScores(a)) if (s.points > 0) sectionTotals.set(name, [...(sectionTotals.get(name) ?? []), (s.score / s.points) * 100]);
  }

  // Reliability needs one score per question for every attempt: fixed forms only.
  const fixedForm = !assessment.randomize && !assessment.pickCount && assessment.items.length > 1;
  const ids = assessment.items.map((i) => i.questionId);
  const matrix = fixedForm
    ? attempts
        .map((a) => {
          const byId = new Map(a.breakdown.map((b) => [b.questionId, b.score ?? 0]));
          return ids.every((id) => byId.has(id)) ? ids.map((id) => byId.get(id)!) : null;
        })
        .filter((row): row is number[] => row !== null)
    : [];
  const reliability = fixedForm ? cronbachAlpha(matrix) : null;

  const hired = attempts.filter((a) => a.outcome === 'hired').map((a) => a.pct);
  const rejected = attempts.filter((a) => a.outcome === 'rejected').map((a) => a.pct);
  const comparable = hired.length >= MIN_OUTCOME_SAMPLE && rejected.length >= MIN_OUTCOME_SAMPLE;
  const sent = f.invited;

  return {
    assessment: { id: assessment.id, name: assessment.name, kind: assessment.kind, durationMinutes: assessment.durationMinutes, passScorePct: assessment.passScorePct },
    funnel: {
      ...f,
      medianMinutes: round1(f.medianMinutes),
      completionRate: percent(f.completed, sent),
      abandonRate: percent(f.neverStarted + f.abandoned, sent),
      ranOutOfTimeRate: percent(f.ranOutOfTime, f.completed),
    },
    scores: {
      n: attempts.length,
      capped,
      mean: mean(pcts),
      median: median(pcts),
      p25: quantile(pcts, 0.25),
      p75: quantile(pcts, 0.75),
      passed,
      passRate: percent(passed, attempts.length),
      histogram: scoreHistogram(pcts),
    },
    reliability: { alpha: reliability, attempts: matrix.length, reason: fixedForm ? (reliability === null ? `Needs ${MIN_ITEM_SAMPLE} graded attempts` : null) : 'Questions are drawn at random' },
    sections: [...sectionTotals.entries()].map(([name, xs]) => ({ name, mean: mean(xs), n: xs.length })).sort((a, b) => a.name.localeCompare(b.name)),
    items,
    flaggedItems: items.filter((i) => i.stats.flags.length).length,
    integrity: {
      attempts: attempts.length,
      withTabSwitches: percent(attempts.filter((a) => a.tabSwitches > 0).length, attempts.length),
      withPastes: percent(attempts.filter((a) => a.pastes > 0).length, attempts.length),
      avgTabSwitches: mean(attempts.map((a) => a.tabSwitches)),
    },
    outcomes: {
      hired: { n: hired.length, mean: mean(hired) },
      rejected: { n: rejected.length, mean: mean(rejected) },
      gap: comparable ? round1((mean(hired) ?? 0) - (mean(rejected) ?? 0)) : null,
      minSample: MIN_OUTCOME_SAMPLE,
    },
  };
}

export type AssessmentReport = ReturnType<typeof buildAssessmentReport>;

/**
 * One candidate's attempt against everyone else who took the same assessment: percentile, section
 * and question scores next to the cohort's, time and integrity. The candidate is never in their
 * own cohort.
 */
export function buildAttemptReport(assessment: AssessmentFacts, attempt: GradedAttempt, others: readonly GradedAttempt[]) {
  const cohortPcts = others.map((o) => o.pct);
  const cohortItems = observationsFor(others);
  const cohortSections = new Map<string, number[]>();
  for (const o of others) for (const [name, s] of sectionScores(o)) if (s.points > 0) cohortSections.set(name, [...(cohortSections.get(name) ?? []), (s.score / s.points) * 100]);
  const minutes = others.map((o) => o.minutes).filter((m): m is number => m !== null);

  return {
    assessment: { id: assessment.id, name: assessment.name, durationMinutes: assessment.durationMinutes, passScorePct: assessment.passScorePct },
    attempt: {
      id: attempt.id,
      candidateId: attempt.candidateId,
      candidateName: attempt.candidateName,
      jobTitle: attempt.jobTitle,
      submittedAt: attempt.submittedAt,
      scorePct: attempt.pct,
      score: attempt.score,
      max: attempt.max,
      passed: attempt.pct >= assessment.passScorePct,
      minutes: round1(attempt.minutes),
      tabSwitches: attempt.tabSwitches,
      pastes: attempt.pastes,
    },
    cohort: {
      n: others.length,
      mean: mean(cohortPcts),
      median: median(cohortPcts),
      p25: quantile(cohortPcts, 0.25),
      p75: quantile(cohortPcts, 0.75),
      medianMinutes: median(minutes),
      avgTabSwitches: mean(others.map((o) => o.tabSwitches)),
      indicative: others.length < MIN_ITEM_SAMPLE,
    },
    percentile: percentileRank(cohortPcts, attempt.pct),
    histogram: scoreHistogram(cohortPcts),
    sections: [...sectionScores(attempt).entries()]
      .map(([name, s]) => ({ name, pct: s.points > 0 ? round1((s.score / s.points) * 100) : null, cohortPct: mean(cohortSections.get(name) ?? []) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    questions: attempt.breakdown.map((b) => {
      const peers = cohortItems.get(b.questionId) ?? [];
      return {
        questionId: b.questionId,
        title: b.title,
        type: b.type,
        section: sectionName(b.section),
        points: b.points,
        score: b.score,
        status: b.status,
        correct: b.correct,
        pct: round1(fractionOf(b) * 100),
        cohortPct: peers.length ? round1((peers.reduce((s, p) => s + p.obs.fraction, 0) / peers.length) * 100) : null,
        cohortN: peers.length,
      };
    }),
  };
}

export type AttemptReport = ReturnType<typeof buildAttemptReport>;
