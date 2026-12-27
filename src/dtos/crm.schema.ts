import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const crmListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(200).optional(),
  status: z.string().trim().optional(),
  scope: z.enum(['mine', 'all']).default('all'),
});
export type CrmListQuery = z.output<typeof crmListQuerySchema>;

export const crmOverviewQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type CrmOverviewQuery = z.output<typeof crmOverviewQuerySchema>;

export const createLeadBodySchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.union([z.string().trim().email(), z.literal('')]).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
  companyName: z.string().trim().max(200).optional().nullable(),
  jobTitle: z.string().trim().max(120).optional().nullable(),
  source: z.string().trim().max(120).optional().nullable(),
  campaign: z.string().trim().max(120).optional().nullable(),
  status: z.enum(['new', 'contacted', 'working', 'qualified', 'unqualified', 'nurture']).optional(),
  score: z.number().int().min(0).max(100).optional(),
  notes: z.string().trim().max(8000).optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
});
export type CreateLeadBody = z.output<typeof createLeadBodySchema>;

export const updateLeadBodySchema = createLeadBodySchema.partial();
export type UpdateLeadBody = z.output<typeof updateLeadBodySchema>;

export const convertLeadBodySchema = z.object({
  createCompany: z.boolean().optional(),
  linkCompanyId: z.string().uuid().optional(),
  linkContactId: z.string().uuid().optional(),
  createDeal: z.boolean().optional(),
  dealName: z.string().trim().max(200).optional(),
  dealAmount: z.number().min(0).optional(),
  dealCurrency: z.string().length(3).optional(),
  /** Where the new deal lands on the sales pipeline after conversion. */
  dealStartStage: z.enum(['first_open', 'qualified', 'discovery']).optional(),
});
export type ConvertLeadBody = z.output<typeof convertLeadBodySchema>;

export const crmDealListQuerySchema = crmListQuerySchema.extend({
  status: z.enum(['open', 'won', 'lost']).optional(),
  archived: z.coerce.boolean().optional(),
});
export type CrmDealListQuery = z.output<typeof crmDealListQuerySchema>;

export const crmActivityListQuerySchema = crmListQuerySchema.extend({
  kind: z.enum(['task', 'call', 'meeting', 'note', 'email']).optional(),
  activityStatus: z.enum(['open', 'done']).optional(),
  dueWindow: z.enum(['overdue', 'today', 'upcoming']).optional(),
  leadId: z.string().uuid().optional(),
  dealId: z.string().uuid().optional(),
  contactId: z.string().uuid().optional(),
});
export type CrmActivityListQuery = z.output<typeof crmActivityListQuerySchema>;

export const createActivityBodySchema = z.object({
  kind: z.enum(['task', 'call', 'meeting', 'note', 'email']),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(8000).optional().nullable(),
  dueAt: z.string().datetime().optional().nullable(),
  priority: z.enum(['low', 'normal', 'high']).optional(),
  contactId: z.string().uuid().optional().nullable(),
  companyId: z.string().uuid().optional().nullable(),
  leadId: z.string().uuid().optional().nullable(),
  dealId: z.string().uuid().optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
  status: z.enum(['open', 'done']).optional(),
});
export type CreateActivityBody = z.output<typeof createActivityBodySchema>;

export const updateActivityBodySchema = createActivityBodySchema.partial().extend({
  status: z.enum(['open', 'done']).optional(),
});
export type UpdateActivityBody = z.output<typeof updateActivityBodySchema>;

export const createProductBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  sku: z.string().trim().max(80).optional().nullable(),
  description: z.string().trim().max(4000).optional().nullable(),
  unitPrice: z.number().min(0),
  currency: z.string().length(3).optional(),
  active: z.boolean().optional(),
});
export type CreateProductBody = z.output<typeof createProductBodySchema>;

export const updateProductBodySchema = createProductBodySchema.partial();
export type UpdateProductBody = z.output<typeof updateProductBodySchema>;

export const createQuoteBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  dealId: z.string().uuid().optional().nullable(),
  contactId: z.string().uuid().optional().nullable(),
  companyId: z.string().uuid().optional().nullable(),
  currency: z.string().length(3).optional(),
  validUntil: isoDate.optional().nullable(),
  notes: z.string().trim().max(8000).optional().nullable(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid().optional().nullable(),
        description: z.string().trim().min(1).max(500),
        quantity: z.number().min(0.0001),
        unitPrice: z.number().min(0),
      }),
    )
    .min(1),
});
export type CreateQuoteBody = z.output<typeof createQuoteBodySchema>;

