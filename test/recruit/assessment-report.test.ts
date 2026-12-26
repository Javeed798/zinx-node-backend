import { describe, expect, it } from 'vitest';

import type { FunnelRow, GradedAttempt, QuestionFacts } from '../../src/recruit/assessments/assessment-analytics.queries.js';
import { type AssessmentFacts, buildAssessmentReport, buildAttemptReport, observationsFor } from '../../src/recruit/assessments/assessment-report.js';
import type { BreakdownItem } from '../../src/recruit/assessments/attempts.service.js';

const assessment: AssessmentFacts = {
  id: 'a1',
  name: 'Backend screen',
  kind: 'mixed',
  durationMinutes: 45,
  passScorePct: 60,
  randomize: false,
  pickCount: null,
  items: [
    { questionId: 'q1', section: 'Core' },
    { questionId: 'q2', section: 'Core' },
    { questionId: 'q3', section: null },
    { questionId: 'q4', section: 'Core' },
    { questionId: 'q5', section: 'Core' },
  ],
};

const item = (questionId: string, score: number, points = 10, extra: Partial<BreakdownItem> = {}): BreakdownItem => ({
  questionId,
  title: questionId.toUpperCase(),
  type: 'mcq',
  section: questionId === 'q3' ? null : 'Core',
  points,
  score,
  status: 'auto',
  correct: score === points,
  detail: null,
  comment: null,
  ...extra,
});

const attempt = (id: string, scores: number[], extra: Partial<GradedAttempt> = {}): GradedAttempt => {
  const breakdown = scores.map((sc, i) => item(`q${i + 1}`, sc));
  const score = scores.reduce((s, x) => s + x, 0);
  const max = scores.length * 10;
  return {
    id,
    candidateId: `c-${id}`,
    candidateName: `Candidate ${id}`,
    jobTitle: 'Engineer',
    pct: (score / max) * 100,
    score,
    max,
    breakdown,
    choices: { q1: [scores[0] ? 'right' : 'wrong'] },
    tabSwitches: 0,
    pastes: 0,
    minutes: 20,
    outcome: null,
    submittedAt: '2026-12-01T10:00:00Z',
    ...extra,
  };
};

const funnel: FunnelRow = { invited: 20, started: 14, completed: 12, graded: 12, awaitingReview: 0, neverStarted: 4, abandoned: 2, cancelled: 1, open: 2, ranOutOfTime: 3, medianMinutes: 21.26 };

const questions = new Map<string, QuestionFacts>([
  [
    'q1',
    {
      id: 'q1',
      title: 'Current Q1 title',
      type: 'mcq',
      difficulty: 'medium',
      options: [
        { id: 'right', text: 'Right', correct: true },
        { id: 'wrong', text: 'Wrong' },
      ],
    },
  ],
]);

describe('observationsFor', () => {
  it('forms the rest-score from the other questions only and treats unanswered as answered=false', () => {
    const a = attempt('x', [10, 0, 5]);
    a.breakdown[1] = item('q2', 0, 10, { status: 'unanswered' });
    const obs = observationsFor([a]);
    expect(obs.get('q1')![0]!.obs).toMatchObject({ fraction: 1, answered: true, rest: 0.25 });
    expect(obs.get('q2')![0]!.obs.answered).toBe(false);
  });
});

describe('buildAssessmentReport', () => {
  // 12 attempts of rising ability (q4, q5): q1 tracks it, q2 is answered right by the weakest, q3 is free points.
  const attempts = Array.from({ length: 12 }, (_, i) => {
    const strong = i >= 6;
    return attempt(String(i), [strong ? 10 : 0, i < 2 ? 10 : 0, 10, Math.round((i * 10) / 11), Math.round((i * 10) / 11)], { outcome: i < 5 ? 'rejected' : i >= 7 ? 'hired' : 'active', tabSwitches: i % 4 === 0 ? 2 : 0 });
  });
  const report = buildAssessmentReport(assessment, funnel, attempts, questions, false);

  it('summarises the funnel against invitations sent', () => {
    expect(report.funnel.completionRate).toBe(60);
    expect(report.funnel.abandonRate).toBe(30);
    expect(report.funnel.ranOutOfTimeRate).toBe(25);
    expect(report.funnel.medianMinutes).toBe(21.3);
  });

  it('flags the free question and the inverted one, keeping the good one clean', () => {
    const byId = Object.fromEntries(report.items.map((i) => [i.questionId, i]));
    expect(byId.q1!.stats.flags).toEqual([]);
    expect(byId.q2!.stats.flags).toContain('negative_discrimination');
    expect(byId.q3!.stats.flags).toEqual(['too_easy']);
    expect(report.flaggedItems).toBe(2);
    expect(report.items.map((i) => i.questionId)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']);
  });

  it('uses current question text and reports option shares with the key', () => {
    const q1 = report.items.find((i) => i.questionId === 'q1')!;
    expect(q1.title).toBe('Current Q1 title');
    expect(q1.options).toEqual([
      { id: 'right', text: 'Right', correct: true, share: 0.5 },
      { id: 'wrong', text: 'Wrong', correct: false, share: 0.5 },
    ]);
  });

  it('groups sections, defaulting to General', () => {
    expect(report.sections.map((s) => s.name)).toEqual(['Core', 'General']);
    expect(report.sections.find((s) => s.name === 'General')!.mean).toBe(100);
  });

  it('computes reliability for fixed forms only', () => {
    expect(report.reliability.attempts).toBe(12);
    const random = buildAssessmentReport({ ...assessment, randomize: true }, funnel, attempts, questions, false);
    expect(random.reliability).toEqual({ alpha: null, attempts: 0, reason: 'Questions are drawn at random' });
  });

  it('compares hired and rejected only with five on each side', () => {
    expect(report.outcomes.hired.n).toBe(5);
    expect(report.outcomes.rejected.n).toBe(5);
    expect(report.outcomes.gap).not.toBeNull();
    const few = buildAssessmentReport(assessment, funnel, attempts.slice(0, 8), questions, false);
    expect(few.outcomes.gap).toBeNull();
  });

  it('summarises integrity signals', () => {
    expect(report.integrity.withTabSwitches).toBe(25);
  });
});

describe('buildAttemptReport', () => {
  it('ranks the candidate against everyone else, never including themselves', () => {
    const others = [attempt('a', [0, 0, 10]), attempt('b', [10, 0, 10]), attempt('c', [10, 10, 10])];
    const mine = attempt('me', [10, 10, 0], { minutes: 30 });
    const r = buildAttemptReport(assessment, mine, others);
    expect(r.cohort.n).toBe(3);
    expect(r.percentile).toBe(50);
    expect(r.attempt.passed).toBe(true);
    expect(r.cohort.indicative).toBe(true);
    const q3 = r.questions.find((q) => q.questionId === 'q3')!;
    expect(q3).toMatchObject({ pct: 0, cohortPct: 100, cohortN: 3 });
    expect(r.sections.find((s) => s.name === 'Core')).toMatchObject({ pct: 100, cohortPct: 50 });
  });
});
