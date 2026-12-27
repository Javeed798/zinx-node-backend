import { randomUUID } from 'node:crypto';

import type {
  ConvertLeadBody,
  CreateActivityBody,
  CreateCompanyBody,
  CreateDealBody,
  CreateLeadBody,
  CreateLeadFormBody,
  CreateProductBody,
  CreateQuoteBody,
  CrmActivityListQuery,
  CrmCompanyListQuery,
  CrmDealListQuery,
  CrmListQuery,
  CrmOverviewQuery,
  LeadCaptureBody,
  MoveDealStageBody,
  UpdateActivityBody,
  UpdateCompanyBody,
  UpdateLeadBody,
  UpdateProductBody,
  UpdateDealBody,
  UpdateInvoiceStatusBody,
  UpdatePipelineStageBody,
  UpdateQuoteStatusBody,
  UpdateQuoteBody,
  CreateInvoiceBody,
  CreateLeadSourceBody,
  LeadBulkBody,
  DealBulkBody,
  CreateCampaignBody,
  UpdateCampaignBody,
  CreateAssignmentRuleBody,
  UpdateAssignmentRuleBody,
  CrmSearchQuery,
  LinkOnboardingBody,
  UpdateLeadSourceBody,
} from '../dtos/crm.schema.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import {
  CrmActivityRepository,
  CrmAssignmentRuleRepository,
  CrmCampaignRepository,
  CrmDealListRepository,
  CrmInvoiceRepository,
  CrmLeadFormRepository,
  CrmProductRepository,
  CrmQuoteRepository,
} from '../repositories/crm-journey.repository.js';
import {
  CrmCompanyRepository,
  CrmContactRepository,
  CrmDealRepository,
  CrmLeadRepository,
  CrmPipelineRepository,
} from '../repositories/crm.repository.js';
import { CrmLookupRepository } from '../repositories/crm-lookup.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';

const DEFAULT_STAGES: { name: string; probability: number; isWon?: boolean; isLost?: boolean }[] = [
  { name: 'New Lead', probability: 5 },
  { name: 'Qualified', probability: 20 },
  { name: 'Discovery', probability: 35 },
  { name: 'Meeting / Demo', probability: 45 },
  { name: 'Proposal', probability: 60 },
  { name: 'Negotiation', probability: 75 },
  { name: 'Closed Won', probability: 100, isWon: true },
  { name: 'Closed Lost', probability: 0, isLost: true },
];