export const updateQuoteStatusBodySchema = z.object({
  status: z.enum(['draft', 'sent', 'accepted', 'rejected']),
});
export type UpdateQuoteStatusBody = z.output<typeof updateQuoteStatusBodySchema>;

const quoteLineInputSchema = z.object({
  productId: z.string().uuid().optional().nullable(),
  description: z.string().trim().min(1).max(500),
  quantity: z.number().min(0.0001),
  unitPrice: z.number().min(0),
});

export const updateQuoteBodySchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().max(8000).optional().nullable(),
  validUntil: isoDate.optional().nullable(),
  lines: z.array(quoteLineInputSchema).min(1).optional(),
});
export type UpdateQuoteBody = z.output<typeof updateQuoteBodySchema>;

const leadFormFieldsSchema = z
  .array(
    z.object({
      key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_]+$/),
      label: z.string().trim().min(1).max(80),
      type: z.enum(['text', 'textarea']).default('text'),
      required: z.boolean().default(false),
    }),
  )
  .max(12);

export const createLeadFormBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9-]+$/),
  defaultSource: z.string().trim().max(120).optional().nullable(),
  fields: leadFormFieldsSchema.optional(),
});
export type CreateLeadFormBody = z.output<typeof createLeadFormBodySchema>;

export const updateLeadFormBodySchema = z.object({
  fields: leadFormFieldsSchema,
});
export type UpdateLeadFormBody = z.output<typeof updateLeadFormBodySchema>;

export const leadCaptureBodySchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.union([z.string().trim().email(), z.literal('')]).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
  companyName: z.string().trim().max(200).optional().nullable(),
  notes: z.string().trim().max(8000).optional().nullable(),
  extras: z.record(z.string(), z.string().trim().max(2000)).optional(),
});
export type LeadCaptureBody = z.output<typeof leadCaptureBodySchema>;

export {
  createContactBodySchema,
  updateContactBodySchema,
  crmContactListQuerySchema,
  type CreateContactBody,
  type UpdateContactBody,
  type CrmContactListQuery,
} from './crm-contact.schema.js';

export const crmAccountTypeSchema = z.enum(['standard', 'key_account']);

export const createCompanyBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  legalName: z.string().trim().max(255).optional().nullable(),
  website: z.string().trim().max(500).optional().nullable(),
  domain: z.string().trim().max(255).optional().nullable(),
  email: z.union([z.string().trim().email(), z.literal('')]).optional().nullable(),
  industry: z.string().trim().max(120).optional().nullable(),
  industryId: z.string().uuid().optional().nullable(),
  leadSourceId: z.string().uuid().optional().nullable(),
  description: z.string().trim().max(8000).optional().nullable(),
  accountType: crmAccountTypeSchema.optional().nullable(),
  status: z.enum(['active', 'inactive']).optional(),
  lifecycleStatus: z.enum(['prospect', 'customer', 'partner']).optional(),
  ownerUserId: z.string().uuid().optional().nullable(),
});
export type CreateCompanyBody = z.output<typeof createCompanyBodySchema>;

export const updateCompanyBodySchema = createCompanyBodySchema.partial().extend({
  archived: z.boolean().optional(),
});
export type UpdateCompanyBody = z.output<typeof updateCompanyBodySchema>;

export const crmCompanyListQuerySchema = crmListQuerySchema.extend({
  lifecycle: z.enum(['prospect', 'customer', 'partner']).optional(),
  accountType: crmAccountTypeSchema.optional(),
  archived: z.coerce.boolean().optional(),
  sort: z.enum(['updated', 'created']).default('updated'),
  industryId: z.string().uuid().optional(),
  ownerUserId: z.string().uuid().optional(),
});
export type CrmCompanyListQuery = z.output<typeof crmCompanyListQuerySchema>;

export const createDealBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  contactId: z.string().uuid().optional().nullable(),
  companyId: z.string().uuid().optional().nullable(),
  pipelineId: z.string().uuid().optional(),
  stageId: z.string().uuid().optional(),
  amount: z.number().min(0),
  currency: z.string().length(3).optional(),
  expectedCloseDate: isoDate.optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
});
export type CreateDealBody = z.output<typeof createDealBodySchema>;

export const moveDealStageBodySchema = z.object({
  stageId: z.string().uuid(),
  lossReason: z.string().trim().max(500).optional().nullable(),
});
export type MoveDealStageBody = z.output<typeof moveDealStageBodySchema>;

