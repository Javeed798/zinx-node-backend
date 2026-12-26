import { randomUUID } from 'node:crypto';

import type {
  AddStakeholderBody,
  CreateGoalBody,
  LeaderboardQuery,
  UpdateStakeholderBody,
  CreateSequenceBody,
  EnrollmentActionBody,
  EnrollmentListQuery,
  EnrollSequenceBody,
  ForecastQuery,
  GoalListQuery,
  SalesScopeQuery,
  UpdateGoalBody,
  UpdateSequenceBody,
} from '../dtos/crm-sales.schema.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { CrmActivityRepository } from '../repositories/crm-journey.repository.js';
import {
  CrmGoalRepository,
  CrmSalesInsightRepository,
  CrmSequenceRepository,
  CrmStakeholderRepository,
  type DealSignalRow,
} from '../repositories/crm-sales.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import { scoreDeal, scoreLead, type DealHealth } from './crm-sales-scoring.js';

type Range = { start: string; end: string; label: string };

export type WorkItem = {
  id: string;
  type: 'sequence_step' | 'activity' | 'lead' | 'deal';
  priority: 'high' | 'medium' | 'low';
  rank: number;
  title: string;
  subtitle: string | null;
  reason: string;
  actionKind: string;
  dueAt: string | null;
  ownerName: string | null;
  entity: { kind: 'lead' | 'deal' | 'contact'; id: string } | null;
  enrollmentId?: string;
  activityId?: string;
  sequenceName?: string;
  stepLabel?: string;
  amount?: string;
  score?: number;
};

const STEP_ACTIVITY_KIND: Record<string, 'task' | 'call' | 'meeting' | 'email'> = {
  email: 'email',
  call: 'call',
  meeting: 'meeting',
  task: 'task',
  linkedin: 'task',
};

function isoDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function monthRange(base: Date, offset = 0): Range {
  const start = new Date(base.getFullYear(), base.getMonth() + offset, 1);
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 0);
  return {
    start: isoDay(start),
    end: isoDay(end),
    label: start.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
  };
}

function quarterRange(base: Date, offset = 0): Range {
  const q = Math.floor(base.getMonth() / 3) + offset;
  const start = new Date(base.getFullYear(), q * 3, 1);
  const end = new Date(start.getFullYear(), start.getMonth() + 3, 0);
  return {
    start: isoDay(start),
    end: isoDay(end),
    label: `Q${Math.floor(start.getMonth() / 3) + 1} ${start.getFullYear()}`,
  };
}

function endOfToday(now = new Date()): string {
  const d = new Date(now);
  d.setHours(23, 59, 59, 999);
  return d.toISOString();
}

function addDays(days: number, from = new Date()): string {
  return new Date(from.getTime() + days * 86_400_000).toISOString();
}

function rankPriority(rank: number): WorkItem['priority'] {
  return rank >= 80 ? 'high' : rank >= 60 ? 'medium' : 'low';
}

