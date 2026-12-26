import type { MetricDefinition } from '../analytics/metric-definitions.js';
import { GROUP_FRACTION, ITEM_THRESHOLDS, MIN_ITEM_SAMPLE } from './psychometrics.js';

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * The one definition of each assessment metric, returned with the numbers. Keep in step with
 * `psychometrics.ts` (thresholds are interpolated from it) and the analytics queries.
 */
export const ASSESSMENT_METRIC_DEFINITIONS = {
  completionRate: {
    label: 'Completion rate',
    unit: 'percent',
    definition: 'Invitations submitted, of those sent in the selected dates. Cancelled invitations are left out; invitations still open count as not completed.',
  },
  abandonRate: { label: 'Abandoned', unit: 'percent', definition: 'Invitations that expired, or were started but never submitted, of those sent (cancelled ones left out).' },
  ranOutOfTime: { label: 'Ran out of time', unit: 'percent', definition: 'Submitted attempts that ended at the time limit (submitted automatically, or within 5 seconds of the deadline).' },
  medianMinutes: { label: 'Median time taken', unit: 'minutes', definition: 'Median minutes from starting to submitting, over submitted attempts.' },
  passRate: { label: 'Pass rate', unit: 'percent', definition: 'Graded attempts scoring at or above the pass mark. Attempts awaiting manual review are left out until graded.' },
  medianScore: { label: 'Median score', unit: 'percent', definition: 'Median final score of graded attempts, as a percentage of the points available.' },
  difficulty: {
    label: 'Difficulty (p)',
    unit: 'ratio',
    definition: `Average share of the question's points earned, 0 to 1; higher means easier. Flagged as too easy at ${ITEM_THRESHOLDS.tooEasy} or above and too hard at ${ITEM_THRESHOLDS.tooHard} or below.`,
  },
  discrimination: {
    label: 'Discrimination (D)',
    unit: 'ratio',
    definition: `How much better the top ${pct(GROUP_FRACTION)} of attempts (by total score) did on the question than the bottom ${pct(GROUP_FRACTION)}, from -1 to 1. Good questions are well above 0.`,
  },
  itemRest: {
    label: 'Item-rest correlation',
    unit: 'coefficient',
    definition: `Correlation between the score on this question and the score on the rest of the attempt. Below ${ITEM_THRESHOLDS.lowDiscrimination} the question barely separates stronger from weaker candidates; below 0 strong candidates do worse on it, which usually means the answer key or wording is wrong.`,
  },
  answeredRate: { label: 'Answered', unit: 'percent', definition: `Attempts that gave any answer to the question. Flagged when under ${pct(ITEM_THRESHOLDS.oftenSkipped)}.` },
  reliability: {
    label: "Reliability (Cronbach's α)",
    unit: 'coefficient',
    definition: `Internal consistency over attempts that saw every question: above 0.7 the total score is a dependable summary. Not available when questions are drawn at random, or with fewer than ${MIN_ITEM_SAMPLE} graded attempts.`,
  },
  scoreByOutcome: {
    label: 'Score by hiring outcome',
    unit: 'percent',
    definition: 'Average score of candidates later hired against those rejected. A clear gap suggests the assessment predicts what interviewers value; it is not a reason to decide on the score alone.',
  },
  percentile: { label: 'Percentile', unit: 'percent', definition: 'Share of other graded attempts at this assessment scoring below this one (ties count half).' },
} as const satisfies Record<string, MetricDefinition>;

export const ITEM_FLAG_LABELS = {
  too_easy: 'Too easy',
  too_hard: 'Too hard',
  low_discrimination: 'Barely separates candidates',
  negative_discrimination: 'Check the answer key',
  often_skipped: 'Often skipped',
} as const;