export class CrmService {
  private readonly leads = new CrmLeadRepository();
  private readonly pipelines = new CrmPipelineRepository();
  private readonly deals = new CrmDealRepository();
  private readonly contacts = new CrmContactRepository();
  private readonly companies = new CrmCompanyRepository();
  private readonly lookups = new CrmLookupRepository();
  private readonly projects = new ProjectRepository();
  private readonly dealList = new CrmDealListRepository();
  private readonly activities = new CrmActivityRepository();
  private readonly products = new CrmProductRepository();
  private readonly quotes = new CrmQuoteRepository();
  private readonly leadForms = new CrmLeadFormRepository();
  private readonly invoices = new CrmInvoiceRepository();
  private readonly campaigns = new CrmCampaignRepository();
  private readonly assignmentRules = new CrmAssignmentRuleRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async overview(actor: Actor, workspaceId: string, _query: CrmOverviewQuery) {
    await this.bootstrapCrmWorkspace(actor, workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const [leadCounts, dealCounts, contactCount, companyCount] = await Promise.all([
        this.leads.overviewCounts(tx, workspaceId),
        this.deals.overview(tx, workspaceId),
        this.contacts.count(tx, workspaceId),
        this.companies.count(tx, workspaceId),
      ]);
      const qualified = Number(leadCounts.qualified);
      const totalLeads = Number(leadCounts.total);
      const conversionRate = totalLeads === 0 ? 0 : Math.round((Number(leadCounts.converted) / totalLeads) * 1000) / 10;
      return {
        totalLeads,
        qualifiedLeads: qualified,
        totalContacts: contactCount,
        totalCompanies: companyCount,
        openDeals: Number(dealCounts.openCount),
        pipelineValue: dealCounts.openValue,
        wonDeals: Number(dealCounts.wonCount),
        lostDeals: Number(dealCounts.lostCount),
        closedWonRevenue: dealCounts.wonValue,
        conversionRate,
      };
    });
  }

  async listLeads(actor: Actor, workspaceId: string, query: CrmListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ownerUserId = query.scope === 'mine' ? actor.userId : undefined;
      const found = await this.leads.list(
        tx,
        workspaceId,
        { q: query.q, status: query.status, ownerUserId: ownerUserId ?? null },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async getLead(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.leads.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Lead', id);
      return row;
    });
  }

  async createLead(actor: Actor, workspaceId: string, body: CreateLeadBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      let ownerUserId = body.ownerUserId ?? null;
      if (ownerUserId === null) {
        ownerUserId = await this.assignmentRules.pickOwner(tx, workspaceId, { source: body.source ?? null });
      }
      await this.leads.insert(tx, {
        id,
        workspaceId,
        ...body,
        ownerUserId: ownerUserId ?? actor.userId,
        status: body.status ?? 'new',
        score: body.score ?? 0,
      });
    });
    return this.getLead(actor, workspaceId, id);
  }

  async updateLead(actor: Actor, workspaceId: string, id: string, body: UpdateLeadBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.leads.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Lead', id);
      if (existing.status === 'converted') throw new ConflictError('LEAD_CONVERTED', 'Lead is already converted');
      await this.leads.update(tx, workspaceId, id, body);
    });
    return this.getLead(actor, workspaceId, id);
  }

  async deleteLead(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.leads.find(tx, workspaceId, id)) === null) throw new NotFoundError('Lead', id);
      await this.leads.softDelete(tx, workspaceId, id);
    });
  }

  async bulkLeads(actor: Actor, workspaceId: string, body: LeadBulkBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      for (const leadId of body.leadIds) {
        const existing = await this.leads.find(tx, workspaceId, leadId);
        if (existing === null) continue;
        if (existing.status === 'converted' && body.action !== 'delete') continue;
        if (body.action === 'delete') {
          await this.leads.softDelete(tx, workspaceId, leadId);
          continue;
        }
        if (body.action === 'assign_owner' && body.ownerUserId) {
          await this.leads.update(tx, workspaceId, leadId, { ownerUserId: body.ownerUserId });
        } else if (body.action === 'set_status' && body.status) {
          await this.leads.update(tx, workspaceId, leadId, { status: body.status });
        } else if (body.action === 'bump_score' && body.scoreDelta !== undefined) {
          const next = Math.min(100, Math.max(0, existing.score + body.scoreDelta));
          await this.leads.update(tx, workspaceId, leadId, { score: next });
        }
      }
    });
    return { updated: body.leadIds.length };
  }

  async leadConvertPreview(actor: Actor, workspaceId: string, leadId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const lead = await this.leads.find(tx, workspaceId, leadId);
      if (lead === null) throw new NotFoundError('Lead', leadId);
      const duplicateContacts =
        lead.email?.trim()
          ? await this.contacts.findDuplicates(tx, workspaceId, lead.email.trim(), 5)
          : [];
      let duplicateCompany: { id: string; name: string } | null = null;
      if (lead.companyName?.trim()) {
        const co = await this.companies.findByName(tx, workspaceId, lead.companyName.trim());
        if (co) duplicateCompany = { id: co.id, name: co.name };
      }
      return {
        lead,
        duplicateContacts,
        duplicateCompany,
        suggestedDealName: `${lead.companyName?.trim() || `${lead.firstName} ${lead.lastName}`} — opportunity`,
      };
    });
  }

  async convertLead(actor: Actor, workspaceId: string, leadId: string, body: ConvertLeadBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const lead = await this.leads.find(tx, workspaceId, leadId);
      if (lead === null) throw new NotFoundError('Lead', leadId);
      if (lead.status === 'converted') throw new ConflictError('ALREADY_CONVERTED', 'Lead already converted');
      if (lead.convertedAt) throw new ConflictError('ALREADY_CONVERTED', 'Lead already converted');

      let contactId = body.linkContactId ?? null;
      if (contactId) {
        const linked = await this.contacts.find(tx, workspaceId, contactId);
        if (linked === null) throw new NotFoundError('Contact', contactId);
      } else if (lead.email?.trim()) {
        const existing = await this.contacts.findByEmail(tx, workspaceId, lead.email.trim());
        if (existing) contactId = existing.id;
      }
      if (contactId === null) {
        contactId = randomUUID();
        await this.contacts.insert(tx, {
          id: contactId,
          workspaceId,
          companyId: null,
          firstName: lead.firstName,
          lastName: lead.lastName,
          email: lead.email,
          phone: lead.phone,
          jobTitle: lead.jobTitle,
          ownerUserId: lead.ownerUserId ?? actor.userId,
          leadSource: lead.source,
          tags: [],
          lifecycleStatus: lead.status === 'qualified' ? 'prospect' : 'lead',
          avatarColor: 'violet',
        });
      }

      let companyId = body.linkCompanyId ?? lead.companyId ?? null;
      if (companyId === null && lead.companyName?.trim()) {
        const existingCo = await this.companies.findByName(tx, workspaceId, lead.companyName.trim());
        if (existingCo) companyId = existingCo.id;
      }
      if (body.createCompany !== false && companyId === null && (lead.companyName?.trim().length ?? 0) > 0) {
        companyId = randomUUID();
        await this.companies.insert(tx, {
          id: companyId,
          workspaceId,
          name: lead.companyName!.trim(),
          ownerUserId: lead.ownerUserId ?? actor.userId,
        });
      }

      if (companyId) {
        await this.contacts.update(tx, workspaceId, contactId, { companyId });
      }

      let dealId: string | null = null;
      if (body.createDeal) {
        const pipeline = await this.ensureDefaultPipeline(tx, workspaceId);
        const stages = await this.pipelines.listStages(tx, pipeline.id);
        const stageKey = body.dealStartStage ?? 'qualified';
        let stage =
          stageKey === 'qualified'
            ? (await this.pipelines.findStageByName(tx, pipeline.id, 'Qualified')) ??
              stages.find((s) => !s.isWon && !s.isLost)
            : stageKey === 'discovery'
              ? (await this.pipelines.findStageByName(tx, pipeline.id, 'Discovery')) ??
                stages.find((s) => !s.isWon && !s.isLost)
              : stages.find((s) => !s.isWon && !s.isLost);
        if (!stage) throw new ConflictError('NO_STAGES', 'Pipeline has no stages');
        dealId = randomUUID();
        await this.deals.insert(tx, {
          id: dealId,
          workspaceId,
          name: body.dealName ?? `${lead.companyName ?? lead.lastName} opportunity`,
          contactId,
          companyId,
          pipelineId: pipeline.id,
          stageId: stage.id,
          amount: body.dealAmount ?? 0,
          currency: body.dealCurrency ?? 'USD',
          probability: stage.probability,
          ownerUserId: lead.ownerUserId ?? actor.userId,
        });
      }

      await this.leads.update(tx, workspaceId, leadId, {
        status: 'converted',
        convertedAt: new Date().toISOString(),
        convertedContactId: contactId,
        convertedCompanyId: companyId,
        convertedDealId: dealId,
        companyId,
      });
    });
    return this.getLead(actor, workspaceId, leadId);
  }

  async pipelineBoard(actor: Actor, workspaceId: string, pipelineId?: string) {
    if (!pipelineId) await this.bootstrapCrmWorkspace(actor, workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const resolved =
        pipelineId !== undefined
          ? { id: pipelineId }
          : await this.pipelines.findDefault(tx, workspaceId);
      if (resolved === null) throw new NotFoundError('Pipeline', pipelineId ?? 'default');
      const stages = await this.pipelines.listStages(tx, resolved.id);
      const deals = await this.deals.listByPipeline(tx, workspaceId, resolved.id);
      const byStage = stages.map((stage) => ({
        stage,
        deals: deals.filter((d) => d.stageId === stage.id),
        totalAmount: deals
          .filter((d) => d.stageId === stage.id)
          .reduce((sum, d) => sum + Number(d.amount), 0),
      }));
      return { pipelineId: resolved.id, stages: byStage };
    });
  }

  async moveDealStage(actor: Actor, workspaceId: string, dealId: string, body: MoveDealStageBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const deal = await this.deals.find(tx, workspaceId, dealId);
      if (!deal) throw new NotFoundError('Deal', dealId);
      const stage = await this.pipelines.findStage(tx, deal.pipelineId, body.stageId);
      if (stage === null) throw new NotFoundError('Stage', body.stageId);
      if (stage.isLost && !(body.lossReason?.trim().length ?? 0)) {
        throw new ConflictError('LOSS_REASON_REQUIRED', 'Record why this deal was lost.');
      }
      const status = stage.isWon ? 'won' : stage.isLost ? 'lost' : 'open';
      await this.deals.updateStage(tx, workspaceId, dealId, {
        stageId: body.stageId,
        probability: stage.probability,
        status,
        closedAt: stage.isWon || stage.isLost ? new Date().toISOString() : null,
        lossReason: stage.isLost ? body.lossReason?.trim() ?? null : null,
      });
      if (stage.isWon) {
        if (deal.contactId) {
          await this.contacts.update(tx, workspaceId, deal.contactId, { lifecycleStatus: 'customer' });
        }
        if (deal.companyId) {
          await this.companies.update(tx, workspaceId, deal.companyId, { lifecycleStatus: 'customer' });
        }
      }
    });
    return this.pipelineBoard(actor, workspaceId);
  }

  async listCompanies(actor: Actor, workspaceId: string, query: CrmCompanyListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ownerUserId = query.ownerUserId ?? (query.scope === 'mine' ? actor.userId : undefined);
      const found = await this.companies.list(
        tx,
        workspaceId,
        {
          q: query.q,
          ownerUserId: ownerUserId ?? null,
          lifecycle: query.lifecycle,
          accountType: query.accountType,
          industryId: query.industryId,
          archived: query.archived,
          sort: query.sort,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async getCompany(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.companies.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Company', id);
      return row;
    });
  }

  async listIndustries(actor: Actor, workspaceId: string) {
    await this.bootstrapCrmWorkspace(actor, workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.lookups.listIndustries(tx, workspaceId);
    });
  }

  async listLeadSources(actor: Actor, workspaceId: string) {
    await this.bootstrapCrmWorkspace(actor, workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.lookups.listLeadSources(tx, workspaceId);
    });
  }

  async createLeadSource(actor: Actor, workspaceId: string, body: CreateLeadSourceBody) {
    const id = randomUUID();
    const code =
      body.code ??
      (body.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 100) || `source_${id.slice(0, 8)}`);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.lookups.ensureDefaults(tx, workspaceId);
      await this.lookups.insertLeadSource(tx, workspaceId, {
        id,
        code,
        name: body.name.trim(),
        category: body.category ?? 'other',
      });
    });
    const row = await this.sql.read(async (tx) => this.lookups.findLeadSource(tx, workspaceId, id));
    if (row === null) throw new NotFoundError('LeadSource', id);
    return row;
  }

  async updateLeadSource(
    actor: Actor,
    workspaceId: string,
    sourceId: string,
    body: UpdateLeadSourceBody,
  ) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.lookups.findLeadSource(tx, workspaceId, sourceId)) === null) {
        throw new NotFoundError('LeadSource', sourceId);
      }
      await this.lookups.updateLeadSource(tx, workspaceId, sourceId, {
        name: body.name,
        category: body.category,
        isActive: body.isActive,
      });
    });
    const row = await this.sql.read(async (tx) => this.lookups.findLeadSource(tx, workspaceId, sourceId));
    if (row === null) throw new NotFoundError('LeadSource', sourceId);
    return row;
  }

  async deleteLeadSource(actor: Actor, workspaceId: string, sourceId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.lookups.findLeadSource(tx, workspaceId, sourceId)) === null) {
        throw new NotFoundError('LeadSource', sourceId);
      }
      await this.lookups.softDeleteLeadSource(tx, workspaceId, sourceId);
    });
  }

  async createCompany(actor: Actor, workspaceId: string, body: CreateCompanyBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.lookups.ensureDefaults(tx, workspaceId);
      const row: Record<string, unknown> = {
        id,
        workspaceId,
        ...body,
        email: body.email === '' ? null : (body.email ?? null),
        ownerUserId: body.ownerUserId ?? actor.userId,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      };
      if (body.industryId) {
        const industry = await this.lookups.findIndustry(tx, workspaceId, body.industryId);
        if (industry === null) throw new NotFoundError('Industry', body.industryId);
        row.industry = industry.name;
      }
      if (body.leadSourceId) {
        const source = await this.lookups.findLeadSource(tx, workspaceId, body.leadSourceId);
        if (source === null) throw new NotFoundError('Lead source', body.leadSourceId);
      }
      await this.companies.insert(tx, row);
    });
    return this.getCompany(actor, workspaceId, id);
  }

  async updateCompany(actor: Actor, workspaceId: string, id: string, body: UpdateCompanyBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.companies.find(tx, workspaceId, id)) === null) throw new NotFoundError('Company', id);
      const patch: Record<string, unknown> = { ...body };
      delete patch.archived;
      if (body.email !== undefined) patch.email = body.email === '' ? null : body.email;
      patch.updatedBy = actor.userId;
      if (body.archived !== undefined) {
        patch.archivedAt = body.archived ? new Date().toISOString() : null;
      }
      if (body.industryId !== undefined) {
        if (body.industryId) {
          const industry = await this.lookups.findIndustry(tx, workspaceId, body.industryId);
          if (industry === null) throw new NotFoundError('Industry', body.industryId);
          patch.industry = industry.name;
        } else {
          patch.industry = null;
        }
      }
      if (body.leadSourceId !== undefined && body.leadSourceId) {
        const source = await this.lookups.findLeadSource(tx, workspaceId, body.leadSourceId);
        if (source === null) throw new NotFoundError('Lead source', body.leadSourceId);
      }
      await this.companies.update(tx, workspaceId, id, patch);
    });
    return this.getCompany(actor, workspaceId, id);
  }

  async deleteCompany(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.companies.find(tx, workspaceId, id)) === null) throw new NotFoundError('Company', id);
      await this.companies.softDelete(tx, workspaceId, id);
    });
  }

  async createDeal(actor: Actor, workspaceId: string, body: CreateDealBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (body.companyId && (await this.companies.find(tx, workspaceId, body.companyId)) === null) {
        throw new NotFoundError('Company', body.companyId);
      }
      if (body.contactId && (await this.contacts.find(tx, workspaceId, body.contactId)) === null) {
        throw new NotFoundError('Contact', body.contactId);
      }
      if (body.pipelineId) {
        const owned = await tx.query(
          `SELECT 1 FROM crm_pipelines WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [body.pipelineId, workspaceId],
        );
        if (!owned.length) throw new NotFoundError('Pipeline', body.pipelineId);
      }
      const pipeline = body.pipelineId
        ? { id: body.pipelineId }
        : await this.ensureDefaultPipeline(tx, workspaceId);
      const stages = await this.pipelines.listStages(tx, pipeline.id);
      const stageId = body.stageId ?? stages.find((s) => !s.isWon && !s.isLost)?.id;
      const stage = stages.find((s) => s.id === stageId);
      if (!stageId || !stage) throw new ConflictError('NO_STAGE', 'No valid stage');
      await this.deals.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        contactId: body.contactId,
        companyId: body.companyId,
        pipelineId: pipeline.id,
        stageId,
        amount: body.amount,
        currency: body.currency ?? 'USD',
        probability: stage.probability,
        expectedCloseDate: body.expectedCloseDate,
        ownerUserId: body.ownerUserId ?? actor.userId,
      });
    });
    return this.pipelineBoard(actor, workspaceId);
  }

  async listDeals(actor: Actor, workspaceId: string, query: CrmDealListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ownerUserId = query.scope === 'mine' ? actor.userId : undefined;
      const found = await this.dealList.list(
        tx,
        workspaceId,
        {
          q: query.q,
          status: query.status,
          ownerUserId: ownerUserId ?? null,
          archived: query.archived,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async getDeal(actor: Actor, workspaceId: string, dealId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.dealList.findDetail(tx, workspaceId, dealId);
      if (row === null) throw new NotFoundError('Deal', dealId);
      return row;
    });
  }

  async updateDeal(actor: Actor, workspaceId: string, dealId: string, body: UpdateDealBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.deals.find(tx, workspaceId, dealId)) === null) throw new NotFoundError('Deal', dealId);
      const { archived, ...rest } = body;
      const patch: Record<string, unknown> = { ...rest };
      if (archived !== undefined) {
        patch.archivedAt = archived ? new Date().toISOString() : null;
      }
      await this.dealList.updateDeal(tx, workspaceId, dealId, patch);
    });
    return this.getDeal(actor, workspaceId, dealId);
  }

  async deleteDeal(actor: Actor, workspaceId: string, dealId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.deals.find(tx, workspaceId, dealId)) === null) throw new NotFoundError('Deal', dealId);
      await this.deals.softDeleteDeal(tx, workspaceId, dealId);
    });
  }

  async bulkDeals(actor: Actor, workspaceId: string, body: DealBulkBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      let bulkStage: { id: string; isLost: boolean; isWon: boolean; probability: number } | null = null;
      if (body.action === 'move_stage' && body.stageId) {
        bulkStage = await this.pipelines.findStageInWorkspace(tx, workspaceId, body.stageId);
        if (bulkStage === null) throw new NotFoundError('Stage', body.stageId);
        if (bulkStage.isLost) {
          throw new ConflictError('LOSS_REASON_REQUIRED', 'Bulk move cannot target a lost stage.');
        }
      }
      for (const dealId of body.dealIds) {
        const deal = await this.deals.find(tx, workspaceId, dealId);
        if (deal === null) continue;
        if (body.action === 'delete') {
          await this.deals.softDeleteDeal(tx, workspaceId, dealId);
          continue;
        }
        if (body.action === 'archive') {
          await this.dealList.updateDeal(tx, workspaceId, dealId, { archivedAt: new Date().toISOString() });
        } else if (body.action === 'unarchive') {
          await this.dealList.updateDeal(tx, workspaceId, dealId, { archivedAt: null });
        } else if (body.action === 'assign_owner' && body.ownerUserId) {
          await this.dealList.updateDeal(tx, workspaceId, dealId, { ownerUserId: body.ownerUserId });
        } else if (body.action === 'set_expected_close') {
          await this.dealList.updateDeal(tx, workspaceId, dealId, { expectedCloseDate: body.expectedCloseDate ?? null });
        } else if (body.action === 'move_stage' && bulkStage) {
          const stage = await this.pipelines.findStage(tx, deal.pipelineId, bulkStage.id);
          if (stage === null) continue;
          const status = stage.isWon ? 'won' : 'open';
          await this.deals.updateStage(tx, workspaceId, dealId, {
            stageId: stage.id,
            probability: stage.probability,
            status,
            closedAt: stage.isWon ? new Date().toISOString() : null,
            lossReason: null,
          });
          if (stage.isWon) {
            if (deal.contactId) {
              await this.contacts.update(tx, workspaceId, deal.contactId, { lifecycleStatus: 'customer' });
            }
            if (deal.companyId) {
              await this.companies.update(tx, workspaceId, deal.companyId, { lifecycleStatus: 'customer' });
            }
          }
        }
      }
    });
    return { updated: body.dealIds.length };
  }

  async updatePipelineStage(actor: Actor, workspaceId: string, stageId: string, body: UpdatePipelineStageBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const stage = await this.pipelines.findStageInWorkspace(tx, workspaceId, stageId);
      if (stage === null) throw new NotFoundError('Stage', stageId);
      await this.pipelines.updateStageFields(tx, stageId, body);
    });
    return this.listPipelineSettings(actor, workspaceId);
  }

  async linkDealOnboarding(actor: Actor, workspaceId: string, dealId: string, body: LinkOnboardingBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const deal = await this.deals.find(tx, workspaceId, dealId);
      if (!deal) throw new NotFoundError('Deal', dealId);
      await this.dealList.updateDeal(tx, workspaceId, dealId, { onboardingProjectId: body.projectId });
    });
    return this.getDeal(actor, workspaceId, dealId);
  }

  async listActivities(actor: Actor, workspaceId: string, query: CrmActivityListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ownerUserId = query.scope === 'mine' ? actor.userId : undefined;
      const found = await this.activities.list(
        tx,
        workspaceId,
        {
          kind: query.kind,
          status: query.activityStatus,
          dueWindow: query.dueWindow,
          ownerUserId: ownerUserId ?? null,
          leadId: query.leadId,
          dealId: query.dealId,
          contactId: query.contactId,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async createActivity(actor: Actor, workspaceId: string, body: CreateActivityBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.activities.insert(tx, {
        id,
        workspaceId,
        ...body,
        ownerUserId: body.ownerUserId ?? actor.userId,
      });
      if (body.status === 'done') {
        await this.activities.update(tx, workspaceId, id, { completedAt: new Date().toISOString() });
      }
    });
    return { id };
  }

  async updateActivity(actor: Actor, workspaceId: string, activityId: string, body: UpdateActivityBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const patch: Record<string, unknown> = { ...body };
      if (body.status === 'done') patch.completedAt = new Date().toISOString();
      await this.activities.update(tx, workspaceId, activityId, patch);
    });
    return { ok: true };
  }

  async listProducts(actor: Actor, workspaceId: string, q: string | undefined, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.products.list(tx, workspaceId, q, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async createProduct(actor: Actor, workspaceId: string, body: CreateProductBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.products.insert(tx, { id, workspaceId, ...body });
    });
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.products.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('Product', id);
      return row;
    });
  }

  async updateProduct(actor: Actor, workspaceId: string, productId: string, body: UpdateProductBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.products.find(tx, workspaceId, productId)) === null) throw new NotFoundError('Product', productId);
      await this.products.update(tx, workspaceId, productId, body);
    });
    return this.sql.read(async (tx) => {
      const row = await this.products.find(tx, workspaceId, productId);
      if (!row) throw new NotFoundError('Product', productId);
      return row;
    });
  }

  async listQuotes(actor: Actor, workspaceId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.quotes.list(tx, workspaceId, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async getQuote(actor: Actor, workspaceId: string, quoteId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const quote = await this.quotes.find(tx, workspaceId, quoteId);
      if (quote === null) throw new NotFoundError('Quote', quoteId);
      const lines = await this.quotes.listLines(tx, quoteId);
      return { ...quote, lines };
    });
  }

  async createQuote(actor: Actor, workspaceId: string, body: CreateQuoteBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.quotes.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        dealId: body.dealId,
        contactId: body.contactId,
        companyId: body.companyId,
        currency: body.currency ?? 'USD',
        validUntil: body.validUntil,
        notes: body.notes,
        ownerUserId: actor.userId,
        subtotal: 0,
      });
      let order = 0;
      for (const line of body.lines) {
        await this.quotes.insertLine(tx, {
          id: randomUUID(),
          quoteId: id,
          productId: line.productId,
          description: line.description,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          sortOrder: order++,
        });
      }
      await this.quotes.updateSubtotal(tx, id);
      if (body.dealId) {
        const deal = await this.deals.find(tx, workspaceId, body.dealId);
        if (deal) {
          const subtotal = body.lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
          await tx.query(
            `UPDATE crm_deals SET amount = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`,
            [workspaceId, body.dealId, subtotal],
          );
        }
      }
    });
    return this.getQuote(actor, workspaceId, id);
  }

  async updateQuote(actor: Actor, workspaceId: string, quoteId: string, body: UpdateQuoteBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const quote = await this.quotes.find(tx, workspaceId, quoteId);
      if (quote === null) throw new NotFoundError('Quote', quoteId);
      if (body.lines !== undefined && quote.status !== 'draft') {
        throw new ConflictError('QUOTE_NOT_DRAFT', 'Only draft quotes can be edited');
      }
      const { lines, ...meta } = body;
      if (Object.keys(meta).length > 0) {
        await this.quotes.updateFields(tx, workspaceId, quoteId, meta);
      }
      if (lines) {
        await this.quotes.deleteLines(tx, quoteId);
        let order = 0;
        for (const line of lines) {
          await this.quotes.insertLine(tx, {
            id: randomUUID(),
            quoteId,
            productId: line.productId,
            description: line.description,
            quantity: line.quantity,
            unitPrice: line.unitPrice,
            sortOrder: order++,
          });
        }
        await this.quotes.updateSubtotal(tx, quoteId);
        if (quote.dealId) {
          const refreshed = await this.quotes.find(tx, workspaceId, quoteId);
          if (refreshed) {
            await tx.query(`UPDATE crm_deals SET amount = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
              workspaceId,
              quote.dealId,
              refreshed.subtotal,
            ]);
          }
        }
      }
    });
    return this.getQuote(actor, workspaceId, quoteId);
  }

  async updateQuoteStatus(actor: Actor, workspaceId: string, quoteId: string, body: UpdateQuoteStatusBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const quote = await this.quotes.find(tx, workspaceId, quoteId);
      if (quote === null) throw new NotFoundError('Quote', quoteId);
      await this.quotes.updateStatus(tx, workspaceId, quoteId, body.status);
      if (body.status === 'accepted' && quote.dealId) {
        const deal = await this.deals.find(tx, workspaceId, quote.dealId);
        if (deal && deal.status !== 'won') {
          const stages = await this.pipelines.listStages(tx, deal.pipelineId);
          const wonStage = stages.find((s) => s.isWon);
          if (wonStage) {
            await this.deals.updateStage(tx, workspaceId, quote.dealId, {
              stageId: wonStage.id,
              probability: wonStage.probability,
              status: 'won',
              closedAt: new Date().toISOString(),
              lossReason: null,
            });
            if (deal.contactId) {
              await this.contacts.update(tx, workspaceId, deal.contactId, { lifecycleStatus: 'customer' });
            }
            if (deal.companyId) {
              await this.companies.update(tx, workspaceId, deal.companyId, { lifecycleStatus: 'customer' });
            }
          }
        }
      }
    });
    return this.getQuote(actor, workspaceId, quoteId);
  }

  async listPipelineSettings(actor: Actor, workspaceId: string) {
    await this.bootstrapCrmWorkspace(actor, workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const pipeline = await this.pipelines.findDefault(tx, workspaceId);
      if (!pipeline) return { pipelines: [] };
      const stages = await this.pipelines.listStages(tx, pipeline.id);
      return {
        pipelines: [
          {
            pipelineId: pipeline.id,
            pipelineName: pipeline.name,
            isDefault: true,
            stages,
          },
        ],
      };
    });
  }

  async conversionReport(actor: Actor, workspaceId: string) {
    await this.bootstrapCrmWorkspace(actor, workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const [leadCounts, dealCounts] = await Promise.all([
        this.leads.overviewCounts(tx, workspaceId),
        this.deals.overview(tx, workspaceId),
      ]);
      const byStatus = await tx.query<{ status: string; count: string }>(
        `SELECT status, count(*)::text AS count FROM crm_leads WHERE workspace_id = $1 AND deleted_at IS NULL GROUP BY status`,
        [workspaceId],
      );
      const stageRows = await tx.query<{ stageName: string; count: string; value: string }>(
        `SELECT ps.name AS "stageName", count(d.id)::text AS count, coalesce(sum(d.amount),0)::text AS value
           FROM crm_pipeline_stages ps
           JOIN crm_pipelines p ON p.id = ps.pipeline_id AND p.workspace_id = $1 AND p.is_default = true
           LEFT JOIN crm_deals d ON d.stage_id = ps.id AND d.deleted_at IS NULL AND d.status = 'open'
          GROUP BY ps.sort_order, ps.name
          ORDER BY ps.sort_order`,
        [workspaceId],
      );
      const totalLeads = Number(leadCounts.total);
      const converted = Number(leadCounts.converted);
      return {
        leadsByStatus: byStatus,
        pipelineOpenByStage: stageRows,
        conversionRate: totalLeads === 0 ? 0 : Math.round((converted / totalLeads) * 1000) / 10,
        wonRevenue: dealCounts.wonValue,
        openPipelineValue: dealCounts.openValue,
        wonCount: Number(dealCounts.wonCount),
        lostCount: Number(dealCounts.lostCount),
      };
    });
  }

  async listLeadForms(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return { items: await this.leadForms.list(tx, workspaceId) };
    });
  }

  async createLeadForm(actor: Actor, workspaceId: string, body: CreateLeadFormBody) {
    const id = randomUUID();
    const publicToken = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.leadForms.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        slug: body.slug,
        publicToken,
        defaultSource: body.defaultSource,
        fields: body.fields ?? [],
      });
    });
    return this.listLeadForms(actor, workspaceId);
  }

  async updateLeadForm(actor: Actor, workspaceId: string, formId: string, body: { fields: CreateLeadFormBody['fields'] }) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.leadForms.updateFields(tx, workspaceId, formId, body.fields ?? []);
    });
    return this.listLeadForms(actor, workspaceId);
  }

  async customerSuccessOverview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const customers = await tx.query<{ contacts: string; companies: string }>(
        `SELECT
           (SELECT count(*)::text FROM crm_contacts WHERE workspace_id = $1 AND deleted_at IS NULL AND lifecycle_status = 'customer') AS contacts,
           (SELECT count(*)::text FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL AND lifecycle_status = 'customer') AS companies`,
        [workspaceId],
      );
      const onboarding = await this.dealList.listOnboardingQueue(tx, workspaceId, 100);
      const recentWins = await this.dealList.list(
        tx,
        workspaceId,
        { status: 'won' },
        8,
        0,
      );
      return {
        customerContacts: Number(customers[0]?.contacts ?? 0),
        customerCompanies: Number(customers[0]?.companies ?? 0),
        pendingOnboarding: onboarding.length,
        onboardingQueue: onboarding,
        recentWins: recentWins.items,
      };
    });
  }

  async forecastReport(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await tx.query<{ weighted: string; bestCase: string; dealCount: string }>(
        `SELECT coalesce(sum(amount * probability / 100.0), 0)::text AS weighted,
                coalesce(sum(amount), 0)::text AS "bestCase",
                count(*)::text AS "dealCount"
           FROM crm_deals WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open'`,
        [workspaceId],
      );
      const byOwner = await tx.query<{ ownerName: string | null; weighted: string }>(
        `SELECT trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
                coalesce(sum(d.amount * d.probability / 100.0), 0)::text AS weighted
           FROM crm_deals d
           LEFT JOIN core_users u ON u.id = d.owner_user_id
          WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'open'
          GROUP BY d.owner_user_id, u.first_name, u.last_name
          ORDER BY sum(d.amount * d.probability / 100.0) DESC
          LIMIT 10`,
        [workspaceId],
      );
      return { summary: rows[0] ?? { weighted: '0', bestCase: '0', dealCount: '0' }, byOwner };
    });
  }

  async listInvoices(actor: Actor, workspaceId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.invoices.list(tx, workspaceId, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async createInvoice(actor: Actor, workspaceId: string, body: CreateInvoiceBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      let companyId = body.companyId ?? null;
      let contactId = body.contactId ?? null;
      if (body.dealId) {
        const deal = await this.deals.find(tx, workspaceId, body.dealId);
        if (deal) {
          companyId = companyId ?? deal.companyId;
          contactId = contactId ?? deal.contactId;
        }
      }
      const invoiceNumber = await this.invoices.nextNumber(tx, workspaceId);
      await this.invoices.insert(tx, {
        id,
        workspaceId,
        dealId: body.dealId,
        companyId,
        contactId,
        invoiceNumber,
        amount: body.amount,
        currency: body.currency ?? 'USD',
        dueOn: body.dueOn,
        notes: body.notes,
        ownerUserId: actor.userId,
      });
    });
    return this.listInvoices(actor, workspaceId, { page: 1, pageSize: 20, offset: 0 });
  }

  async updateInvoiceStatus(actor: Actor, workspaceId: string, invoiceId: string, body: UpdateInvoiceStatusBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const billed = await tx.query(
        `SELECT 1 FROM crm_invoices i WHERE i.id = $1 AND i.workspace_id = $2
            AND (i.sales_order_id IS NOT NULL OR EXISTS (SELECT 1 FROM sls_payments p WHERE p.invoice_id = i.id))`,
        [invoiceId, workspaceId],
      );
      if (billed.length > 0) {
        throw new ConflictError('CRM_INVOICE_MANAGED_IN_SALES', 'This invoice is billed from a sales order; issue, void and record payments in Sales → Invoices');
      }
      await this.invoices.updateStatus(tx, workspaceId, invoiceId, body.status);
    });
    return { ok: true };
  }

  async listCampaigns(actor: Actor, workspaceId: string, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.campaigns.list(tx, workspaceId, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async createCampaign(actor: Actor, workspaceId: string, body: CreateCampaignBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.campaigns.insert(tx, {
        id,
        workspaceId,
        ...body,
        ownerUserId: body.ownerUserId ?? actor.userId,
      });
    });
    return this.sql.read(async (tx) => {
      const row = await this.campaigns.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('Campaign', id);
      return row;
    });
  }

  async updateCampaign(actor: Actor, workspaceId: string, campaignId: string, body: UpdateCampaignBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.campaigns.find(tx, workspaceId, campaignId)) === null) {
        throw new NotFoundError('Campaign', campaignId);
      }
      await this.campaigns.update(tx, workspaceId, campaignId, body);
    });
    return this.sql.read(async (tx) => {
      const row = await this.campaigns.find(tx, workspaceId, campaignId);
      if (!row) throw new NotFoundError('Campaign', campaignId);
      return row;
    });
  }

  async publicLeadForm(workspaceId: string, slug: string) {
    return this.sql.read(async (tx) => {
      const form = await this.leadForms.findBySlug(tx, workspaceId, slug);
      if (form === null) throw new NotFoundError('Lead form', slug);
      return { name: form.name, slug: form.slug, defaultSource: form.defaultSource, publicToken: form.publicToken, fields: form.fields ?? [] };
    });
  }

  async captureLead(workspaceId: string, formToken: string, body: LeadCaptureBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const form = await this.leadForms.findByToken(tx, workspaceId, formToken);
      if (form === null) throw new NotFoundError('Lead form', formToken);
      const extras = body.extras ?? {};
      for (const field of form.fields ?? []) {
        if (field.required && !(extras[field.key] ?? '').trim()) {
          throw new ValidationError({ extras: `${field.label} is required` });
        }
      }
      const extraNotes = (form.fields ?? [])
        .map((field) => extras[field.key] ? `${field.label}: ${extras[field.key]}` : null)
        .filter((line): line is string => Boolean(line));
      const notes = [body.notes ?? null, extraNotes.length ? extraNotes.join('\n') : null].filter(Boolean).join('\n\n') || null;
      const source = form.defaultSource ?? 'Website form';
      const ownerUserId = await this.assignmentRules.pickOwner(tx, workspaceId, { source });
      await this.leads.insert(tx, {
        id,
        workspaceId,
        firstName: body.firstName,
        lastName: body.lastName,
        email: body.email === '' ? null : (body.email ?? null),
        phone: body.phone ?? null,
        companyName: body.companyName ?? null,
        source,
        notes,
        status: 'new',
        score: 0,
        ownerUserId,
      });
    });
    return { id, status: 'new' as const };
  }

  async listAssignmentRules(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return { items: await this.assignmentRules.list(tx, workspaceId) };
    });
  }

  async createAssignmentRule(actor: Actor, workspaceId: string, body: CreateAssignmentRuleBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.assignmentRules.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        enabled: body.enabled ?? true,
        sortOrder: body.sortOrder ?? 0,
        leadSourceId: body.leadSourceId,
        matchSource: body.matchSource,
        strategy: body.strategy ?? 'round_robin',
        assignUserIds: body.assignUserIds,
      });
    });
    return this.sql.read(async (tx) => {
      const row = await this.assignmentRules.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('AssignmentRule', id);
      return row;
    });
  }

  async updateAssignmentRule(actor: Actor, workspaceId: string, ruleId: string, body: UpdateAssignmentRuleBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.assignmentRules.find(tx, workspaceId, ruleId)) === null) {
        throw new NotFoundError('AssignmentRule', ruleId);
      }
      await this.assignmentRules.update(tx, workspaceId, ruleId, body);
    });
    return this.sql.read(async (tx) => {
      const row = await this.assignmentRules.find(tx, workspaceId, ruleId);
      if (!row) throw new NotFoundError('AssignmentRule', ruleId);
      return row;
    });
  }

  async deleteAssignmentRule(actor: Actor, workspaceId: string, ruleId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.assignmentRules.find(tx, workspaceId, ruleId)) === null) {
        throw new NotFoundError('AssignmentRule', ruleId);
      }
      await this.assignmentRules.softDelete(tx, workspaceId, ruleId);
    });
  }

  async crmSearch(actor: Actor, workspaceId: string, query: CrmSearchQuery) {
    const q = `%${query.q}%`;
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const [leads, deals, contacts] = await Promise.all([
        tx.query<{ id: string; label: string; kind: string }>(
          `SELECT id, trim(first_name || ' ' || last_name) AS label, 'lead' AS kind
             FROM crm_leads WHERE workspace_id = $1 AND deleted_at IS NULL
               AND (first_name ILIKE $2 OR last_name ILIKE $2 OR email ILIKE $2 OR company_name ILIKE $2)
             ORDER BY updated_at DESC LIMIT 8`,
          [workspaceId, q],
        ),
        tx.query<{ id: string; label: string; kind: string }>(
          `SELECT id, name AS label, 'deal' AS kind FROM crm_deals
            WHERE workspace_id = $1 AND deleted_at IS NULL AND name ILIKE $2
            ORDER BY updated_at DESC LIMIT 8`,
          [workspaceId, q],
        ),
        tx.query<{ id: string; label: string; kind: string }>(
          `SELECT id, trim(first_name || ' ' || last_name) AS label, 'contact' AS kind
             FROM crm_contacts WHERE workspace_id = $1 AND deleted_at IS NULL
               AND (first_name ILIKE $2 OR last_name ILIKE $2 OR email ILIKE $2)
             ORDER BY updated_at DESC LIMIT 8`,
          [workspaceId, q],
        ),
      ]);
      return { items: [...leads, ...deals, ...contacts] };
    });
  }

  async repPerformanceReport(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await tx.query<{
        ownerUserId: string | null;
        ownerName: string | null;
        openDeals: string;
        openPipeline: string;
        wonDeals: string;
        wonRevenue: string;
        activeLeads: string;
        tasksDone30d: string;
      }>(
        `WITH owners AS (
           SELECT DISTINCT owner_user_id AS uid FROM crm_leads WHERE workspace_id = $1 AND deleted_at IS NULL AND owner_user_id IS NOT NULL
           UNION
           SELECT DISTINCT owner_user_id FROM crm_deals WHERE workspace_id = $1 AND deleted_at IS NULL AND owner_user_id IS NOT NULL
         )
         SELECT o.uid AS "ownerUserId",
                trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
                (SELECT count(*)::text FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'open' AND d.owner_user_id = o.uid) AS "openDeals",
                (SELECT coalesce(sum(amount),0)::text FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'open' AND d.owner_user_id = o.uid) AS "openPipeline",
                (SELECT count(*)::text FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won' AND d.owner_user_id = o.uid) AS "wonDeals",
                (SELECT coalesce(sum(amount),0)::text FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won' AND d.owner_user_id = o.uid) AS "wonRevenue",
                (SELECT count(*)::text FROM crm_leads l WHERE l.workspace_id = $1 AND l.deleted_at IS NULL AND l.status <> 'converted' AND l.owner_user_id = o.uid) AS "activeLeads",
                (SELECT count(*)::text FROM crm_activities a WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND a.status = 'done' AND a.owner_user_id = o.uid AND a.updated_at >= now() - interval '30 days') AS "tasksDone30d"
           FROM owners o
           LEFT JOIN core_users u ON u.id = o.uid
          ORDER BY (SELECT coalesce(sum(amount),0) FROM crm_deals d WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won' AND d.owner_user_id = o.uid) DESC
          LIMIT 25`,
        [workspaceId],
      );
      return { reps: rows };
    });
  }

  async customerHealthReport(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await tx.query<{
        companyId: string;
        companyName: string;
        healthScore: number;
        openDeals: string;
        lastWonAt: string | null;
        pendingOnboarding: boolean;
      }>(
        `SELECT c.id AS "companyId", c.name AS "companyName",
                LEAST(100, GREATEST(20,
                  40
                  + CASE WHEN EXISTS (
                      SELECT 1 FROM crm_activities a
                       JOIN crm_contacts ct ON ct.id = a.contact_id AND ct.company_id = c.id
                      WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND a.updated_at >= now() - interval '60 days'
                    ) THEN 25 ELSE 0 END
                  + CASE WHEN EXISTS (
                      SELECT 1 FROM crm_deals d WHERE d.company_id = c.id AND d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won' AND d.closed_at >= now() - interval '365 days'
                    ) THEN 20 ELSE 0 END
                  - CASE WHEN EXISTS (
                      SELECT 1 FROM crm_deals d WHERE d.company_id = c.id AND d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won' AND d.onboarding_project_id IS NULL
                    ) THEN 15 ELSE 0 END
                ))::int AS "healthScore",
                (SELECT count(*)::text FROM crm_deals d WHERE d.company_id = c.id AND d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'open') AS "openDeals",
                (SELECT max(d.closed_at)::text FROM crm_deals d WHERE d.company_id = c.id AND d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won') AS "lastWonAt",
                EXISTS (
                  SELECT 1 FROM crm_deals d WHERE d.company_id = c.id AND d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won' AND d.onboarding_project_id IS NULL
                ) AS "pendingOnboarding"
           FROM crm_companies c
          WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.lifecycle_status = 'customer'
          ORDER BY 3 ASC, c.name ASC
          LIMIT 100`,
        [workspaceId],
      );
      return { accounts: rows };
    });
  }

  /** Writable bootstrap: default pipeline + lookup rows. Never call from `sql.read`. */
  private async bootstrapCrmWorkspace(actor: Actor, workspaceId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.ensureDefaultPipeline(tx, workspaceId);
      await this.lookups.ensureDefaults(tx, workspaceId);
    });
  }

  private async ensureDefaultPipeline(tx: SqlExecutor, workspaceId: string) {
    const existing = await this.pipelines.findDefault(tx, workspaceId);
    if (existing) return existing;
    const pipelineId = randomUUID();
    await this.pipelines.insertPipeline(tx, pipelineId, workspaceId, 'Sales Pipeline', true);
    let order = 0;
    for (const stage of DEFAULT_STAGES) {
      await this.pipelines.insertStage(tx, {
        id: randomUUID(),
        pipelineId,
        name: stage.name,
        sortOrder: order++,
        probability: stage.probability,
        isWon: stage.isWon ?? false,
        isLost: stage.isLost ?? false,
      });
    }
    return { id: pipelineId, name: 'Sales Pipeline' };
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}
