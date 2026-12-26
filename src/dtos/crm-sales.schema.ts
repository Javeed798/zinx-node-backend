import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const salesScopeQuerySchema = z.object({
  scope: z.enum(['mine', 'all']).default('mine'),
});
export type SalesScopeQuery = z.output<typeof salesScopeQuerySchema>;

export const forecastQuerySchema = z.object({
  scope: z.enum(['mine', 'all']).default('all'),
  period: z.enum(['month', 'quarter']).default('quarter'),
});
export type ForecastQuery = z.output<typeof forecastQuerySchema>;

const sequenceStepSchema = z.object({
  kind: z.enum(['email', 'call', 'task', 'meeting', 'linkedin']),
  title: z.string().trim().min(1).max(200),
  instructions: z.string().trim().max(4000).optional().nullable(),
  delayDays: z.number().int().min(0).max(90).default(0),
});

export const createSequenceBodySchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).optional().nullable(),
  target: z.enum(['lead', 'contact', 'deal']).default('lead'),
  steps: z.array(sequenceStepSchema).min(1).max(25),
});
export type CreateSequenceBody = z.output<typeof createSequenceBodySchema>;

export const updateSequenceBodySchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(2000).optional().nullable(),
  status: z.enum(['active', 'paused']).optional(),
  steps: z.array(sequenceStepSchema).min(1).max(25).optional(),
});
export type UpdateSequenceBody = z.output<typeof updateSequenceBodySchema>;

export const enrollSequenceBodySchema = z
  .object({
    leadIds: z.array(z.string().uuid()).max(200).default([]),
    contactIds: z.array(z.string().uuid()).max(200).default([]),
    dealIds: z.array(z.string().uuid()).max(200).default([]),
    ownerUserId: z.string().uuid().optional().nullable(),
  })
  .refine((b) => b.leadIds.length + b.contactIds.length + b.dealIds.length > 0, {
    message: 'Pick at least one record to enroll',
  });
export type EnrollSequenceBody = z.output<typeof enrollSequenceBodySchema>;

export const enrollmentActionBodySchema = z.object({
  action: z.enum(['complete', 'skip', 'exit']),
  note: z.string().trim().max(4000).optional().nullable(),
});
export type EnrollmentActionBody = z.output<typeof enrollmentActionBodySchema>;

export const enrollmentListQuerySchema = z.object({
  sequenceId: z.string().uuid().optional(),
  status: z.enum(['active', 'completed', 'exited']).optional(),
});
export type EnrollmentListQuery = z.output<typeof enrollmentListQuerySchema>;

export const createGoalBodySchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    ownerUserId: z.string().uuid().optional().nullable(),
    metric: z.enum(['revenue', 'deals_won', 'activities', 'leads_converted']).default('revenue'),
    periodStart: isoDate,
    periodEnd: isoDate,
    target: z.number().positive(),
  })
  .refine((b) => b.periodEnd >= b.periodStart, { message: 'Period end must be on or after start', path: ['periodEnd'] });
export type CreateGoalBody = z.output<typeof createGoalBodySchema>;

export const updateGoalBodySchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  target: z.number().positive().optional(),
  periodStart: isoDate.optional(),
  periodEnd: isoDate.optional(),
});
export type UpdateGoalBody = z.output<typeof updateGoalBodySchema>;

export const leaderboardQuerySchema = z.object({
  period: z.enum(['month', 'quarter', 'year']).default('quarter'),
});
export type LeaderboardQuery = z.output<typeof leaderboardQuerySchema>;

const stakeholderRole = z.enum(['decision_maker', 'economic_buyer', 'champion', 'influencer', 'user', 'blocker']);
const stakeholderSentiment = z.enum(['positive', 'neutral', 'negative']);

export const addStakeholderBodySchema = z.object({
  contactId: z.string().uuid(),
  role: stakeholderRole.default('influencer'),
  sentiment: stakeholderSentiment.default('neutral'),
  notes: z.string().trim().max(2000).optional().nullable(),
});
export type AddStakeholderBody = z.output<typeof addStakeholderBodySchema>;

export const updateStakeholderBodySchema = z.object({
  role: stakeholderRole.optional(),
  sentiment: stakeholderSentiment.optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
});
export type UpdateStakeholderBody = z.output<typeof updateStakeholderBodySchema>;

export const goalListQuerySchema = z.object({
  period: z.enum(['current', 'all']).default('current'),
});
export type GoalListQuery = z.output<typeof goalListQuerySchema>;
