import type { Request, Response } from 'express';

import {
  contactBulkBodySchema,
  contactImportBodySchema,
  contactMergeBodySchema,
  contactNoteBodySchema,
  createContactListBodySchema,
  createContactBodySchema,
  crmContactListQuerySchema,
  updateContactListBodySchema,
  updateContactBodySchema,
} from '../dtos/crm-contact.schema.js';
import {
  convertLeadBodySchema,
  createActivityBodySchema,
  createCompanyBodySchema,
  createDealBodySchema,
  createLeadBodySchema,
  createLeadFormBodySchema,
  updateLeadFormBodySchema,
  createProductBodySchema,
  createQuoteBodySchema,
  crmActivityListQuerySchema,
  crmCompanyListQuerySchema,
  crmDealListQuerySchema,
  crmListQuerySchema,
  crmOverviewQuerySchema,
  leadCaptureBodySchema,
  moveDealStageBodySchema,
  updateActivityBodySchema,
  updateCompanyBodySchema,
  updateLeadBodySchema,
  updateProductBodySchema,
  updateQuoteStatusBodySchema,
  updateQuoteBodySchema,
  updateDealBodySchema,
  linkOnboardingBodySchema,
  createInvoiceBodySchema,
  createLeadSourceBodySchema,
  leadBulkBodySchema,
  dealBulkBodySchema,
  createCampaignBodySchema,
  updateCampaignBodySchema,
  createAssignmentRuleBodySchema,
  updateAssignmentRuleBodySchema,
  crmSearchQuerySchema,
  updateInvoiceStatusBodySchema,
  updateLeadSourceBodySchema,
  updatePipelineStageBodySchema,
} from '../dtos/crm.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { CrmContactService } from '../services/crm-contact.service.js';
import type { CrmService } from '../services/crm.service.js';
import type { AutomationService } from '../services/automation.service.js';
import { BaseController } from './base.controller.js';

export class CrmController extends BaseController {
  constructor(
    private readonly crm: CrmService,
    private readonly contacts: CrmContactService,
    private readonly automations?: AutomationService,
  ) {
    super();
  }

  private emitAppEvent(workspaceId: string, eventKey: string, payload: Record<string, unknown>) {
    void this.automations?.dispatchAppEvent(workspaceId, eventKey, payload).catch(() => undefined);
  }

