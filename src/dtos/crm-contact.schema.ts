import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const contactLifecycleSchema = z.enum(['lead', 'prospect', 'customer', 'partner']);

export const contactRecordStatusSchema = z.enum(['active', 'inactive']);

export const contactFieldsSchema = z.object({
  salutation: z.string().trim().max(40).optional().nullable(),
  firstName: z.string().trim().min(1).max(80),
  middleName: z.string().trim().max(80).optional().nullable(),
  lastName: z.string().trim().min(1).max(80),
  preferredName: z.string().trim().max(80).optional().nullable(),
  email: z.union([z.string().trim().email(), z.literal('')]).optional().nullable(),
  secondaryEmail: z.union([z.string().trim().email(), z.literal('')]).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
  mobilePhone: z.string().trim().max(40).optional().nullable(),
  fax: z.string().trim().max(40).optional().nullable(),
  companyId: z.string().uuid().optional().nullable(),
  jobTitle: z.string().trim().max(120).optional().nullable(),
  department: z.string().trim().max(120).optional().nullable(),
  leadSource: z.string().trim().max(120).optional().nullable(),
  leadSourceId: z.string().uuid().optional().nullable(),
  status: contactRecordStatusSchema.optional(),
  lifecycleStatus: contactLifecycleSchema.optional(),
  ownerUserId: z.string().uuid().optional().nullable(),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  street: z.string().trim().max(200).optional().nullable(),
  city: z.string().trim().max(120).optional().nullable(),
  stateRegion: z.string().trim().max(120).optional().nullable(),
  postalCode: z.string().trim().max(30).optional().nullable(),
  countryCode: z.string().trim().max(2).optional().nullable(),
  linkedinUrl: z.string().trim().max(500).optional().nullable(),
  twitterUrl: z.string().trim().max(500).optional().nullable(),
  website: z.string().trim().max(500).optional().nullable(),
  description: z.string().trim().max(8000).optional().nullable(),
  doNotEmail: z.boolean().optional(),
  doNotCall: z.boolean().optional(),
  emailOptIn: z.boolean().optional(),
  leadScore: z.number().int().min(0).max(100).optional(),
  lastContactedAt: z.string().datetime({ offset: true }).optional().nullable(),
  nextFollowUpAt: z.string().datetime({ offset: true }).optional().nullable(),
  timezone: z.string().trim().max(80).optional().nullable(),
  language: z.string().trim().max(20).optional().nullable(),
  birthday: isoDate.optional().nullable(),
  avatarColor: z.string().trim().max(20).optional().nullable(),
});

export const createContactBodySchema = contactFieldsSchema;
export type CreateContactBody = z.output<typeof createContactBodySchema>;

export const updateContactBodySchema = contactFieldsSchema.partial().extend({
  archived: z.boolean().optional(),
});
export type UpdateContactBody = z.output<typeof updateContactBodySchema>;

export const crmContactListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(200).optional(),
  scope: z.enum(['mine', 'all']).default('all'),
  lifecycle: contactLifecycleSchema.optional(),
  archived: z.coerce.boolean().optional(),
  sort: z.enum(['updated', 'created', 'name', 'score', 'follow_up']).default('updated'),
  leadSource: z.string().trim().max(120).optional(),
  department: z.string().trim().max(120).optional(),
  countryCode: z.string().trim().max(2).optional(),
  tag: z.string().trim().max(60).optional(),
  listId: z.string().uuid().optional(),
  minScore: z.coerce.number().int().min(0).max(100).optional(),
  hasEmail: z.coerce.boolean().optional(),
  doNotEmail: z.coerce.boolean().optional(),
  companyId: z.string().uuid().optional(),
  ownerUserId: z.string().uuid().optional(),
  lastActivity: z.enum(['7d', '30d', '90d', 'stale']).optional(),
});
export type CrmContactListQuery = z.output<typeof crmContactListQuerySchema>;

export const contactBulkBodySchema = z.object({
  contactIds: z.array(z.string().uuid()).min(1).max(200),
  action: z.enum(['archive', 'restore', 'assign_owner', 'set_lifecycle', 'add_tags']),
  ownerUserId: z.string().uuid().optional(),
  lifecycleStatus: contactLifecycleSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});
export type ContactBulkBody = z.output<typeof contactBulkBodySchema>;

export const contactMergeBodySchema = z.object({
  winnerId: z.string().uuid(),
  loserId: z.string().uuid(),
});
export type ContactMergeBody = z.output<typeof contactMergeBodySchema>;

export const contactNoteBodySchema = z.object({
  body: z.string().trim().min(1).max(8000),
});
export type ContactNoteBody = z.output<typeof contactNoteBodySchema>;

export const contactListFilterSchema = z.object({
  lifecycle: contactLifecycleSchema.optional(),
  leadSource: z.string().trim().max(120).optional(),
  department: z.string().trim().max(120).optional(),
  countryCode: z.string().trim().max(2).optional(),
  tag: z.string().trim().max(60).optional(),
  minScore: z.number().int().min(0).max(100).optional(),
});
export type ContactListFilter = z.output<typeof contactListFilterSchema>;

export const createContactListBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).optional().nullable(),
  kind: z.enum(['static', 'dynamic']).default('static'),
  filter: contactListFilterSchema.optional().nullable(),
  color: z.string().trim().max(20).optional().nullable(),
  contactIds: z.array(z.string().uuid()).max(500).optional(),
});
export type CreateContactListBody = z.output<typeof createContactListBodySchema>;

export const updateContactListBodySchema = createContactListBodySchema.partial();
export type UpdateContactListBody = z.output<typeof updateContactListBodySchema>;

export const contactImportRowSchema = contactFieldsSchema.extend({
  companyName: z.string().trim().max(200).optional().nullable(),
});
export type ContactImportRow = z.output<typeof contactImportRowSchema>;

export const contactImportBodySchema = z.object({
  mode: z.enum(['preview', 'commit']).default('preview'),
  duplicateStrategy: z.enum(['skip', 'update']).default('skip'),
  fileName: z.string().trim().max(255).optional(),
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(2000),
});
export type ContactImportBody = z.output<typeof contactImportBodySchema>;
