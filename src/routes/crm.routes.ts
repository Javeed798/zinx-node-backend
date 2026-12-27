import { Router } from 'express';

import type { CrmController } from '../controllers/crm.controller.js';
import type { CrmSalesController } from '../controllers/crm-sales.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

/** CRM under `/api/v1/workspaces/:workspaceId/crm`. */
export class CrmRoutes {
  readonly router: Router;

  constructor(
    controller: CrmController,
    sales: CrmSalesController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    this.router.get('/lead-capture/form/:slug', controller.publicLeadForm);
    this.router.post('/lead-capture', controller.captureLead);

    this.router.use(requireAuth.handler);

    const overviewRead = permit.require('crm.overview.home', AccessLevel.READ).handler;
    const leadsRead = permit.require('crm.leads.all', AccessLevel.READ).handler;
    const leadsWrite = permit.require('crm.leads.all', AccessLevel.WRITE).handler;
    const leadsUpdate = permit.require('crm.leads.all', AccessLevel.UPDATE).handler;
    const leadSourcesUpdate = permit.require('crm.leads.sources', AccessLevel.UPDATE).handler;
    const pipelineRead = permit.require('crm.pipelines.sales', AccessLevel.READ).handler;
    const pipelineUpdate = permit.require('crm.pipelines.sales', AccessLevel.UPDATE).handler;
    const dealsRead = permit.requireFamily('crm.deals', AccessLevel.READ).handler;
    const dealsWrite = permit.require('crm.deals.all', AccessLevel.WRITE).handler;
    const activitiesRead = permit.requireFamily('crm.activities', AccessLevel.READ).handler;
    const activitiesWrite = permit.require('crm.activities.all', AccessLevel.WRITE).handler;
    const productsRead = permit.require('crm.products.catalog', AccessLevel.READ).handler;
    const productsWrite = permit.require('crm.products.catalog', AccessLevel.WRITE).handler;
    const quotesRead = permit.require('crm.revenue.quotes', AccessLevel.READ).handler;
    const quotesWrite = permit.require('crm.revenue.quotes', AccessLevel.WRITE).handler;
    const analyticsRead = permit.require('crm.analytics.conversion', AccessLevel.READ).handler;
    const settingsRead = permit.require('crm.settings.pipelines', AccessLevel.READ).handler;
    const settingsUpdate = permit.require('crm.settings.pipelines', AccessLevel.UPDATE).handler;
    const marketingWrite = permit.require('crm.marketing.lead-capture', AccessLevel.WRITE).handler;
    const marketingRead = permit.require('crm.marketing.lead-capture', AccessLevel.READ).handler;
    const assignmentRead = permit.require('crm.automation.assignment', AccessLevel.READ).handler;
    const assignmentWrite = permit.require('crm.automation.assignment', AccessLevel.WRITE).handler;
    const successRead = permit.requireFamily('crm.success', AccessLevel.READ).handler;
    const invoicesRead = permit.require('crm.revenue.invoices', AccessLevel.READ).handler;
    const invoicesWrite = permit.require('crm.revenue.invoices', AccessLevel.WRITE).handler;
    const dealsUpdate = permit.require('crm.deals.all', AccessLevel.UPDATE).handler;
    const contactsRead = permit.requireFamily('crm.contacts', AccessLevel.READ).handler;
    const contactsWrite = permit.requireFamily('crm.contacts', AccessLevel.WRITE).handler;
    const contactsUpdate = permit.requireFamily('crm.contacts', AccessLevel.UPDATE).handler;
    const contactsListsRead = permit.require('crm.contacts.lists', AccessLevel.READ).handler;
    const contactsListsWrite = permit.require('crm.contacts.lists', AccessLevel.WRITE).handler;
    const contactsImportRead = permit.require('crm.contacts.import-export', AccessLevel.READ).handler;
    const contactsImportWrite = permit.require('crm.contacts.import-export', AccessLevel.WRITE).handler;
    const companiesRead = permit.requireFamily('crm.companies', AccessLevel.READ).handler;
    const companiesWrite = permit.requireFamily('crm.companies', AccessLevel.WRITE).handler;
    const companiesUpdate = permit.requireFamily('crm.companies', AccessLevel.UPDATE).handler;

    const worklistRead = permit.require('crm.accelerator.worklist', AccessLevel.READ).handler;
    const forecastRead = permit.require('crm.deals.forecast', AccessLevel.READ).handler;
    const sequencesRead = permit.require('crm.communication.sequences', AccessLevel.READ).handler;
    const sequencesWrite = permit.require('crm.communication.sequences', AccessLevel.WRITE).handler;
    const sequencesUpdate = permit.require('crm.communication.sequences', AccessLevel.UPDATE).handler;
    const goalsRead = permit.require('crm.analytics.goals', AccessLevel.READ).handler;
    const goalsUpdate = permit.require('crm.analytics.goals', AccessLevel.UPDATE).handler;
    const leaderboardRead = permit.require('crm.analytics.leaderboard', AccessLevel.READ).handler;

    this.router.get('/assistant', overviewRead, sales.assistantDesk);
    this.router.post('/assistant/ask', overviewRead, sales.assistantAsk);
    this.router.post('/assistant/summaries', overviewRead, sales.assistantSummary);
    this.router.get('/sales/hub', overviewRead, sales.hub);
    this.router.get('/sales/worklist', worklistRead, sales.worklist);
    this.router.get('/sales/forecast', forecastRead, sales.forecast);
    this.router.get('/sales/deals/:dealId/insights', dealsRead, sales.dealInsights);
    this.router.get('/sales/leads/:leadId/insights', leadsRead, sales.leadInsights);
    this.router.post('/sales/leads/rescore', leadsUpdate, sales.rescoreLeads);
    this.router.get('/sales/sequences', sequencesRead, sales.listSequences);
    this.router.post('/sales/sequences', sequencesUpdate, sales.createSequence);
    this.router.get('/sales/sequences/:sequenceId', sequencesRead, sales.getSequence);
    this.router.patch('/sales/sequences/:sequenceId', sequencesUpdate, sales.updateSequence);
    this.router.delete('/sales/sequences/:sequenceId', sequencesUpdate, sales.deleteSequence);
    this.router.post('/sales/sequences/:sequenceId/enroll', sequencesWrite, sales.enroll);
    this.router.get('/sales/enrollments', sequencesRead, sales.listEnrollments);
    this.router.post('/sales/enrollments/:enrollmentId/action', sequencesWrite, sales.actOnEnrollment);
    this.router.get('/sales/goals', goalsRead, sales.listGoals);
    this.router.post('/sales/goals', goalsUpdate, sales.createGoal);
    this.router.patch('/sales/goals/:goalId', goalsUpdate, sales.updateGoal);
    this.router.delete('/sales/goals/:goalId', goalsUpdate, sales.deleteGoal);
    this.router.get('/sales/leaderboard', leaderboardRead, sales.leaderboard);
    this.router.get('/sales/deals/:dealId/stakeholders', dealsRead, sales.listStakeholders);
    this.router.post('/sales/deals/:dealId/stakeholders', dealsUpdate, sales.addStakeholder);
    this.router.patch('/sales/stakeholders/:stakeholderId', dealsUpdate, sales.updateStakeholder);
    this.router.delete('/sales/stakeholders/:stakeholderId', dealsUpdate, sales.removeStakeholder);

    this.router.get('/search', overviewRead, controller.crmSearch);
    this.router.get('/overview', overviewRead, controller.overview);
    this.router.get('/lookups/industries', overviewRead, controller.listIndustries);
    this.router.get('/lookups/lead-sources', overviewRead, controller.listLeadSources);
    this.router.post('/lookups/lead-sources', leadSourcesUpdate, controller.createLeadSource);
    this.router.patch('/lookups/lead-sources/:sourceId', leadSourcesUpdate, controller.updateLeadSource);
    this.router.delete('/lookups/lead-sources/:sourceId', leadSourcesUpdate, controller.deleteLeadSource);
    this.router.get('/leads', leadsRead, controller.listLeads);
    this.router.post('/leads/bulk', leadsUpdate, controller.bulkLeads);
    this.router.post('/leads', leadsWrite, controller.createLead);
    this.router.get('/leads/:leadId', leadsRead, controller.getLead);
    this.router.patch('/leads/:leadId', leadsUpdate, controller.updateLead);
    this.router.delete('/leads/:leadId', leadsUpdate, controller.deleteLead);
    this.router.get('/leads/:leadId/convert-preview', leadsRead, controller.leadConvertPreview);
    this.router.post('/leads/:leadId/convert', leadsUpdate, controller.convertLead);
    this.router.get('/pipelines/board', pipelineRead, controller.pipelineBoard);
    this.router.get('/pipelines/settings', settingsRead, controller.pipelineSettings);
    this.router.patch('/pipelines/stages/:stageId', settingsUpdate, controller.updatePipelineStage);
    this.router.post('/deals/bulk', dealsUpdate, controller.bulkDeals);
    this.router.get('/deals', dealsRead, controller.listDeals);
    this.router.get('/deals/:dealId', dealsRead, controller.getDeal);
    this.router.patch('/deals/:dealId', dealsUpdate, controller.updateDeal);
    this.router.delete('/deals/:dealId', dealsUpdate, controller.deleteDeal);
    this.router.post('/deals/:dealId/onboarding', dealsUpdate, controller.linkDealOnboarding);
    this.router.post('/deals', dealsWrite, controller.createDeal);
    this.router.patch('/deals/:dealId/stage', pipelineUpdate, controller.moveDealStage);
    this.router.get('/activities', activitiesRead, controller.listActivities);
    this.router.post('/activities', activitiesWrite, controller.createActivity);
    this.router.patch('/activities/:activityId', activitiesWrite, controller.updateActivity);
    this.router.get('/products', productsRead, controller.listProducts);
    this.router.post('/products', productsWrite, controller.createProduct);
    this.router.patch('/products/:productId', productsWrite, controller.updateProduct);
    this.router.get('/quotes', quotesRead, controller.listQuotes);
    this.router.get('/quotes/:quoteId', quotesRead, controller.getQuote);
    this.router.post('/quotes', quotesWrite, controller.createQuote);
    this.router.patch('/quotes/:quoteId', quotesWrite, controller.updateQuote);
    this.router.patch('/quotes/:quoteId/status', quotesWrite, controller.updateQuoteStatus);
    this.router.get('/reports/conversion', analyticsRead, controller.conversionReport);
    this.router.get('/reports/forecast', analyticsRead, controller.forecastReport);
    this.router.get('/reports/rep-performance', analyticsRead, controller.repPerformanceReport);
    this.router.get('/assignment-rules', assignmentRead, controller.listAssignmentRules);
    this.router.post('/assignment-rules', assignmentWrite, controller.createAssignmentRule);
    this.router.patch('/assignment-rules/:ruleId', assignmentWrite, controller.updateAssignmentRule);
    this.router.delete('/assignment-rules/:ruleId', assignmentWrite, controller.deleteAssignmentRule);
    this.router.get('/success/overview', successRead, controller.customerSuccessOverview);
    this.router.get('/success/health', successRead, controller.customerHealthReport);
    this.router.get('/invoices', invoicesRead, controller.listInvoices);
    this.router.post('/invoices', invoicesWrite, controller.createInvoice);
    this.router.patch('/invoices/:invoiceId/status', invoicesWrite, controller.updateInvoiceStatus);
    this.router.get('/lead-forms', marketingRead, controller.listLeadForms);
    this.router.post('/lead-forms', marketingWrite, controller.createLeadForm);
    this.router.patch('/lead-forms/:formId', marketingWrite, controller.updateLeadForm);
    this.router.get('/campaigns', marketingRead, controller.listCampaigns);
    this.router.post('/campaigns', marketingWrite, controller.createCampaign);
    this.router.patch('/campaigns/:campaignId', marketingWrite, controller.updateCampaign);

    /**
     * Express 5 matches `/contacts/:contactId` before static paths on the same router.
     * Split collection routes (summary, filter-options, …) from `:contactId` routes.
     */
    const contactsCollection = Router({ mergeParams: true });
    contactsCollection.get('/summary', contactsRead, controller.contactSummary);
    contactsCollection.get('/filter-options', contactsRead, controller.contactFilterOptions);
    contactsCollection.get('/export', contactsImportRead, controller.exportContacts);
    contactsCollection.get('/duplicates', contactsRead, controller.contactDuplicates);
    contactsCollection.post('/bulk', contactsUpdate, controller.contactBulk);
    contactsCollection.post('/merge', contactsUpdate, controller.contactMerge);
    contactsCollection.post('/import', contactsImportWrite, controller.contactImport);
    contactsCollection.get('/import/history', contactsImportRead, controller.contactImportHistory);
    contactsCollection.get('/segments', contactsListsRead, controller.listContactSegments);
    contactsCollection.post('/segments', contactsListsWrite, controller.createContactSegment);
    contactsCollection.patch('/segments/:listId', contactsListsWrite, controller.updateContactSegment);
    contactsCollection.delete('/segments/:listId', contactsListsWrite, controller.deleteContactSegment);
    contactsCollection.post('/segments/:listId/members', contactsListsWrite, controller.addContactsToSegment);
    contactsCollection.get('/', contactsRead, controller.listContacts);
    contactsCollection.post('/', contactsWrite, controller.createContact);

    const contactsById = Router({ mergeParams: true });
    contactsById.get('/:contactId/consents', contactsRead, controller.contactConsents);
    contactsById.get('/:contactId/timeline', contactsRead, controller.contactTimeline);
    contactsById.post('/:contactId/notes', contactsWrite, controller.contactAddNote);
    contactsById.get('/:contactId', contactsRead, controller.getContact);
    contactsById.patch('/:contactId', contactsUpdate, controller.updateContact);
    contactsById.delete('/:contactId', contactsUpdate, controller.deleteContact);

    this.router.use('/contacts', contactsCollection);
    this.router.use('/contacts', contactsById);

    this.router.get('/companies', companiesRead, controller.listCompanies);
    this.router.post('/companies', companiesWrite, controller.createCompany);
    this.router.get('/companies/:companyId', companiesRead, controller.getCompany);
    this.router.patch('/companies/:companyId', companiesUpdate, controller.updateCompany);
    this.router.delete('/companies/:companyId', companiesUpdate, controller.deleteCompany);
  }
}