export const updateDealBodySchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  amount: z.number().min(0).optional(),
  currency: z.string().length(3).optional(),
  expectedCloseDate: isoDate.optional().nullable(),
  description: z.string().trim().max(8000).optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
  onboardingProjectId: z.string().uuid().optional().nullable(),
  archived: z.boolean().optional(),
  forecastCategory: z.enum(['pipeline', 'best_case', 'commit', 'omitted']).optional(),
  nextStep: z.string().trim().max(500).optional().nullable(),
});
export type UpdateDealBody = z.output<typeof updateDealBodySchema>;

export const updatePipelineStageBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  probability: z.number().int().min(0).max(100).optional(),
});
export type UpdatePipelineStageBody = z.output<typeof updatePipelineStageBodySchema>;

export const linkOnboardingBodySchema = z.object({
  projectId: z.string().uuid(),
});
export type LinkOnboardingBody = z.output<typeof linkOnboardingBodySchema>;

export const createInvoiceBodySchema = z.object({
  dealId: z.string().uuid().optional().nullable(),
  companyId: z.string().uuid().optional().nullable(),
  contactId: z.string().uuid().optional().nullable(),
  amount: z.number().min(0),
  currency: z.string().length(3).optional(),
  dueOn: isoDate.optional().nullable(),
  notes: z.string().trim().max(4000).optional().nullable(),
});
export type CreateInvoiceBody = z.output<typeof createInvoiceBodySchema>;

export const updateInvoiceStatusBodySchema = z.object({
  status: z.enum(['draft', 'sent', 'paid', 'void']),
});
export type UpdateInvoiceStatusBody = z.output<typeof updateInvoiceStatusBodySchema>;

export const leadBulkBodySchema = z.object({
  leadIds: z.array(z.string().uuid()).min(1).max(200),
  action: z.enum(['assign_owner', 'set_status', 'bump_score', 'delete']),
  ownerUserId: z.string().uuid().optional(),
  status: z.enum(['new', 'contacted', 'working', 'qualified', 'unqualified', 'nurture']).optional(),
  scoreDelta: z.number().int().min(-100).max(100).optional(),
});
export type LeadBulkBody = z.output<typeof leadBulkBodySchema>;

export const dealBulkBodySchema = z.object({
  dealIds: z.array(z.string().uuid()).min(1).max(200),
  action: z.enum(['assign_owner', 'archive', 'unarchive', 'delete', 'set_expected_close', 'move_stage']),
  ownerUserId: z.string().uuid().optional(),
  expectedCloseDate: isoDate.optional().nullable(),
  stageId: z.string().uuid().optional(),
});
export type DealBulkBody = z.output<typeof dealBulkBodySchema>;

export const createCampaignBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  channel: z.enum(['email', 'event', 'ads', 'other']).optional(),
  status: z.enum(['draft', 'active', 'paused', 'completed']).optional(),
  startsOn: isoDate.optional().nullable(),
  endsOn: isoDate.optional().nullable(),
  budget: z.number().min(0).optional().nullable(),
  currency: z.string().length(3).optional(),
  notes: z.string().trim().max(8000).optional().nullable(),
  ownerUserId: z.string().uuid().optional().nullable(),
});
export type CreateCampaignBody = z.output<typeof createCampaignBodySchema>;

export const updateCampaignBodySchema = createCampaignBodySchema.partial();
export type UpdateCampaignBody = z.output<typeof updateCampaignBodySchema>;

export const createAssignmentRuleBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
  leadSourceId: z.string().uuid().optional().nullable(),
  matchSource: z.string().trim().max(120).optional().nullable(),
  strategy: z.enum(['fixed', 'round_robin']).optional(),
  assignUserIds: z.array(z.string().uuid()).min(1).max(50),
});
export type CreateAssignmentRuleBody = z.output<typeof createAssignmentRuleBodySchema>;

export const updateAssignmentRuleBodySchema = createAssignmentRuleBodySchema.partial().extend({
  assignUserIds: z.array(z.string().uuid()).min(1).max(50).optional(),
});
export type UpdateAssignmentRuleBody = z.output<typeof updateAssignmentRuleBodySchema>;

export const crmSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
});
export type CrmSearchQuery = z.output<typeof crmSearchQuerySchema>;

export const createLeadSourceBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  code: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9_]+$/)
    .optional(),
  category: z.enum(['inbound', 'outbound', 'partner', 'other']).optional(),
});
export type CreateLeadSourceBody = z.output<typeof createLeadSourceBodySchema>;

export const updateLeadSourceBodySchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  category: z.enum(['inbound', 'outbound', 'partner', 'other']).optional(),
  isActive: z.boolean().optional(),
});
export type UpdateLeadSourceBody = z.output<typeof updateLeadSourceBodySchema>;
