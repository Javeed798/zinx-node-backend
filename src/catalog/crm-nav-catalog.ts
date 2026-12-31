import type { NavCatalogNode } from './nav-catalog.js';

function mod(
  slug: string,
  name: string,
  href: string,
  icon: string,
): NavCatalogNode {
  return { type: 'module', slug, name, href, icon };
}

function sub(
  slug: string,
  name: string,
  icon: string,
  children: readonly NavCatalogNode[],
): NavCatalogNode {
  return { type: 'subsidebar', slug, name, icon, children };
}

/**
 * CRM sidebar children: subsidebars and modules seeded under the `crm` product sidebar.
 * Only modules with a working desk are listed; unfinished ideas live in {@link CRM_RETIRED_SLUGS}.
 * Order follows what you create first: dashboard, lead sources, leads, companies, contacts,
 * pipelines, deals, then activity, products, quotes, marketing, success, and settings.
 */
export const CRM_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('crm.sub.overview', 'Sales Hub', 'layout-dashboard', [
    mod('crm.overview.home', 'Dashboard', '/crm/overview', 'layout-dashboard'),
    mod('crm.communication.templates', 'Templates', '/crm/communication/templates', 'mail'),
    mod('crm.communication.sequences', 'Sequences', '/crm/communication/sequences', 'repeat'),
    mod('crm.accelerator.worklist', 'Sales Accelerator', '/crm/accelerator/worklist', 'zap'),
    mod('crm.deals.forecast', 'Forecast', '/crm/deals/forecast', 'trending-up'),
    mod('crm.analytics.goals', 'Goals & Quotas', '/crm/analytics/goals', 'target'),
    mod('crm.analytics.leaderboard', 'Leaderboard', '/crm/analytics/leaderboard', 'trophy'),
  ]),
  sub('crm.sub.leads', 'Leads', 'user-plus', [
    mod('crm.leads.sources', 'Lead Sources', '/crm/leads/sources', 'git-branch'),
    mod('crm.leads.new', 'New Leads', '/crm/leads/new', 'sparkles'),
    mod('crm.leads.all', 'All Leads', '/crm/leads/all', 'users'),
    mod('crm.leads.contacted', 'Contacted', '/crm/leads/contacted', 'phone'),
    mod('crm.leads.qualified', 'Qualified', '/crm/leads/qualified', 'check-circle'),
    mod('crm.leads.converted', 'Converted', '/crm/leads/converted', 'arrow-right-circle'),
    mod('crm.leads.unqualified', 'Unqualified', '/crm/leads/unqualified', 'x-circle'),
  ]),
  sub('crm.sub.companies', 'Companies', 'building', [
    mod('crm.companies.all', 'All Companies', '/crm/companies/all', 'building'),
    mod('crm.companies.mine', 'My Companies', '/crm/companies/mine', 'building'),
    mod('crm.companies.prospects', 'Prospects', '/crm/companies/prospects', 'binoculars'),
    mod('crm.companies.customers', 'Customers', '/crm/companies/customers', 'badge-check'),
    mod('crm.companies.partners', 'Partners', '/crm/companies/partners', 'link'),
    mod('crm.companies.key-accounts', 'Key Accounts', '/crm/companies/key-accounts', 'star'),
    mod('crm.companies.archived', 'Archived', '/crm/companies/archived', 'archive'),
  ]),
  sub('crm.sub.contacts', 'Contacts', 'contact', [
    mod('crm.contacts.all', 'All Contacts', '/crm/contacts/all', 'users'),
    mod('crm.contacts.mine', 'My Contacts', '/crm/contacts/mine', 'user'),
    mod('crm.contacts.recent', 'Recently Added', '/crm/contacts/recent', 'clock'),
    mod('crm.contacts.leads', 'Leads', '/crm/contacts/leads', 'user-plus'),
    mod('crm.contacts.prospects', 'Prospects', '/crm/contacts/prospects', 'user-search'),
    mod('crm.contacts.customers', 'Customers', '/crm/contacts/customers', 'user-check'),
    mod('crm.contacts.partners', 'Partners', '/crm/contacts/partners', 'handshake'),
    mod('crm.partners.portal', 'Partner portal', '/crm/partners/portal', 'globe'),
    mod('crm.contacts.lists', 'Lists & Segments', '/crm/contacts/lists', 'list'),
    mod('crm.contacts.import-export', 'Import & Export', '/crm/contacts/import-export', 'download'),
    mod('crm.contacts.archived', 'Archived', '/crm/contacts/archived', 'archive'),
  ]),
  sub('crm.sub.pipelines', 'Pipelines', 'git-merge', [
    mod('crm.pipelines.board', 'Pipeline Board', '/crm/pipelines/board', 'columns-3'),
    mod('crm.pipelines.sales', 'Sales Pipeline', '/crm/pipelines/sales', 'kanban'),
  ]),
  sub('crm.sub.deals', 'Deals', 'handshake', [
    mod('crm.deals.all', 'All Deals', '/crm/deals/all', 'layers'),
    mod('crm.deals.mine', 'My Deals', '/crm/deals/mine', 'user'),
    mod('crm.deals.open', 'Open Deals', '/crm/deals/open', 'folder-open'),
    mod('crm.deals.won', 'Won Deals', '/crm/deals/won', 'trophy'),
    mod('crm.deals.lost', 'Lost Deals', '/crm/deals/lost', 'ban'),
    mod('crm.deals.archived', 'Archived', '/crm/deals/archived', 'archive'),
  ]),
  sub('crm.sub.activities', 'Activities', 'activity', [
    mod('crm.activities.all', 'All Activities', '/crm/activities/all', 'activity'),
    mod('crm.activities.tasks', 'Tasks', '/crm/activities/tasks', 'check-square'),
    mod('crm.activities.calls', 'Calls', '/crm/activities/calls', 'phone'),
    mod('crm.activities.emails', 'Emails', '/crm/activities/emails', 'mail'),
    mod('crm.activities.meetings', 'Meetings', '/crm/activities/meetings', 'video'),
    mod('crm.activities.notes', 'Notes', '/crm/activities/notes', 'sticky-note'),
    mod('crm.activities.follow-ups', 'Follow-ups', '/crm/activities/follow-ups', 'bell'),
    mod('crm.communication.scheduler', 'Scheduler', '/crm/communication/scheduler', 'calendar'),
    mod('crm.communication.call-logs', 'Call logs', '/crm/communication/call-logs', 'headphones'),
    mod('crm.communication.email', 'Email log', '/crm/communication/email', 'mail'),
    mod('crm.communication.history', 'Conversation history', '/crm/communication/history', 'mail'),
  ]),
  sub('crm.sub.products', 'Products & Pricing', 'package', [
    mod('crm.products.categories', 'Categories', '/crm/products/categories', 'tag'),
    mod('crm.products.catalog', 'Products', '/crm/products/catalog', 'box'),
    mod('crm.products.price-books', 'Price books', '/crm/products/price-books', 'tag'),
    mod('crm.products.packages', 'Packages', '/crm/products/packages', 'box'),
    mod('crm.products.discounts', 'Discounts', '/crm/products/discounts', 'tag'),
  ]),
  sub('crm.sub.revenue', 'Quotes & Revenue', 'receipt', [
    mod('crm.revenue.quotes', 'Quotes', '/crm/revenue/quotes', 'file-text'),
    mod('crm.revenue.proposals', 'Proposals', '/crm/revenue/proposals', 'file-text'),
    mod('crm.revenue.approvals', 'Quote Approvals', '/crm/revenue/approvals', 'check-circle'),
    mod('crm.revenue.contracts', 'Contracts', '/crm/revenue/contracts', 'file-text'),
    mod('crm.revenue.invoices', 'Invoices', '/crm/revenue/invoices', 'receipt'),
  ]),
  sub('crm.sub.marketing', 'Marketing', 'megaphone', [
    mod('crm.marketing.forms', 'Forms', '/crm/marketing/forms', 'file-input'),
    mod('crm.marketing.landing-pages', 'Landing pages', '/crm/marketing/landing-pages', 'layout-dashboard'),
    mod('crm.marketing.lead-capture', 'Lead Capture', '/crm/marketing/lead-capture', 'magnet'),
    mod('crm.marketing.audiences', 'Audiences', '/crm/marketing/audiences', 'users'),
    mod('crm.marketing.campaigns', 'Campaigns', '/crm/marketing/campaigns', 'flag'),
    mod('crm.marketing.email-campaigns', 'Email campaigns', '/crm/marketing/email-campaigns', 'mail'),
    mod('crm.marketing.attribution', 'Attribution', '/crm/marketing/attribution', 'tag'),
  ]),
  sub('crm.sub.success', 'Customer Success', 'heart-handshake', [
    mod('crm.success.overview', 'Customer Overview', '/crm/success/overview', 'layout-dashboard'),
    mod('crm.success.onboarding', 'Onboarding', '/crm/success/onboarding', 'rocket'),
    mod('crm.success.health', 'Accounts Health', '/crm/success/health', 'heart-pulse'),
    mod('crm.success.renewals', 'Renewals', '/crm/success/renewals', 'repeat'),
    mod('crm.success.churn', 'Churn watch', '/crm/success/churn', 'activity'),
    mod('crm.success.upsell', 'Upsell', '/crm/success/upsell', 'repeat'),
    mod('crm.success.feedback', 'Feedback', '/crm/success/feedback', 'star'),
  ]),
  sub('crm.sub.analytics', 'Analytics & Reports', 'bar-chart', [
    mod('crm.analytics.sales', 'Sales Performance', '/crm/analytics/sales', 'trending-up'),
    mod('crm.analytics.pipeline', 'Pipeline Analytics', '/crm/analytics/pipeline', 'git-merge'),
    mod('crm.analytics.conversion', 'Lead Conversion', '/crm/analytics/conversion', 'filter'),
    mod('crm.analytics.revenue', 'Revenue Reports', '/crm/analytics/revenue', 'dollar-sign'),
    mod('crm.analytics.campaigns', 'Campaign reports', '/crm/analytics/campaigns', 'file-text'),
    mod('crm.analytics.custom', 'Custom reports', '/crm/analytics/custom', 'file-text'),
  ]),
  sub('crm.sub.settings', 'CRM Settings', 'settings', [
    mod('crm.settings.general', 'General', '/crm/settings/general', 'settings'),
    mod('crm.settings.pipelines', 'Pipelines & Stages', '/crm/settings/pipelines', 'kanban'),
    mod('crm.settings.territories', 'Territories', '/crm/settings/territories', 'map'),
    mod('crm.settings.fields', 'Custom fields', '/crm/settings/fields', 'list'),
    mod('crm.settings.scoring', 'Lead scoring', '/crm/settings/scoring', 'star'),
    mod('crm.automation.assignment', 'Assignment Rules', '/crm/automation/assignment', 'user-cog'),
  ]),
];

/** CRM nav slugs that are no longer shown (legacy or not yet built). Deactivated on seed; grants are kept. */
export const CRM_RETIRED_SLUGS = [
  'crm.sales',
  'crm.inbox',
  'crm.directory',
  'crm.conversations',
  'crm.messenger',
  'crm.quotes',
  'crm.leads',
  'crm.deals',
  'crm.activities',
  'crm.contacts',
  'crm.companies',
  'crm.sub.communication',
  'crm.marketing.segments',
  'crm.revenue.orders',
  'crm.revenue.payments',
  'crm.revenue.subscriptions',
  'crm.sub.automation',
  'crm.automation.workflows',
  'crm.automation.lead-routing',
  'crm.automation.deals',
  'crm.automation.email',
  'crm.automation.history',
  'crm.analytics.activity',
  'crm.analytics.forecast',
  'crm.settings.properties',
  'crm.settings.assignment',
  'crm.settings.permissions',
  'crm.settings.email-calendar',
  'crm.settings.integrations',
  'crm.settings.data',
] as const;