  private async emitDealEvents(req: Request, workspaceId: string, dealId: string, stageId: string) {
    if (!this.automations) return;
    try {
      const deal = (await this.crm.getDeal(actorOf(req), workspaceId, dealId)) as { status?: string };
      this.emitAppEvent(workspaceId, 'crm.deal.stage_changed', { deal, dealId, stageId });
      if (deal.status === 'won') this.emitAppEvent(workspaceId, 'crm.deal.won', { deal, dealId });
      if (deal.status === 'lost') this.emitAppEvent(workspaceId, 'crm.deal.lost', { deal, dealId });
    } catch {
      /* automation fan-out never blocks the CRM response */
    }
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmOverviewQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.overview(actorOf(req), this.workspace(req), parsed.data));
  };

  listLeads = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.listLeads(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  getLead = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.getLead(actorOf(req), this.workspace(req), parseUuidParam(req.params.leadId, 'leadId')));
  };

  createLead = async (req: Request, res: Response): Promise<void> => {
    const parsed = createLeadBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const lead = await this.crm.createLead(actorOf(req), this.workspace(req), parsed.data);
    this.emitAppEvent(this.workspace(req), 'crm.lead.created', { lead });
    this.created(res, lead);
  };

  updateLead = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateLeadBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateLead(actorOf(req), this.workspace(req), parseUuidParam(req.params.leadId, 'leadId'), parsed.data),
    );
  };

  deleteLead = async (req: Request, res: Response): Promise<void> => {
    await this.crm.deleteLead(actorOf(req), this.workspace(req), parseUuidParam(req.params.leadId, 'leadId'));
    this.noContent(res);
  };

  bulkLeads = async (req: Request, res: Response): Promise<void> => {
    const parsed = leadBulkBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.bulkLeads(actorOf(req), this.workspace(req), parsed.data));
  };

  leadConvertPreview = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.crm.leadConvertPreview(actorOf(req), this.workspace(req), parseUuidParam(req.params.leadId, 'leadId')),
    );
  };

  convertLead = async (req: Request, res: Response): Promise<void> => {
    const parsed = convertLeadBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const leadId = parseUuidParam(req.params.leadId, 'leadId');
    const result = await this.crm.convertLead(actorOf(req), this.workspace(req), leadId, parsed.data);
    this.emitAppEvent(this.workspace(req), 'crm.lead.converted', { leadId, result });
    this.ok(res, result);
  };

  publicLeadForm = async (req: Request, res: Response): Promise<void> => {
    const slug = req.params.slug;
    if (typeof slug !== 'string' || slug.length === 0) throw new ValidationError({ slug: 'Required' });
    this.ok(res, await this.crm.publicLeadForm(this.workspace(req), slug));
  };

  captureLead = async (req: Request, res: Response): Promise<void> => {
    const parsed = leadCaptureBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const token = req.get('x-lead-form-token') ?? '';
    if (token.length === 0) throw new ValidationError({ header: 'x-lead-form-token is required' });
    const lead = await this.crm.captureLead(this.workspace(req), token, parsed.data);
    this.emitAppEvent(this.workspace(req), 'crm.lead.created', { lead, source: 'capture' });
    this.created(res, lead);
  };

  pipelineBoard = async (req: Request, res: Response): Promise<void> => {
    const pipelineId = typeof req.query.pipelineId === 'string' ? req.query.pipelineId : undefined;
    this.ok(res, await this.crm.pipelineBoard(actorOf(req), this.workspace(req), pipelineId));
  };

  moveDealStage = async (req: Request, res: Response): Promise<void> => {
    const parsed = moveDealStageBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const workspaceId = this.workspace(req);
    const dealId = parseUuidParam(req.params.dealId, 'dealId');
    const board = await this.crm.moveDealStage(actorOf(req), workspaceId, dealId, parsed.data);
    void this.emitDealEvents(req, workspaceId, dealId, parsed.data.stageId);
    this.ok(res, board);
  };

  createDeal = async (req: Request, res: Response): Promise<void> => {
    const parsed = createDealBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.createDeal(actorOf(req), this.workspace(req), parsed.data));
  };

  listDeals = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmDealListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.listDeals(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  getDeal = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.getDeal(actorOf(req), this.workspace(req), parseUuidParam(req.params.dealId, 'dealId')));
  };

  updateDeal = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateDealBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateDeal(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.dealId, 'dealId'),
        parsed.data,
      ),
    );
  };

  deleteDeal = async (req: Request, res: Response): Promise<void> => {
    await this.crm.deleteDeal(actorOf(req), this.workspace(req), parseUuidParam(req.params.dealId, 'dealId'));
    this.noContent(res);
  };

  bulkDeals = async (req: Request, res: Response): Promise<void> => {
    const parsed = dealBulkBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.bulkDeals(actorOf(req), this.workspace(req), parsed.data));
  };

  updatePipelineStage = async (req: Request, res: Response): Promise<void> => {
    const parsed = updatePipelineStageBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updatePipelineStage(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.stageId, 'stageId'),
        parsed.data,
      ),
    );
  };

  linkDealOnboarding = async (req: Request, res: Response): Promise<void> => {
    const parsed = linkOnboardingBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.linkDealOnboarding(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.dealId, 'dealId'),
        parsed.data,
      ),
    );
  };

  listActivities = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmActivityListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.listActivities(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  createActivity = async (req: Request, res: Response): Promise<void> => {
    const parsed = createActivityBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createActivity(actorOf(req), this.workspace(req), parsed.data));
  };

  updateActivity = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateActivityBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateActivity(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.activityId, 'activityId'),
        parsed.data,
      ),
    );
  };

  listProducts = async (req: Request, res: Response): Promise<void> => {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    this.ok(res, await this.crm.listProducts(actorOf(req), this.workspace(req), q, readPage(req.query)));
  };

  createProduct = async (req: Request, res: Response): Promise<void> => {
    const parsed = createProductBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createProduct(actorOf(req), this.workspace(req), parsed.data));
  };

  updateProduct = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateProductBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateProduct(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.productId, 'productId'),
        parsed.data,
      ),
    );
  };

  listQuotes = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listQuotes(actorOf(req), this.workspace(req), readPage(req.query)));
  };

  getQuote = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.getQuote(actorOf(req), this.workspace(req), parseUuidParam(req.params.quoteId, 'quoteId')));
  };

  createQuote = async (req: Request, res: Response): Promise<void> => {
    const parsed = createQuoteBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createQuote(actorOf(req), this.workspace(req), parsed.data));
  };

  updateQuote = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateQuoteBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateQuote(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.quoteId, 'quoteId'),
        parsed.data,
      ),
    );
  };

  updateQuoteStatus = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateQuoteStatusBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateQuoteStatus(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.quoteId, 'quoteId'),
        parsed.data,
      ),
    );
  };

  pipelineSettings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listPipelineSettings(actorOf(req), this.workspace(req)));
  };

  conversionReport = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.conversionReport(actorOf(req), this.workspace(req)));
  };

  forecastReport = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.forecastReport(actorOf(req), this.workspace(req)));
  };

  repPerformanceReport = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.repPerformanceReport(actorOf(req), this.workspace(req)));
  };

  customerHealthReport = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.customerHealthReport(actorOf(req), this.workspace(req)));
  };

  crmSearch = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.crmSearch(actorOf(req), this.workspace(req), parsed.data));
  };

  listAssignmentRules = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listAssignmentRules(actorOf(req), this.workspace(req)));
  };

  createAssignmentRule = async (req: Request, res: Response): Promise<void> => {
    const parsed = createAssignmentRuleBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createAssignmentRule(actorOf(req), this.workspace(req), parsed.data));
  };

  updateAssignmentRule = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateAssignmentRuleBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateAssignmentRule(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.ruleId, 'ruleId'),
        parsed.data,
      ),
    );
  };

  deleteAssignmentRule = async (req: Request, res: Response): Promise<void> => {
    await this.crm.deleteAssignmentRule(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.ruleId, 'ruleId'),
    );
    this.noContent(res);
  };

  customerSuccessOverview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.customerSuccessOverview(actorOf(req), this.workspace(req)));
  };

  listInvoices = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listInvoices(actorOf(req), this.workspace(req), readPage(req.query)));
  };

  createInvoice = async (req: Request, res: Response): Promise<void> => {
    const parsed = createInvoiceBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createInvoice(actorOf(req), this.workspace(req), parsed.data));
  };

  updateInvoiceStatus = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateInvoiceStatusBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateInvoiceStatus(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.invoiceId, 'invoiceId'),
        parsed.data,
      ),
    );
  };

  listCampaigns = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listCampaigns(actorOf(req), this.workspace(req), readPage(req.query)));
  };

  createCampaign = async (req: Request, res: Response): Promise<void> => {
    const parsed = createCampaignBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createCampaign(actorOf(req), this.workspace(req), parsed.data));
  };

  updateCampaign = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateCampaignBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateCampaign(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.campaignId, 'campaignId'),
        parsed.data,
      ),
    );
  };

  listLeadForms = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listLeadForms(actorOf(req), this.workspace(req)));
  };

  createLeadForm = async (req: Request, res: Response): Promise<void> => {
    const parsed = createLeadFormBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createLeadForm(actorOf(req), this.workspace(req), parsed.data));
  };

  updateLeadForm = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateLeadFormBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.updateLeadForm(actorOf(req), this.workspace(req), parseUuidParam(req.params.formId, 'formId'), parsed.data));
  };

  contactSummary = async (req: Request, res: Response): Promise<void> => {
    const scope = req.query.scope === 'mine' ? 'mine' : 'all';
    this.ok(res, await this.contacts.summary(actorOf(req), this.workspace(req), scope));
  };

  contactFilterOptions = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.contacts.filterOptions(actorOf(req), this.workspace(req)));
  };

  listContacts = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmContactListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.contacts.list(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  exportContacts = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmContactListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const result = await this.contacts.exportCsv(actorOf(req), this.workspace(req), parsed.data);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts-export.csv"');
    res.send(result.csv);
  };

  contactDuplicates = async (req: Request, res: Response): Promise<void> => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    this.ok(res, await this.contacts.duplicates(actorOf(req), this.workspace(req), q));
  };

  contactBulk = async (req: Request, res: Response): Promise<void> => {
    const parsed = contactBulkBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.contacts.bulk(actorOf(req), this.workspace(req), parsed.data));
  };

  contactMerge = async (req: Request, res: Response): Promise<void> => {
    const parsed = contactMergeBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.contacts.merge(actorOf(req), this.workspace(req), parsed.data));
  };

  contactImport = async (req: Request, res: Response): Promise<void> => {
    const parsed = contactImportBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.contacts.importContacts(actorOf(req), this.workspace(req), parsed.data));
  };

  contactImportHistory = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.contacts.importHistory(actorOf(req), this.workspace(req)));
  };

  listContactSegments = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.contacts.listSegments(actorOf(req), this.workspace(req)));
  };

  createContactSegment = async (req: Request, res: Response): Promise<void> => {
    const parsed = createContactListBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.contacts.createSegment(actorOf(req), this.workspace(req), parsed.data));
  };

  updateContactSegment = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateContactListBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.contacts.updateSegment(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.listId, 'listId'),
        parsed.data,
      ),
    );
  };

  deleteContactSegment = async (req: Request, res: Response): Promise<void> => {
    await this.contacts.deleteSegment(actorOf(req), this.workspace(req), parseUuidParam(req.params.listId, 'listId'));
    this.noContent(res);
  };

  addContactsToSegment = async (req: Request, res: Response): Promise<void> => {
    const contactIds = Array.isArray(req.body?.contactIds) ? req.body.contactIds : [];
    this.ok(
      res,
      await this.contacts.addToSegment(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.listId, 'listId'),
        contactIds,
      ),
    );
  };

  getContact = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.contacts.get(actorOf(req), this.workspace(req), parseUuidParam(req.params.contactId, 'contactId')),
    );
  };

  contactConsents = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.contacts.listConsents(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.contactId, 'contactId'),
      ),
    );
  };

  listIndustries = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listIndustries(actorOf(req), this.workspace(req)));
  };

  listLeadSources = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.crm.listLeadSources(actorOf(req), this.workspace(req)));
  };

  createLeadSource = async (req: Request, res: Response): Promise<void> => {
    const parsed = createLeadSourceBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createLeadSource(actorOf(req), this.workspace(req), parsed.data));
  };

  updateLeadSource = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateLeadSourceBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateLeadSource(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.sourceId, 'sourceId'),
        parsed.data,
      ),
    );
  };

  deleteLeadSource = async (req: Request, res: Response): Promise<void> => {
    await this.crm.deleteLeadSource(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.sourceId, 'sourceId'),
    );
    this.noContent(res);
  };

  createContact = async (req: Request, res: Response): Promise<void> => {
    const parsed = createContactBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.contacts.create(actorOf(req), this.workspace(req), parsed.data));
  };

  updateContact = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateContactBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.contacts.update(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.contactId, 'contactId'),
        parsed.data,
      ),
    );
  };

  deleteContact = async (req: Request, res: Response): Promise<void> => {
    await this.contacts.delete(actorOf(req), this.workspace(req), parseUuidParam(req.params.contactId, 'contactId'));
    this.noContent(res);
  };

  contactTimeline = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.contacts.timeline(actorOf(req), this.workspace(req), parseUuidParam(req.params.contactId, 'contactId')),
    );
  };

  contactAddNote = async (req: Request, res: Response): Promise<void> => {
    const parsed = contactNoteBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.contacts.addNote(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.contactId, 'contactId'),
        parsed.data,
      ),
    );
  };

  listCompanies = async (req: Request, res: Response): Promise<void> => {
    const parsed = crmCompanyListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.crm.listCompanies(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  getCompany = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.crm.getCompany(actorOf(req), this.workspace(req), parseUuidParam(req.params.companyId, 'companyId')),
    );
  };

  createCompany = async (req: Request, res: Response): Promise<void> => {
    const parsed = createCompanyBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.crm.createCompany(actorOf(req), this.workspace(req), parsed.data));
  };

  updateCompany = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateCompanyBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.crm.updateCompany(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.companyId, 'companyId'),
        parsed.data,
      ),
    );
  };

  deleteCompany = async (req: Request, res: Response): Promise<void> => {
    await this.crm.deleteCompany(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.companyId, 'companyId'),
    );
    this.noContent(res);
  };
}
