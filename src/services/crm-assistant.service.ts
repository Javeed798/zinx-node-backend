import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { CrmSalesInsightRepository, type DealSignalRow, type LeadSignalRow } from '../repositories/crm-sales.repository.js';
import type { Actor } from '../types/actor.js';
import { scoreDeal, scoreLead, type DealHealth, type LeadScore } from './crm-sales-scoring.js';

export const assistantAskBody = z.object({
  question: z.string().trim().min(3).max(500),
});

export const assistantSummaryBody = z.object({
  target: z.enum(['pipeline', 'lead', 'deal']),
  id: z.string().uuid().optional(),
});

type Citation = { kind: 'lead' | 'deal' | 'activity'; id: string; label: string };

type ScoredLead = { lead: LeadSignalRow; score: LeadScore };
type ScoredDeal = { deal: DealSignalRow; health: DealHealth };

function money(amount: string | number, currency = 'USD') {
  const value = Number(amount);
  const safe = Number.isFinite(value) ? value : 0;
  return `${currency} ${safe.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function leadName(lead: LeadSignalRow) {
  return `${lead.firstName} ${lead.lastName}`.trim();
}

function monthBounds(now: Date) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

export class CrmAssistantService {
  private readonly insights = new CrmSalesInsightRepository();
  private readonly projects = new ProjectRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async desk(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const snapshot = await this.snapshot(tx, workspaceId);
      const recent = await tx.query<{ id: string; question: string; answer: string; intent: string; createdAt: string }>(
        `SELECT id, question, answer, intent, created_at AS "createdAt"
           FROM crm_assistant_asks
          WHERE workspace_id = $1
          ORDER BY created_at DESC
          LIMIT 8`,
        [workspaceId],
      );
      return {
        generatedAt: snapshot.now.toISOString(),
        pipeline: snapshot.pipeline,
        hotLeads: snapshot.leads.slice(0, 6).map((row) => this.leadCard(row)),
        atRiskDeals: snapshot.deals
          .filter((row) => row.health.grade !== 'healthy')
          .slice(0, 6)
          .map((row) => this.dealCard(row)),
        recent,
      };
    });
  }

  async summarize(actor: Actor, workspaceId: string, body: z.infer<typeof assistantSummaryBody>) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (body.target === 'pipeline') {
        const snapshot = await this.snapshot(tx, workspaceId);
        return { target: 'pipeline', title: 'Pipeline summary', summary: this.pipelineSummary(snapshot), citations: this.pipelineCitations(snapshot) };
      }
      if (!body.id) throw new NotFoundError(body.target === 'lead' ? 'Lead' : 'Deal');
      if (body.target === 'lead') {
        const rows = await this.insights.leadSignals(tx, workspaceId, { leadId: body.id }, 1);
        const lead = rows[0];
        if (!lead) throw new NotFoundError('Lead', body.id);
        const score = scoreLead(lead);
        return {
          target: 'lead',
          id: lead.id,
          title: leadName(lead),
          summary: this.leadSummary(lead, score),
          score: score.score,
          grade: score.grade,
          citations: [{ kind: 'lead' as const, id: lead.id, label: leadName(lead) }],
        };
      }
      const rows = await this.insights.openDealSignals(tx, workspaceId, { dealId: body.id, includeClosed: true }, 1);
      const deal = rows[0];
      if (!deal) throw new NotFoundError('Deal', body.id);
      const health = scoreDeal(deal);
      return {
        target: 'deal',
        id: deal.id,
        title: deal.name,
        summary: this.dealSummary(deal, health),
        score: health.score,
        grade: health.grade,
        citations: [{ kind: 'deal' as const, id: deal.id, label: deal.name }],
      };
    });
  }

  async ask(actor: Actor, workspaceId: string, body: z.infer<typeof assistantAskBody>) {
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const snapshot = await this.snapshot(tx, workspaceId);
      const answered = await this.answer(tx, workspaceId, body.question, snapshot);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO crm_assistant_asks (id, workspace_id, user_id, question, intent, answer, citations)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        [id, workspaceId, actor.userId, body.question, answered.intent, answered.answer, JSON.stringify(answered.citations)],
      );
      return { id, question: body.question, ...answered };
    });
  }

  private async snapshot(tx: SqlExecutor, workspaceId: string) {
    const now = new Date();
    const [dealRows, leadRows] = await Promise.all([
      this.insights.openDealSignals(tx, workspaceId, {}, 300),
      this.insights.leadSignals(tx, workspaceId, { activeOnly: true }, 200),
    ]);
    const deals = dealRows.map((deal) => ({ deal, health: scoreDeal(deal, now) })).sort((a, b) => Number(b.deal.amount) - Number(a.deal.amount));
    const leads = leadRows.map((lead) => ({ lead, score: scoreLead(lead, now) })).sort((a, b) => b.score.score - a.score.score);
    const openValue = deals.reduce((sum, row) => sum + Number(row.deal.amount || 0), 0);
    const weighted = deals.reduce((sum, row) => sum + Number(row.deal.amount || 0) * (row.deal.probability / 100), 0);
    const currency = deals[0]?.deal.currency ?? 'USD';
    return {
      now,
      deals,
      leads,
      pipeline: {
        openDeals: deals.length,
        openValue,
        weightedValue: Math.round(weighted),
        currency,
        healthy: deals.filter((row) => row.health.grade === 'healthy').length,
        atRisk: deals.filter((row) => row.health.grade === 'at_risk').length,
        critical: deals.filter((row) => row.health.grade === 'critical').length,
        hotLeads: leads.filter((row) => row.score.grade === 'hot').length,
        warmLeads: leads.filter((row) => row.score.grade === 'warm').length,
        coldLeads: leads.filter((row) => row.score.grade === 'cold').length,
        activeLeads: leads.length,
      },
    };
  }

  private async answer(
    tx: SqlExecutor,
    workspaceId: string,
    question: string,
    snapshot: Awaited<ReturnType<CrmAssistantService['snapshot']>>,
  ): Promise<{ intent: string; answer: string; citations: Citation[] }> {
    const q = question.toLowerCase();
    const pipeline = snapshot.pipeline;

    if (/\b(summar(y|ise|ize)|overview|how are we doing)\b/.test(q) && !/\b(lead|deal)\b/.test(q)) {
      return { intent: 'pipeline_summary', answer: this.pipelineSummary(snapshot), citations: this.pipelineCitations(snapshot) };
    }

    if (/\b(hot|best|highest).{0,20}lead|\blead score|\bwhich leads\b/.test(q)) {
      const hot = snapshot.leads.filter((row) => row.score.grade === 'hot').slice(0, 5);
      const rows = hot.length > 0 ? hot : snapshot.leads.slice(0, 5);
      if (rows.length === 0) return { intent: 'hot_leads', answer: 'There are no active leads to score yet.', citations: [] };
      const lines = rows.map((row) => `${leadName(row.lead)} scores ${row.score.score} (${row.score.grade}). ${row.score.nextBestAction.title}.`);
      return {
        intent: 'hot_leads',
        answer: `${pipeline.hotLeads} hot, ${pipeline.warmLeads} warm, and ${pipeline.coldLeads} cold leads are active. ${lines.join(' ')}`,
        citations: rows.map((row) => ({ kind: 'lead', id: row.lead.id, label: leadName(row.lead) })),
      };
    }

    if (/\b(at risk|at-risk|critical|unhealthy|deal health|stalled)\b/.test(q)) {
      const risky = snapshot.deals.filter((row) => row.health.grade !== 'healthy').slice(0, 5);
      if (risky.length === 0) {
        return { intent: 'deal_health', answer: `All ${pipeline.openDeals} open deals currently score as healthy.`, citations: [] };
      }
      const lines = risky.map(
        (row) => `${row.deal.name} is ${row.health.grade.replace('_', ' ')} at ${row.health.score}. ${row.health.nextBestAction.title}.`,
      );
      return {
        intent: 'deal_health',
        answer: `${pipeline.atRisk} deals are at risk and ${pipeline.critical} are critical. ${lines.join(' ')}`,
        citations: risky.map((row) => ({ kind: 'deal', id: row.deal.id, label: row.deal.name })),
      };
    }

    if (/\b(clos(e|ing)|this month)\b/.test(q) && /\b(deal|pipeline|month)\b/.test(q)) {
      const { start, end } = monthBounds(snapshot.now);
      const closing = snapshot.deals.filter((row) => row.deal.expectedCloseDate && row.deal.expectedCloseDate >= start && row.deal.expectedCloseDate < end);
      const value = closing.reduce((sum, row) => sum + Number(row.deal.amount || 0), 0);
      if (closing.length === 0) {
        return { intent: 'closing_month', answer: 'No open deals have an expected close date in this month.', citations: [] };
      }
      const names = closing.slice(0, 5).map((row) => `${row.deal.name} (${money(row.deal.amount, row.deal.currency)}, ${row.deal.expectedCloseDate})`);
      return {
        intent: 'closing_month',
        answer: `${closing.length} open deals worth ${money(value, pipeline.currency)} are expected to close this month: ${names.join('; ')}.`,
        citations: closing.slice(0, 5).map((row) => ({ kind: 'deal', id: row.deal.id, label: row.deal.name })),
      };
    }

    if (/\b(won|lost|win rate)\b/.test(q)) {
      const { start, end } = monthBounds(snapshot.now);
      const rows = await tx.query<{ status: string; n: string; amount: string }>(
        `SELECT status, count(*)::text AS n, coalesce(sum(amount), 0)::text AS amount
           FROM crm_deals
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('won','lost')
            AND closed_at >= $2::date AND closed_at < $3::date
          GROUP BY status`,
        [workspaceId, start, end],
      );
      const won = rows.find((row) => row.status === 'won');
      const lost = rows.find((row) => row.status === 'lost');
      const wonCount = Number(won?.n ?? 0);
      const lostCount = Number(lost?.n ?? 0);
      const decided = wonCount + lostCount;
      const rate = decided === 0 ? null : Math.round((wonCount / decided) * 100);
      return {
        intent: 'won_lost',
        answer:
          decided === 0
            ? 'No deals were won or lost this month.'
            : `This month ${wonCount} deals were won for ${money(won?.amount ?? 0, pipeline.currency)} and ${lostCount} were lost. Win rate is ${rate}%.`,
        citations: [],
      };
    }

    if (/\b(overdue|past due|late follow)/.test(q)) {
      const rows = await tx.query<{ id: string; title: string; dueAt: string }>(
        `SELECT id, title, due_at AS "dueAt"
           FROM crm_activities
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open' AND due_at < now()
          ORDER BY due_at
          LIMIT 5`,
        [workspaceId],
      );
      const count = (
        await tx.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM crm_activities
            WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open' AND due_at < now()`,
          [workspaceId],
        )
      )[0];
      const total = Number(count?.n ?? 0);
      if (total === 0) return { intent: 'overdue', answer: 'There are no overdue activities.', citations: [] };
      return {
        intent: 'overdue',
        answer: `${total} activities are overdue. Next up: ${rows.map((row) => row.title).join('; ')}.`,
        citations: rows.map((row) => ({ kind: 'activity', id: row.id, label: row.title })),
      };
    }

    if (/\b(source|where).{0,24}lead|\blead sources?\b/.test(q)) {
      const rows = await tx.query<{ source: string; n: string }>(
        `SELECT coalesce(nullif(source, ''), 'Unknown') AS source, count(*)::text AS n
           FROM crm_leads
          WHERE workspace_id = $1 AND deleted_at IS NULL AND status NOT IN ('converted','unqualified')
          GROUP BY 1
          ORDER BY count(*) DESC
          LIMIT 5`,
        [workspaceId],
      );
      if (rows.length === 0) return { intent: 'lead_sources', answer: 'There are no active leads to group by source.', citations: [] };
      return {
        intent: 'lead_sources',
        answer: `Active leads by source: ${rows.map((row) => `${row.source} (${row.n})`).join(', ')}.`,
        citations: [],
      };
    }

    if (/\b(pipeline|open deals?|forecast|how much)\b/.test(q)) {
      return {
        intent: 'pipeline',
        answer: `There are ${pipeline.openDeals} open deals worth ${money(pipeline.openValue, pipeline.currency)}. Weighted pipeline is ${money(pipeline.weightedValue, pipeline.currency)}. ${pipeline.healthy} healthy, ${pipeline.atRisk} at risk, ${pipeline.critical} critical.`,
        citations: snapshot.deals.slice(0, 3).map((row) => ({ kind: 'deal', id: row.deal.id, label: row.deal.name })),
      };
    }

    const named = await this.findNamed(tx, workspaceId, question, snapshot);
    if (named) return named;

    return {
      intent: 'snapshot',
      answer: `${this.pipelineSummary(snapshot)} Ask about hot leads, deal health, deals closing this month, wins and losses, overdue activities, or lead sources.`,
      citations: this.pipelineCitations(snapshot),
    };
  }

  private async findNamed(
    tx: SqlExecutor,
    workspaceId: string,
    question: string,
    snapshot: Awaited<ReturnType<CrmAssistantService['snapshot']>>,
  ) {
    const needle = question.replace(/[?]/g, '').trim();
    if (needle.length < 3) return null;
    const lead = snapshot.leads.find((row) => needle.toLowerCase().includes(leadName(row.lead).toLowerCase()) || leadName(row.lead).toLowerCase().includes(needle.toLowerCase()));
    if (lead) {
      return {
        intent: 'lead_lookup',
        answer: this.leadSummary(lead.lead, lead.score),
        citations: [{ kind: 'lead' as const, id: lead.lead.id, label: leadName(lead.lead) }],
      };
    }
    const deal = snapshot.deals.find((row) => needle.toLowerCase().includes(row.deal.name.toLowerCase()) || row.deal.name.toLowerCase().includes(needle.toLowerCase()));
    if (deal) {
      return {
        intent: 'deal_lookup',
        answer: this.dealSummary(deal.deal, deal.health),
        citations: [{ kind: 'deal' as const, id: deal.deal.id, label: deal.deal.name }],
      };
    }
    const like = `%${needle.slice(0, 80)}%`;
    const leads = await tx.query<{ id: string; name: string }>(
      `SELECT id, trim(first_name || ' ' || last_name) AS name
         FROM crm_leads
        WHERE workspace_id = $1 AND deleted_at IS NULL
          AND (first_name ILIKE $2 OR last_name ILIKE $2 OR company_name ILIKE $2 OR email ILIKE $2)
        ORDER BY updated_at DESC
        LIMIT 3`,
      [workspaceId, like],
    );
    if (leads[0]) {
      const rows = await this.insights.leadSignals(tx, workspaceId, { leadId: leads[0].id }, 1);
      const row = rows[0];
      if (row) {
        const score = scoreLead(row);
        return {
          intent: 'lead_lookup',
          answer: this.leadSummary(row, score),
          citations: leads.map((item) => ({ kind: 'lead' as const, id: item.id, label: item.name })),
        };
      }
    }
    return null;
  }

  private pipelineSummary(snapshot: Awaited<ReturnType<CrmAssistantService['snapshot']>>) {
    const p = snapshot.pipeline;
    const topRisk = snapshot.deals.find((row) => row.health.grade !== 'healthy');
    const topLead = snapshot.leads[0];
    const riskBit = topRisk
      ? ` The largest deal needing attention is ${topRisk.deal.name} at ${money(topRisk.deal.amount, topRisk.deal.currency)}, scored ${topRisk.health.score} (${topRisk.health.grade.replace('_', ' ')}).`
      : ' No open deal is currently at risk.';
    const leadBit = topLead ? ` The strongest active lead is ${leadName(topLead.lead)} at ${topLead.score.score} (${topLead.score.grade}).` : ' There are no active leads.';
    return `The pipeline has ${p.openDeals} open deals worth ${money(p.openValue, p.currency)}, with a weighted value of ${money(p.weightedValue, p.currency)}. ${p.healthy} are healthy, ${p.atRisk} at risk, and ${p.critical} critical. ${p.activeLeads} active leads include ${p.hotLeads} hot, ${p.warmLeads} warm, and ${p.coldLeads} cold.${riskBit}${leadBit}`;
  }

  private pipelineCitations(snapshot: Awaited<ReturnType<CrmAssistantService['snapshot']>>): Citation[] {
    const risky = snapshot.deals.filter((row) => row.health.grade !== 'healthy').slice(0, 2);
    const leads = snapshot.leads.slice(0, 2);
    return [
      ...risky.map((row) => ({ kind: 'deal' as const, id: row.deal.id, label: row.deal.name })),
      ...leads.map((row) => ({ kind: 'lead' as const, id: row.lead.id, label: leadName(row.lead) })),
    ];
  }

  private leadSummary(lead: LeadSignalRow, score: LeadScore) {
    const company = lead.companyName ? ` at ${lead.companyName}` : '';
    const factors = score.factors
      .slice(0, 3)
      .map((factor) => `${factor.label} (${factor.impact > 0 ? '+' : ''}${factor.impact})`)
      .join(', ');
    return `${leadName(lead)}${company} is a ${lead.status} lead scored ${score.score} (${score.grade}). ${factors ? `Main factors: ${factors}. ` : ''}${score.nextBestAction.title}: ${score.nextBestAction.reason}`;
  }

  private dealSummary(deal: DealSignalRow, health: DealHealth) {
    const close = deal.expectedCloseDate ? ` Expected close is ${deal.expectedCloseDate}.` : ' No close date is set.';
    const signals = health.signals
      .slice(0, 3)
      .map((signal) => signal.label)
      .join(', ');
    return `${deal.name} is worth ${money(deal.amount, deal.currency)} in ${deal.stageName}, with health ${health.score} (${health.grade.replace('_', ' ')}).${close} ${signals ? `Signals: ${signals}. ` : ''}${health.nextBestAction.title}: ${health.nextBestAction.reason}`;
  }

  private leadCard(row: ScoredLead) {
    return {
      id: row.lead.id,
      name: leadName(row.lead),
      companyName: row.lead.companyName,
      status: row.lead.status,
      score: row.score.score,
      grade: row.score.grade,
      nextAction: row.score.nextBestAction.title,
    };
  }

  private dealCard(row: ScoredDeal) {
    return {
      id: row.deal.id,
      name: row.deal.name,
      amount: row.deal.amount,
      currency: row.deal.currency,
      stageName: row.deal.stageName,
      score: row.health.score,
      grade: row.health.grade,
      nextAction: row.health.nextBestAction.title,
    };
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}
