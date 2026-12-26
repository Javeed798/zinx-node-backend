/**
 * The one definition of each team and process metric, returned with the numbers so every chart
 * can say how it was calculated. Keep in step with `metrics.ts` and the queries.
 */
export type MetricDefinition = { label: string; unit: 'days' | 'hours' | 'minutes' | 'percent' | 'count' | 'ratio' | 'coefficient'; definition: string };

export const METRIC_DEFINITIONS = {
  timeToFill: {
    label: 'Time to fill',
    unit: 'days',
    definition:
      'Days from the job first going live to the moment its last vacancy was filled (offer accepted, or hired if there was no offer). Only jobs filled within the selected dates count; the recruiter filter does not apply (filling a job is a job-level fact).',
  },
  openVacancies: { label: 'Open vacancies', unit: 'count', definition: 'Seats on published jobs not yet filled by an accepted offer or a hire.' },
  interviewCompletion: {
    label: 'Interview completion',
    unit: 'percent',
    definition: 'Interviews held, of those that were due in the selected dates (held, no-shows and cancellations). Interviews still to come are left out.',
  },
  noShowRate: { label: 'No-show rate', unit: 'percent', definition: 'Interviews marked no-show, of those that were due in the selected dates.' },
  withdrawRate: {
    label: 'Drop-off',
    unit: 'percent',
    definition: 'Candidates who withdrew while at a stage, of those who reached that stage. Applications are counted by the date they applied.',
  },
  rejectRate: { label: 'Rejected at stage', unit: 'percent', definition: 'Candidates rejected while at a stage, of those who reached that stage.' },
  assessmentAbandon: {
    label: 'Assessments not completed',
    unit: 'percent',
    definition: 'Assessment invitations that expired or were never submitted, of those sent in the selected dates (cancelled invitations excluded).',
  },
  offerDecline: { label: 'Offers declined', unit: 'percent', definition: 'Offers declined or left to expire, of offers candidates responded to or let expire.' },
  interviewHours: { label: 'Interview hours', unit: 'hours', definition: 'Scheduled length of the interviews the person sat on that were held in the selected dates.' },
  feedbackTurnaround: {
    label: 'Feedback turnaround',
    unit: 'hours',
    definition: 'Average hours from the end of an interview to the interviewer submitting their scorecard.',
  },
  feedbackOverdue: {
    label: 'Overdue scorecards',
    unit: 'count',
    definition: 'Held interviews with no submitted scorecard from this person after the workspace feedback deadline.',
  },
  alignment: {
    label: 'Recommendation alignment',
    unit: 'percent',
    definition:
      'Share of the person’s hire / strong hire and reject recommendations that matched the final decision (hired or rejected). Holds and undecided candidates are left out; shown from 5 decided candidates. A calibration aid, not a performance score.',
  },
  approvalTurnaround: {
    label: 'Offer approval turnaround',
    unit: 'hours',
    definition: 'Average hours from an offer being submitted for approval to this person approving or rejecting it.',
  },
} as const satisfies Record<string, MetricDefinition>;

export type MetricId = keyof typeof METRIC_DEFINITIONS;