/** Sales hub (Dynamics-style): work list, insights, forecasting, sequences and goals. */
export class CrmSalesService {
  private readonly sequences = new CrmSequenceRepository();
  private readonly goals = new CrmGoalRepository();
  private readonly insights = new CrmSalesInsightRepository();
  private readonly activities = new CrmActivityRepository();
  private readonly projects = new ProjectRepository();
  private readonly stakeholders = new CrmStakeholderRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async hub(actor: Actor, workspaceId: string, query: SalesScopeQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const owner = query.scope === 'mine' ? actor.userId : null;
      const now = new Date();
      const month = monthRange(now);
      const lastMonth = monthRange(now, -1);
      const quarter = quarterRange(now);
      const trailing90 = { start: isoDay(new Date(now.getTime() - 90 * 86_400_000)), end: isoDay(now) };

      const [thisMonth, prevMonth, closed90, forecast, monthQuota, quarterQuota, activityMix, dealRows, leadRows] =
        await Promise.all([
          this.insights.wonLost(tx, workspaceId, owner, month),
          this.insights.wonLost(tx, workspaceId, owner, lastMonth),
          this.insights.wonLost(tx, workspaceId, owner, trailing90),
          this.insights.forecastBuckets(tx, workspaceId, owner, quarter),
          this.quotaFor(tx, workspaceId, month, owner),
          this.quotaFor(tx, workspaceId, quarter, owner),
          this.insights.activityMix(tx, workspaceId, owner, 7),
          this.insights.openDealSignals(tx, workspaceId, { ownerUserId: owner }, 300),
          this.insights.leadSignals(tx, workspaceId, { ownerUserId: owner, activeOnly: true }, 200),
        ]);

      const scoredDeals = dealRows.map((deal) => ({ deal, health: scoreDeal(deal, now) }));
      const atRisk = scoredDeals
        .filter((d) => d.health.grade !== 'healthy')
        .sort((a, b) => Number(b.deal.amount) - Number(a.deal.amount))
        .slice(0, 6)
        .map(({ deal, health }) => this.dealCard(deal, health));
      const healthMix = {
        healthy: scoredDeals.filter((d) => d.health.grade === 'healthy').length,
        atRisk: scoredDeals.filter((d) => d.health.grade === 'at_risk').length,
        critical: scoredDeals.filter((d) => d.health.grade === 'critical').length,
      };
      const hotLeads = leadRows
        .map((lead) => ({ lead, score: scoreLead(lead, now) }))
        .sort((a, b) => b.score.score - a.score.score)
        .slice(0, 5)
        .map(({ lead, score }) => ({
          id: lead.id,
          name: `${lead.firstName} ${lead.lastName}`.trim(),
          companyName: lead.companyName,
          jobTitle: lead.jobTitle,
          status: lead.status,
          score: score.score,
          grade: score.grade,
          nextBestAction: score.nextBestAction,
        }));

      const work = await this.buildWorklist(tx, workspaceId, owner, now, { deals: scoredDeals, leads: leadRows });
      const decided = closed90.wonCount + closed90.lostCount;

      return {
        scope: query.scope,
        periods: { month, quarter },
        kpis: {
          wonThisMonth: thisMonth.wonValue,
          wonThisMonthCount: thisMonth.wonCount,
          wonLastMonth: prevMonth.wonValue,
          monthQuota,
          quarterQuota,
          quarterWon: forecast.won,
          openPipeline: scoredDeals.reduce((sum, d) => sum + Number(d.deal.amount), 0),
          openDeals: scoredDeals.length,
          winRate: decided === 0 ? null : Math.round((closed90.wonCount / decided) * 1000) / 10,
          avgDealSize: closed90.wonCount === 0 ? null : Math.round(closed90.wonValue / closed90.wonCount),
          avgCycleDays: closed90.wonCount === 0 ? null : closed90.avgCycleDays,
        },
        forecast: {
          ...forecast,
          quota: quarterQuota,
          commitTotal: forecast.won + forecast.commit,
          bestCaseTotal: forecast.won + forecast.commit + forecast.bestCase,
        },
        healthMix,
        atRisk,
        hotLeads,
        activityMix,
        worklist: {
          total: work.length,
          high: work.filter((w) => w.priority === 'high').length,
          byType: {
            sequence_step: work.filter((w) => w.type === 'sequence_step').length,
            activity: work.filter((w) => w.type === 'activity').length,
            lead: work.filter((w) => w.type === 'lead').length,
            deal: work.filter((w) => w.type === 'deal').length,
          },
          top: work.slice(0, 6),
        },
      };
    });
  }

  async worklist(actor: Actor, workspaceId: string, query: SalesScopeQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const owner = query.scope === 'mine' ? actor.userId : null;
      const now = new Date();
      const [dealRows, leadRows] = await Promise.all([
        this.insights.openDealSignals(tx, workspaceId, { ownerUserId: owner }, 300),
        this.insights.leadSignals(tx, workspaceId, { ownerUserId: owner, activeOnly: true }, 200),
      ]);
      const deals = dealRows.map((deal) => ({ deal, health: scoreDeal(deal, now) }));
      const items = await this.buildWorklist(tx, workspaceId, owner, now, { deals, leads: leadRows });
      return { items, generatedAt: now.toISOString() };
    });
  }

  async dealInsights(actor: Actor, workspaceId: string, dealId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.insights.openDealSignals(tx, workspaceId, { dealId, includeClosed: true }, 1);
      const deal = rows[0];
      if (!deal) throw new NotFoundError('Deal', dealId);
      const enrollments = await this.sequences.listEnrollments(tx, workspaceId, { status: 'active' }, 200);
      return {
        dealId,
        ...scoreDeal(deal),
        forecastCategory: deal.forecastCategory,
        lastActivityAt: deal.lastActivityAt,
        openActivities: deal.openActivities,
        closeDatePushes: deal.closeDatePushes,
        stakeholders: deal.stakeholders,
        activeSequence: enrollments.find((e) => e.dealId === dealId) ?? null,
      };
    });
  }

  async leadInsights(actor: Actor, workspaceId: string, leadId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.insights.leadSignals(tx, workspaceId, { leadId }, 1);
      const lead = rows[0];
      if (!lead) throw new NotFoundError('Lead', leadId);
      const enrollments = await this.sequences.listEnrollments(tx, workspaceId, { status: 'active' }, 200);
      return {
        leadId,
        storedScore: lead.score,
        ...scoreLead(lead),
        activeSequence: enrollments.find((e) => e.leadId === leadId) ?? null,
      };
    });
  }

  async rescoreLeads(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const leads = await this.insights.leadSignals(tx, workspaceId, { activeOnly: true }, 5000);
      const now = new Date();
      const scores = leads.map((lead) => ({ id: lead.id, score: scoreLead(lead, now).score }));
      await this.insights.updateLeadScores(tx, workspaceId, scores);
      const grades = scores.reduce(
        (acc, s) => {
          if (s.score >= 70) acc.hot += 1;
          else if (s.score >= 40) acc.warm += 1;
          else acc.cold += 1;
          return acc;
        },
        { hot: 0, warm: 0, cold: 0 },
      );
      return { scored: scores.length, ...grades };
    });
  }

  async forecast(actor: Actor, workspaceId: string, query: ForecastQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const owner = query.scope === 'mine' ? actor.userId : null;
      const now = new Date();
      const ranges = [0, 1, 2].map((offset) =>
        query.period === 'month' ? monthRange(now, offset) : quarterRange(now, offset),
      );
      const current = ranges[0]!;

      const periods = await Promise.all(
        ranges.map(async (range) => {
          const [buckets, quota] = await Promise.all([
            this.insights.forecastBuckets(tx, workspaceId, owner, range),
            this.quotaFor(tx, workspaceId, range, owner),
          ]);
          return { ...range, ...buckets, quota, ...this.rollup(buckets) };
        }),
      );

      const ownerRows = owner
        ? [{ ownerUserId: actor.userId, ownerName: null as string | null }]
        : await this.insights.forecastOwners(tx, workspaceId, current);
      const owners = await Promise.all(
        ownerRows.map(async (row) => {
          const [buckets, quota] = await Promise.all([
            this.insights.forecastBuckets(tx, workspaceId, row.ownerUserId, current),
            row.ownerUserId ? this.goals.revenueTargetFor(tx, workspaceId, current, row.ownerUserId) : Promise.resolve(0),
          ]);
          return { ownerUserId: row.ownerUserId, ownerName: row.ownerName || 'Unassigned', quota, ...buckets, ...this.rollup(buckets) };
        }),
      );

      const [deals, undated] = await Promise.all([
        this.insights.forecastDeals(tx, workspaceId, owner, current),
        this.insights.undatedOpenDeals(tx, workspaceId, owner),
      ]);

      return {
        period: query.period,
        scope: query.scope,
        periods,
        owners: owners.sort((a, b) => b.bestCaseTotal - a.bestCaseTotal),
        deals,
        undatedOpenDeals: undated,
      };
    });
  }

  async listSequences(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const items = await this.sequences.list(tx, workspaceId);
      return { items };
    });
  }

  async getSequence(actor: Actor, workspaceId: string, sequenceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.loadSequence(tx, workspaceId, sequenceId);
    });
  }

  async createSequence(actor: Actor, workspaceId: string, body: CreateSequenceBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.sequences.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        description: body.description ?? null,
        target: body.target,
        createdBy: actor.userId,
      });
      await this.sequences.replaceSteps(tx, id, this.stepRows(body.steps));
    });
    return this.getSequence(actor, workspaceId, id);
  }

  async updateSequence(actor: Actor, workspaceId: string, sequenceId: string, body: UpdateSequenceBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.sequences.find(tx, workspaceId, sequenceId);
      if (!existing) throw new NotFoundError('Sequence', sequenceId);
      if (body.steps && existing.activeEnrollments > 0) {
        const current = await this.sequences.steps(tx, sequenceId);
        if (body.steps.length < current.length) {
          throw new ConflictError(
            'SEQUENCE_IN_USE',
            'Steps cannot be removed while records are enrolled. Pause the sequence or add steps instead.',
          );
        }
      }
      await this.sequences.update(tx, workspaceId, sequenceId, {
        name: body.name,
        description: body.description,
        status: body.status,
      });
      if (body.steps) await this.sequences.replaceSteps(tx, sequenceId, this.stepRows(body.steps));
    });
    return this.getSequence(actor, workspaceId, sequenceId);
  }

  async deleteSequence(actor: Actor, workspaceId: string, sequenceId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.sequences.find(tx, workspaceId, sequenceId))) throw new NotFoundError('Sequence', sequenceId);
      await this.sequences.softDelete(tx, workspaceId, sequenceId);
    });
  }

  async enroll(actor: Actor, workspaceId: string, sequenceId: string, body: EnrollSequenceBody) {
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const sequence = await this.sequences.find(tx, workspaceId, sequenceId);
      if (!sequence) throw new NotFoundError('Sequence', sequenceId);
      if (sequence.status !== 'active') throw new ConflictError('SEQUENCE_PAUSED', 'Resume the sequence before enrolling records.');
      const steps = await this.sequences.steps(tx, sequenceId);
      const first = steps[0];
      if (!first) throw new ConflictError('SEQUENCE_EMPTY', 'Add at least one step first.');

      const targets = [
        ...body.leadIds.map((id) => ({ leadId: id })),
        ...body.contactIds.map((id) => ({ contactId: id })),
        ...body.dealIds.map((id) => ({ dealId: id })),
      ];
      let enrolled = 0;
      let skipped = 0;
      for (const target of targets) {
        if (!(await this.targetExists(tx, workspaceId, target))) {
          skipped += 1;
          continue;
        }
        if (await this.sequences.activeEnrollmentExists(tx, sequenceId, target)) {
          skipped += 1;
          continue;
        }
        await this.sequences.insertEnrollment(tx, {
          id: randomUUID(),
          workspaceId,
          sequenceId,
          ...target,
          ownerUserId: body.ownerUserId ?? actor.userId,
          nextDueAt: addDays(first.delayDays),
        });
        enrolled += 1;
      }
      return { enrolled, skipped };
    });
  }

  async listEnrollments(actor: Actor, workspaceId: string, query: EnrollmentListQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const items = await this.sequences.listEnrollments(
        tx,
        workspaceId,
        { sequenceId: query.sequenceId, status: query.status },
        500,
      );
      return { items };
    });
  }

  async actOnEnrollment(actor: Actor, workspaceId: string, enrollmentId: string, body: EnrollmentActionBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const enrollment = await this.sequences.findEnrollment(tx, workspaceId, enrollmentId);
      if (!enrollment) throw new NotFoundError('Enrollment', enrollmentId);
      if (enrollment.status !== 'active') throw new ConflictError('ENROLLMENT_CLOSED', 'This enrollment is no longer active.');

      if (body.action === 'exit') {
        await this.sequences.advanceEnrollment(tx, workspaceId, enrollmentId, {
          currentStep: enrollment.currentStep,
          nextDueAt: null,
          status: 'exited',
        });
        return;
      }

      const steps = await this.sequences.steps(tx, enrollment.sequenceId);
      const step = steps[enrollment.currentStep];
      if (body.action === 'complete' && step) {
        const kind = STEP_ACTIVITY_KIND[step.kind] ?? 'task';
        const now = new Date().toISOString();
        const activityId = randomUUID();
        await this.activities.insert(tx, {
          id: activityId,
          workspaceId,
          kind,
          title: `${enrollment.sequenceName}: ${step.title}`,
          description: body.note?.trim() || step.instructions || null,
          status: 'done',
          ownerUserId: actor.userId,
          leadId: enrollment.leadId,
          contactId: enrollment.contactId,
          dealId: enrollment.dealId,
        });
        await this.activities.update(tx, workspaceId, activityId, { completedAt: now });
        if (enrollment.leadId && (kind === 'call' || kind === 'email' || kind === 'meeting')) {
          await this.insights.touchLeadContacted(tx, workspaceId, enrollment.leadId);
        }
      }

      const nextIndex = enrollment.currentStep + 1;
      const next = steps[nextIndex];
      await this.sequences.advanceEnrollment(tx, workspaceId, enrollmentId, {
        currentStep: next ? nextIndex : enrollment.currentStep,
        nextDueAt: next ? addDays(next.delayDays) : null,
        status: next ? 'active' : 'completed',
      });
    });
    return this.sql.read((tx) => this.sequences.findEnrollment(tx, workspaceId, enrollmentId));
  }

  async listGoals(actor: Actor, workspaceId: string, query: GoalListQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const items = await this.goals.list(tx, workspaceId, query.period === 'current');
      return {
        items: items.map((g) => {
          const target = Number(g.target);
          const actual = Number(g.actual);
          return { ...g, progress: target > 0 ? Math.round((actual / target) * 1000) / 10 : 0 };
        }),
      };
    });
  }

  async createGoal(actor: Actor, workspaceId: string, body: CreateGoalBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.goals.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        ownerUserId: body.ownerUserId ?? null,
        metric: body.metric,
        periodStart: body.periodStart,
        periodEnd: body.periodEnd,
        target: body.target,
        createdBy: actor.userId,
      });
    });
    return this.sql.read((tx) => this.goals.find(tx, workspaceId, id));
  }

  async updateGoal(actor: Actor, workspaceId: string, goalId: string, body: UpdateGoalBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.goals.find(tx, workspaceId, goalId);
      if (!existing) throw new NotFoundError('Goal', goalId);
      const start = body.periodStart ?? existing.periodStart;
      const end = body.periodEnd ?? existing.periodEnd;
      if (end < start) throw new ConflictError('INVALID_PERIOD', 'Period end must be on or after start.');
      await this.goals.update(tx, workspaceId, goalId, body);
    });
    return this.sql.read((tx) => this.goals.find(tx, workspaceId, goalId));
  }

  async deleteGoal(actor: Actor, workspaceId: string, goalId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.goals.find(tx, workspaceId, goalId))) throw new NotFoundError('Goal', goalId);
      await this.goals.softDelete(tx, workspaceId, goalId);
    });
  }

  async leaderboard(actor: Actor, workspaceId: string, query: LeaderboardQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const now = new Date();
      const range: Range =
        query.period === 'month'
          ? monthRange(now)
          : query.period === 'quarter'
            ? quarterRange(now)
            : { start: `${now.getFullYear()}-01-01`, end: `${now.getFullYear()}-12-31`, label: String(now.getFullYear()) };
      const rows = await this.insights.leaderboard(tx, workspaceId, range);
      const reps = rows
        .map((r) => {
          const won = Number(r.wonRevenue);
          const quota = Number(r.quota);
          const closed = r.wonDeals + r.lostDeals;
          return {
            userId: r.userId,
            name: r.name || r.email,
            wonRevenue: won,
            wonDeals: r.wonDeals,
            lostDeals: r.lostDeals,
            winRate: closed > 0 ? Math.round((r.wonDeals / closed) * 100) : null,
            avgDealSize: r.wonDeals > 0 ? Math.round(won / r.wonDeals) : null,
            avgCycleDays: r.avgCycleDays,
            openPipeline: Number(r.openPipeline),
            openDeals: r.openDeals,
            activities: r.activities,
            leadsConverted: r.leadsConverted,
            quota: Math.round(quota),
            attainment: quota > 0 ? Math.round((won / quota) * 1000) / 10 : null,
          };
        })
        .sort((a, b) => b.wonRevenue - a.wonRevenue || b.wonDeals - a.wonDeals || b.activities - a.activities)
        .map((r, index) => ({ ...r, rank: index + 1, isMe: r.userId === actor.userId }));
      const totals = reps.reduce(
        (acc, r) => ({
          wonRevenue: acc.wonRevenue + r.wonRevenue,
          wonDeals: acc.wonDeals + r.wonDeals,
          activities: acc.activities + r.activities,
          openPipeline: acc.openPipeline + r.openPipeline,
        }),
        { wonRevenue: 0, wonDeals: 0, activities: 0, openPipeline: 0 },
      );
      return { period: query.period, range, reps, totals };
    });
  }

  async listStakeholders(actor: Actor, workspaceId: string, dealId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const deal = await this.stakeholders.dealPrimaryContact(tx, workspaceId, dealId);
      if (!deal) throw new NotFoundError('Deal', dealId);
      const items = await this.stakeholders.list(tx, workspaceId, dealId);
      const has = (roles: string[]) => items.some((s) => roles.includes(s.role) && s.sentiment !== 'negative');
      const gaps: string[] = [];
      if (!has(['decision_maker', 'economic_buyer'])) gaps.push('No decision maker or economic buyer mapped');
      if (!has(['champion'])) gaps.push('No champion identified');
      if (items.length < 3) gaps.push('Fewer than three stakeholders — deal is thinly threaded');
      return { items, primaryContactId: deal.contactId, gaps };
    });
  }

  async addStakeholder(actor: Actor, workspaceId: string, dealId: string, body: AddStakeholderBody) {
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.stakeholders.dealPrimaryContact(tx, workspaceId, dealId))) throw new NotFoundError('Deal', dealId);
      if (!(await this.stakeholders.contactInWorkspace(tx, workspaceId, body.contactId))) {
        throw new NotFoundError('Contact', body.contactId);
      }
      const id = await this.stakeholders.upsert(tx, {
        id: randomUUID(),
        workspaceId,
        dealId,
        contactId: body.contactId,
        role: body.role,
        sentiment: body.sentiment,
        notes: body.notes ?? null,
        createdBy: actor.userId,
      });
      return { id };
    });
  }

  async updateStakeholder(actor: Actor, workspaceId: string, stakeholderId: string, body: UpdateStakeholderBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.stakeholders.update(tx, workspaceId, stakeholderId, body))) {
        throw new NotFoundError('Stakeholder', stakeholderId);
      }
    });
  }

  async removeStakeholder(actor: Actor, workspaceId: string, stakeholderId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.stakeholders.remove(tx, workspaceId, stakeholderId))) {
        throw new NotFoundError('Stakeholder', stakeholderId);
      }
    });
  }

  private async buildWorklist(
    tx: SqlExecutor,
    workspaceId: string,
    owner: string | null,
    now: Date,
    data: { deals: { deal: DealSignalRow; health: DealHealth }[]; leads: Awaited<ReturnType<CrmSalesInsightRepository['leadSignals']>> },
  ): Promise<WorkItem[]> {
    const todayEnd = endOfToday(now);
    const [steps, activities] = await Promise.all([
      this.sequences.listEnrollments(tx, workspaceId, { ownerUserId: owner, dueBefore: todayEnd }, 100),
      this.insights.dueActivities(tx, workspaceId, owner, todayEnd, 100),
    ]);
    const items: WorkItem[] = [];

    for (const e of steps) {
      const overdue = e.nextDueAt !== null && new Date(e.nextDueAt) < new Date(now.getTime() - 86_400_000);
      const rank = overdue ? 90 : 82;
      items.push({
        id: `seq:${e.id}`,
        type: 'sequence_step',
        priority: rankPriority(rank),
        rank,
        title: e.stepTitle ?? 'Sequence step',
        subtitle: [e.targetName, e.targetSubtitle].filter(Boolean).join(' · ') || null,
        reason: overdue ? 'Sequence step overdue' : 'Sequence step due today',
        actionKind: e.stepKind ?? 'task',
        dueAt: e.nextDueAt,
        ownerName: e.ownerName,
        entity: e.leadId
          ? { kind: 'lead', id: e.leadId }
          : e.dealId
            ? { kind: 'deal', id: e.dealId }
            : e.contactId
              ? { kind: 'contact', id: e.contactId }
              : null,
        enrollmentId: e.id,
        sequenceName: e.sequenceName,
        stepLabel: `Step ${e.currentStep + 1} of ${e.stepCount}`,
      });
    }

    for (const a of activities) {
      const overdue = new Date(a.dueAt) < now;
      const rank = (overdue ? 86 : 76) + (a.priority === 'high' ? 5 : 0);
      items.push({
        id: `act:${a.id}`,
        type: 'activity',
        priority: rankPriority(rank),
        rank,
        title: a.title,
        subtitle: a.relatedName,
        reason: overdue ? 'Overdue activity' : 'Due today',
        actionKind: a.kind,
        dueAt: a.dueAt,
        ownerName: a.ownerName,
        entity: a.dealId
          ? { kind: 'deal', id: a.dealId }
          : a.leadId
            ? { kind: 'lead', id: a.leadId }
            : a.contactId
              ? { kind: 'contact', id: a.contactId }
              : null,
        activityId: a.id,
      });
    }

    const busyLeads = new Set(steps.map((s) => s.leadId).filter(Boolean));
    for (const lead of data.leads) {
      if (busyLeads.has(lead.id) || lead.openActivities > 0) continue;
      const s = scoreLead(lead, now);
      if (s.grade === 'cold') continue;
      const rank = s.grade === 'hot' ? 74 : 58;
      items.push({
        id: `lead:${lead.id}`,
        type: 'lead',
        priority: rankPriority(rank),
        rank: rank + s.score / 100,
        title: s.nextBestAction.title,
        subtitle: [`${lead.firstName} ${lead.lastName}`.trim(), lead.companyName].filter(Boolean).join(' · '),
        reason: `${s.grade === 'hot' ? 'Hot' : 'Warm'} lead (${s.score}) — ${s.nextBestAction.reason}`,
        actionKind: s.nextBestAction.kind,
        dueAt: null,
        ownerName: lead.ownerName,
        entity: { kind: 'lead', id: lead.id },
        score: s.score,
      });
    }

    for (const { deal, health } of data.deals) {
      if (health.grade === 'healthy') {
        const closeSoon =
          deal.expectedCloseDate !== null &&
          new Date(`${deal.expectedCloseDate}T00:00:00`).getTime() - now.getTime() <= 14 * 86_400_000;
        if (!closeSoon || deal.openActivities > 0) continue;
      }
      const rank = health.grade === 'critical' ? 78 : health.grade === 'at_risk' ? 66 : 62;
      items.push({
        id: `deal:${deal.id}`,
        type: 'deal',
        priority: rankPriority(rank),
        rank: rank + Math.min(4, Number(deal.amount) / 250_000),
        title: health.nextBestAction.title,
        subtitle: [deal.name, deal.companyName].filter(Boolean).join(' · '),
        reason: health.signals[0]?.impact !== undefined && health.signals[0].impact < 0
          ? `${health.signals[0].label} — ${health.signals[0].detail}`
          : health.nextBestAction.reason,
        actionKind: health.nextBestAction.kind,
        dueAt: deal.expectedCloseDate,
        ownerName: deal.ownerName,
        entity: { kind: 'deal', id: deal.id },
        amount: deal.amount,
        score: health.score,
      });
    }

    return items.sort((a, b) => b.rank - a.rank).slice(0, 150);
  }

  private dealCard(deal: DealSignalRow, health: DealHealth) {
    return {
      id: deal.id,
      name: deal.name,
      companyName: deal.companyName,
      amount: deal.amount,
      currency: deal.currency,
      stageName: deal.stageName,
      expectedCloseDate: deal.expectedCloseDate,
      ownerName: deal.ownerName,
      score: health.score,
      grade: health.grade,
      topSignal: health.signals[0] ?? null,
      nextBestAction: health.nextBestAction,
    };
  }

  private rollup(b: { won: number; commit: number; bestCase: number; pipeline: number }) {
    return {
      commitTotal: b.won + b.commit,
      bestCaseTotal: b.won + b.commit + b.bestCase,
      pipelineTotal: b.won + b.commit + b.bestCase + b.pipeline,
    };
  }

  private async quotaFor(tx: SqlExecutor, workspaceId: string, range: Range, owner: string | null) {
    if (owner) return this.goals.revenueTargetFor(tx, workspaceId, range, owner);
    const team = await this.goals.revenueTargetFor(tx, workspaceId, range, null);
    return team > 0 ? team : this.goals.revenueTargetFor(tx, workspaceId, range, 'individuals');
  }

  private stepRows(steps: CreateSequenceBody['steps']) {
    return steps.map((s) => ({
      id: randomUUID(),
      kind: s.kind,
      title: s.title,
      instructions: s.instructions ?? null,
      delayDays: s.delayDays,
    }));
  }

  private async loadSequence(tx: SqlExecutor, workspaceId: string, sequenceId: string) {
    const sequence = await this.sequences.find(tx, workspaceId, sequenceId);
    if (!sequence) throw new NotFoundError('Sequence', sequenceId);
    const steps = await this.sequences.steps(tx, sequenceId);
    return { ...sequence, steps };
  }

  private async targetExists(
    tx: SqlExecutor,
    workspaceId: string,
    target: { leadId?: string; contactId?: string; dealId?: string },
  ): Promise<boolean> {
    const [table, id] = target.leadId
      ? ['crm_leads', target.leadId]
      : target.contactId
        ? ['crm_contacts', target.contactId]
        : ['crm_deals', target.dealId!];
    const rows = await tx.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${table} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL) AS found`,
      [workspaceId, id],
    );
    return rows[0]?.found === true;
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}
