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

/** CRM sidebar children: subsidebars and modules seeded under the `crm` product sidebar. */
export const CRM_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('crm.sub.overview', 'Overview', 'layout-dashboard', [
    mod('crm.overview.home', 'Overview', '/crm/overview', 'layout-dashboard'),
  ]),
  sub('crm.sub.contacts', 'Contacts', 'contact', [
    mod('crm.contacts.all', 'All Contacts', '/crm/contacts/all', 'users'),
    mod('crm.contacts.mine', 'My Contacts', '/crm/contacts/mine', 'user'),
    mod('crm.contacts.recent', 'Recently Added', '/crm/contacts/recent', 'clock'),
    mod('crm.contacts.leads', 'Leads', '/crm/contacts/leads', 'user-plus'),
    mod('crm.contacts.prospects', 'Prospects', '/crm/contacts/prospects', 'user-search'),
    mod('crm.contacts.customers', 'Customers', '/crm/contacts/customers', 'user-check'),
    mod('crm.contacts.partners', 'Partners', '/crm/contacts/partners', 'handshake'),
    mod('crm.contacts.archived', 'Archived', '/crm/contacts/archived', 'archive'),
    mod('crm.contacts.lists', 'Lists & Segments', '/crm/contacts/lists', 'list'),
    mod('crm.contacts.import-export', 'Import & Export', '/crm/contacts/import-export', 'download'),
  ]),
  sub('crm.sub.companies', 'Companies', 'building', [
    mod('crm.companies.all', 'All Companies', '/crm/companies/all', 'building'),
    mod('crm.companies.mine', 'My Companies', '/crm/companies/mine', 'building'),
    mod('crm.companies.customers', 'Customers', '/crm/companies/customers', 'badge-check'),
    mod('crm.companies.prospects', 'Prospects', '/crm/companies/prospects', 'binoculars'),
    mod('crm.companies.partners', 'Partners', '/crm/companies/partners', 'link'),
    mod('crm.companies.key-accounts', 'Key Accounts', '/crm/companies/key-accounts', 'star'),
    mod('crm.companies.archived', 'Archived', '/crm/companies/archived', 'archive'),
  ]),
  sub('crm.sub.leads', 'Leads', 'user-plus', [
    mod('crm.leads.all', 'All Leads', '/crm/leads/all', 'users'),
    mod('crm.leads.new', 'New Leads', '/crm/leads/new', 'sparkles'),
    mod('crm.leads.contacted', 'Contacted', '/crm/leads/contacted', 'phone'),
    mod('crm.leads.qualified', 'Qualified', '/crm/leads/qualified', 'check-circle'),
    mod('crm.leads.unqualified', 'Unqualified', '/crm/leads/unqualified', 'x-circle'),
    mod('crm.leads.converted', 'Converted', '/crm/leads/converted', 'arrow-right-circle'),
    mod('crm.leads.sources', 'Lead Sources', '/crm/leads/sources', 'git-branch'),
  ]),
  sub('crm.sub.deals', 'Deals', 'handshake', [
    mod('crm.deals.all', 'All Deals', '/crm/deals/all', 'layers'),
    mod('crm.deals.mine', 'My Deals', '/crm/deals/mine', 'user'),
    mod('crm.deals.open', 'Open Deals', '/crm/deals/open', 'folder-open'),
    mod('crm.deals.won', 'Won Deals', '/crm/deals/won', 'trophy'),
    mod('crm.deals.lost', 'Lost Deals', '/crm/deals/lost', 'ban'),
    mod('crm.deals.forecast', 'Forecast', '/crm/deals/forecast', 'trending-up'),
    mod('crm.deals.archived', 'Archived', '/crm/deals/archived', 'archive'),
  ]),
  sub('crm.sub.pipelines', 'Pipelines', 'git-merge', [
    mod('crm.pipelines.board', 'Pipeline Board', '/crm/pipelines/board', 'columns-3'),
    mod('crm.pipelines.sales', 'Sales Pipeline', '/crm/pipelines/sales', 'kanban'),
  ]),
  sub('crm.sub.activities', 'Activities', 'activity', [
    mod('crm.activities.all', 'All Activities', '/crm/activities/all', 'activity'),
    mod('crm.activities.calls', 'Calls', '/crm/activities/calls', 'phone'),
    mod('crm.activities.emails', 'Emails', '/crm/activities/emails', 'mail'),
    mod('crm.activities.meetings', 'Meetings', '/crm/activities/meetings', 'video'),
    mod('crm.activities.notes', 'Notes', '/crm/activities/notes', 'sticky-note'),
    mod('crm.activities.tasks', 'Tasks', '/crm/activities/tasks', 'check-square'),
    mod('crm.activities.follow-ups', 'Follow-ups', '/crm/activities/follow-ups', 'bell'),
  ]),
  sub('crm.sub.communication', 'Communication', 'message-square', [
    mod('crm.communication.email', 'Email', '/crm/communication/email', 'mail'),
    mod('crm.communication.templates', 'Email Templates', '/crm/communication/templates', 'file-text'),
    mod('crm.communication.sequences', 'Sequences', '/crm/communication/sequences', 'repeat'),
    mod('crm.communication.call-logs', 'Call Logs', '/crm/communication/call-logs', 'phone-call'),
    mod('crm.communication.scheduler', 'Meeting Scheduler', '/crm/communication/scheduler', 'calendar'),
    mod('crm.communication.history', 'Communication History', '/crm/communication/history', 'history'),
  ]),
  sub('crm.sub.marketing', 'Marketing', 'megaphone', [
    mod('crm.marketing.campaigns', 'Campaigns', '/crm/marketing/campaigns', 'flag'),
    mod('crm.marketing.email-campaigns', 'Email Campaigns', '/crm/marketing/email-campaigns', 'send'),
    mod('crm.marketing.forms', 'Forms', '/crm/marketing/forms', 'file-input'),
    mod('crm.marketing.landing-pages', 'Landing Pages', '/crm/marketing/landing-pages', 'layout'),
    mod('crm.marketing.audiences', 'Audiences', '/crm/marketing/audiences', 'users'),
    mod('crm.marketing.segments', 'Segments', '/crm/marketing/segments', 'pie-chart'),
    mod('crm.marketing.lead-capture', 'Lead Capture', '/crm/marketing/lead-capture', 'magnet'),
    mod('crm.marketing.attribution', 'Attribution', '/crm/marketing/attribution', 'share-2'),
  ]),
  sub('crm.sub.products', 'Products & Pricing', 'package', [
    mod('crm.products.catalog', 'Products', '/crm/products/catalog', 'box'),
    mod('crm.products.categories', 'Product Categories', '/crm/products/categories', 'folder'),
    mod('crm.products.price-books', 'Price Books', '/crm/products/price-books', 'book'),
    mod('crm.products.packages', 'Packages', '/crm/products/packages', 'package'),
    mod('crm.products.discounts', 'Discounts', '/crm/products/discounts', 'percent'),
  ]),
  sub('crm.sub.revenue', 'Quotes & Revenue', 'receipt', [
    mod('crm.revenue.quotes', 'Quotes', '/crm/revenue/quotes', 'file-text'),
    mod('crm.revenue.proposals', 'Proposals', '/crm/revenue/proposals', 'file-signature'),
    mod('crm.revenue.contracts', 'Contracts', '/crm/revenue/contracts', 'file-check'),
    mod('crm.revenue.orders', 'Orders', '/crm/revenue/orders', 'shopping-cart'),
    mod('crm.revenue.invoices', 'Invoices', '/crm/revenue/invoices', 'receipt'),
    mod('crm.revenue.payments', 'Payments', '/crm/revenue/payments', 'credit-card'),
    mod('crm.revenue.subscriptions', 'Subscriptions', '/crm/revenue/subscriptions', 'refresh-cw'),
  ]),
  sub('crm.sub.success', 'Customer Success', 'heart-handshake', [
    mod('crm.success.overview', 'Customer Overview', '/crm/success/overview', 'layout-dashboard'),
    mod('crm.success.health', 'Accounts Health', '/crm/success/health', 'heart-pulse'),
    mod('crm.success.onboarding', 'Onboarding', '/crm/success/onboarding', 'rocket'),
    mod('crm.success.renewals', 'Renewals', '/crm/success/renewals', 'calendar-check'),
    mod('crm.success.upsell', 'Upsell Opportunities', '/crm/success/upsell', 'trending-up'),
    mod('crm.success.churn', 'Churn Risks', '/crm/success/churn', 'alert-triangle'),
    mod('crm.success.feedback', 'Customer Feedback', '/crm/success/feedback', 'message-circle'),
  ]),
  sub('crm.sub.automation', 'Automation', 'zap', [
    mod('crm.automation.workflows', 'Workflows', '/crm/automation/workflows', 'workflow'),
    mod('crm.automation.lead-routing', 'Lead Routing', '/crm/automation/lead-routing', 'route'),
    mod('crm.automation.assignment', 'Assignment Rules', '/crm/automation/assignment', 'user-cog'),
    mod('crm.automation.deals', 'Deal Automation', '/crm/automation/deals', 'handshake'),
    mod('crm.automation.email', 'Email Automation', '/crm/automation/email', 'mail'),
    mod('crm.automation.history', 'Automation History', '/crm/automation/history', 'history'),
  ]),
  sub('crm.sub.analytics', 'Analytics & Reports', 'bar-chart', [
    mod('crm.analytics.sales', 'Sales Performance', '/crm/analytics/sales', 'trending-up'),
    mod('crm.analytics.pipeline', 'Pipeline Analytics', '/crm/analytics/pipeline', 'git-merge'),
    mod('crm.analytics.revenue', 'Revenue Reports', '/crm/analytics/revenue', 'dollar-sign'),
    mod('crm.analytics.conversion', 'Lead Conversion', '/crm/analytics/conversion', 'filter'),
    mod('crm.analytics.campaigns', 'Campaign Performance', '/crm/analytics/campaigns', 'megaphone'),
    mod('crm.analytics.activity', 'Activity Reports', '/crm/analytics/activity', 'activity'),
    mod('crm.analytics.forecast', 'Forecast Reports', '/crm/analytics/forecast', 'line-chart'),
    mod('crm.analytics.custom', 'Custom Reports', '/crm/analytics/custom', 'file-bar-chart'),
  ]),
  sub('crm.sub.settings', 'CRM Settings', 'settings', [
    mod('crm.settings.general', 'General', '/crm/settings/general', 'settings'),
    mod('crm.settings.pipelines', 'Pipelines & Stages', '/crm/settings/pipelines', 'kanban'),
    mod('crm.settings.fields', 'Custom Fields', '/crm/settings/fields', 'sliders'),
    mod('crm.settings.properties', 'Properties', '/crm/settings/properties', 'tags'),
    mod('crm.settings.scoring', 'Lead Scoring', '/crm/settings/scoring', 'target'),
    mod('crm.settings.assignment', 'Assignment Rules', '/crm/settings/assignment', 'user-cog'),
    mod('crm.settings.territories', 'Teams & Territories', '/crm/settings/territories', 'map'),
    mod('crm.settings.permissions', 'Permissions', '/crm/settings/permissions', 'shield'),
    mod('crm.settings.email-calendar', 'Email & Calendar', '/crm/settings/email-calendar', 'mail'),
    mod('crm.settings.integrations', 'Integrations', '/crm/settings/integrations', 'plug'),
    mod('crm.settings.data', 'Data Management', '/crm/settings/data', 'database'),
  ]),
];

/** Legacy CRM nav slugs replaced by the expanded catalog (deactivated on seed). */
export const CRM_RETIRED_SLUGS = [
  'crm.sales',
  'crm.inbox',
  'crm.directory',
  'crm.conversations',
  'crm.messenger',
  'crm.help-center',
  'crm.quotes',
  'crm.leads',
  'crm.deals',
  'crm.activities',
  'crm.contacts',
  'crm.companies',
] as const;
