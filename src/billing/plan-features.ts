import { planRank, type PlanId } from './catalog.js';

export type PlanFeature = {
  readonly slug: string;
  readonly label: string;
  readonly minPlan: PlanId;
  readonly workspacePath: string;
  readonly apiPrefixes: readonly string[];
};

/**
 * Screens inside a licensed product that stay closed until a higher plan.
 * Keep this list aligned with `holqen-frontend/lib/billing/plan-features.ts`.
 * Shared APIs used by an open screen stay ungated (workspace files, project records, people timesheets).
 */
export const PLAN_FEATURES: readonly PlanFeature[] = [
  // Work — Growth
  feature('work.gantt', 'Gantt', 'growth', '/work/gantt'),
  feature('work.timeline', 'Timeline', 'growth', '/work/timeline'),
  feature('work.whiteboards', 'Whiteboards', 'growth', '/work/whiteboards', ['whiteboards', 'whiteboard-templates']),
  feature('work.files', 'File storage', 'growth', '/work/files'),
  feature('work.timesheets', 'Timesheets', 'growth', '/work/timesheets'),
  feature('work.project-accounting', 'Project accounting', 'growth', '/work/project-accounting', ['project-accounting']),
  feature('work.sprints', 'Sprints', 'growth', '/work/sprints', ['sprints']),
  feature('work.backlog', 'Backlog', 'growth', '/work/backlog', ['backlog']),
  feature('work.releases', 'Releases', 'growth', '/work/releases'),

  // CRM — Growth
  feature('crm.accelerator.worklist', 'Sales Accelerator', 'growth', '/crm/accelerator', ['crm/sales/worklist']),
  feature('crm.communication.sequences', 'Sequences', 'growth', '/crm/communication/sequences', ['crm/sales/sequences', 'crm/sales/enrollments']),
  feature('crm.deals.forecast', 'Forecast', 'growth', '/crm/deals/forecast', ['crm/sales/forecast']),
  feature('crm.analytics.goals', 'Goals & Quotas', 'growth', '/crm/analytics/goals', ['crm/sales/goals']),
  feature('crm.analytics.leaderboard', 'Leaderboard', 'growth', '/crm/analytics/leaderboard', ['crm/sales/leaderboard']),
  feature('crm.contacts.partners', 'Contact partners', 'growth', '/crm/contacts/partners'),
  feature('crm.partners.portal', 'Partner portal', 'growth', '/crm/partners', ['partners']),
  feature('crm.contacts.lists', 'Lists & Segments', 'growth', '/crm/contacts/lists', ['crm/contacts/segments']),
  feature('crm.contacts.import-export', 'Import & Export', 'growth', '/crm/contacts/import-export', ['crm/contacts/import', 'crm/contacts/export']),
  feature('crm.companies.partners', 'Company partners', 'growth', '/crm/companies/partners'),
  feature('crm.companies.key-accounts', 'Key Accounts', 'growth', '/crm/companies/key-accounts'),
  feature('crm.leads.sources', 'Lead Sources', 'growth', '/crm/leads/sources'),
  feature('crm.products.catalog', 'Products', 'growth', '/crm/products'),
  feature('crm.revenue', 'Quotes and invoices', 'growth', '/crm/revenue'),
  feature('crm.revenue.quotes', 'Quotes', 'growth', '/crm/revenue/quotes', ['crm/quotes']),
  feature('crm.revenue.proposals', 'Proposals', 'scale', '/crm/revenue/proposals', ['crm/proposals']),
  feature('crm.revenue.approvals', 'Quote Approvals', 'growth', '/crm/revenue/approvals'),
  feature('crm.revenue.invoices', 'CRM invoices', 'growth', '/crm/revenue/invoices', ['crm/invoices']),
  feature('crm.automation.assignment', 'Assignment Rules', 'growth', '/crm/automation/assignment', ['crm/assignment-rules']),

  // CRM — Scale
  feature('crm.sub.marketing', 'Marketing', 'scale', '/crm/marketing'),
  feature('crm.marketing.campaigns', 'Campaigns', 'scale', '/crm/marketing/campaigns', ['crm/campaigns']),
  feature('crm.marketing.email-campaigns', 'Email campaigns', 'scale', '/crm/marketing/email-campaigns', ['crm/email-campaigns', 'crm/marketing/dispatch']),
  feature('crm.marketing.forms', 'Forms', 'scale', '/crm/marketing/forms', ['crm/lead-forms']),
  feature('crm.marketing.lead-capture', 'Lead Capture', 'scale', '/crm/marketing/lead-capture'),
  feature('crm.marketing.landing-pages', 'Landing pages', 'scale', '/crm/marketing/landing-pages', ['crm/landing-pages']),
  feature('crm.revenue.contracts', 'Contracts', 'scale', '/crm/revenue/contracts', ['crm/legal-contracts']),
  feature('crm.marketing.audiences', 'Audiences', 'scale', '/crm/marketing/audiences', ['crm/audiences']),
  feature('crm.marketing.attribution', 'Attribution', 'scale', '/crm/marketing/attribution', ['crm/attribution']),
  feature('crm.success.renewals', 'Renewals', 'scale', '/crm/success/renewals', ['crm/renewals']),
  feature('crm.success.churn', 'Churn watch', 'scale', '/crm/success/churn', ['crm/churn']),
  feature('crm.products.price-books', 'Price books', 'scale', '/crm/products/price-books', ['crm/price-books']),
  feature('crm.products.packages', 'Packages', 'scale', '/crm/products/packages', ['crm/packages']),
  feature('crm.products.discounts', 'Discounts', 'scale', '/crm/products/discounts', ['crm/discounts']),
  feature('crm.communication.templates', 'Templates', 'scale', '/crm/communication/templates', ['crm/templates']),
  feature('crm.settings.territories', 'Territories', 'scale', '/crm/settings/territories', ['crm/territories']),
  feature('crm.success.upsell', 'Upsell', 'scale', '/crm/success/upsell', ['crm/upsell']),
  feature('crm.success.feedback', 'Feedback', 'scale', '/crm/success/feedback', ['crm/nps']),
  feature('crm.communication.call-logs', 'Call logs', 'scale', '/crm/communication/call-logs', ['crm/call-logs']),
  feature('crm.settings.scoring', 'Lead scoring', 'scale', '/crm/settings/scoring', ['crm/scoring']),
  feature('crm.products.categories', 'Categories', 'scale', '/crm/products/categories', ['crm/categories']),
  feature('crm.settings.fields', 'Custom fields', 'scale', '/crm/settings/fields', ['crm/fields']),
  feature('crm.communication.email', 'Email log', 'scale', '/crm/communication/email', ['crm/emails']),
  feature('crm.communication.scheduler', 'Scheduler', 'scale', '/crm/communication/scheduler', ['crm/scheduler']),
  feature('crm.analytics.custom', 'Custom reports', 'scale', '/crm/analytics/custom', ['crm/saved-reports']),
  feature('crm.communication.history', 'Conversation history', 'scale', '/crm/communication/history', ['crm/conversations']),
  feature('crm.analytics.campaigns', 'Campaign reports', 'scale', '/crm/analytics/campaigns', ['crm/campaign-reports']),
  feature('crm.sub.success', 'Customer Success', 'scale', '/crm/success', ['crm/success']),
  feature('crm.success.overview', 'Customer Overview', 'scale', '/crm/success/overview', ['crm/success']),
  feature('crm.success.health', 'Accounts Health', 'scale', '/crm/success/health'),
  feature('crm.success.onboarding', 'Customer onboarding', 'scale', '/crm/success/onboarding'),
  feature('crm.sub.analytics', 'Analytics & Reports', 'scale', '/crm/analytics', ['crm/reports']),
  feature('crm.analytics.sales', 'Sales Performance', 'scale', '/crm/analytics/sales', ['crm/reports']),
  feature('crm.analytics.pipeline', 'Pipeline Analytics', 'scale', '/crm/analytics/pipeline'),
  feature('crm.analytics.revenue', 'Revenue Reports', 'scale', '/crm/analytics/revenue'),
  feature('crm.analytics.conversion', 'Lead Conversion', 'scale', '/crm/analytics/conversion'),

  // People — Scale
  feature('people.my-onboarding', 'My onboarding', 'scale', '/people/onboarding/mine'),
  feature('people.my-offboarding', 'My offboarding', 'scale', '/people/offboarding/mine'),
  feature('people.my-resources', 'My resources', 'scale', '/people/resources'),
  feature('people.preboarding', 'Pre-boarding', 'scale', '/people/preboarding', ['people/preboarding']),
  feature('people.onboarding', 'Onboarding', 'scale', '/people/onboarding', ['people/onboarding']),
  feature('people.buddies', 'Buddies', 'scale', '/people/buddies', ['people/buddies']),
  feature('people.probation', 'Probation', 'scale', '/people/probation', ['people/probation']),
  feature('people.transfers', 'Transfers', 'scale', '/people/transfers', ['people/transfers']),
  feature('people.promotions', 'Promotions', 'scale', '/people/promotions', ['people/promotions']),
  feature('people.offboarding', 'Offboarding', 'scale', '/people/offboarding', ['people/offboarding']),
  feature('people.exit-interviews', 'Exit interviews', 'scale', '/people/exit-interviews', ['people/exit-interviews']),
  feature('people.settlements', 'Final settlements', 'scale', '/people/settlements', ['people/settlements']),
  feature('people.shifts', 'Shifts', 'scale', '/people/shifts', ['people/shifts']),
  feature('people.timesheets', 'People timesheets', 'scale', '/people/timesheets'),
  feature('people.overtime', 'Overtime', 'scale', '/people/overtime', ['people/overtime']),
  feature('people.recruit.assessments', 'Assessments', 'scale', '/people/recruiting/assessments', ['people/recruit/assessments']),
  feature('people.recruit.talent', 'Talent pools', 'scale', '/people/recruiting/talent', ['people/recruit/talent']),
  feature('people.recruit.analytics', 'Hiring analytics', 'scale', '/people/recruiting/analytics', ['people/recruit/analytics', 'people/recruit/sla']),
  feature('people.recruit.diversity', 'Diversity reports', 'scale', '/people/recruiting/diversity', ['people/recruit/diversity']),
  feature('people.skills', 'Skills', 'scale', '/people/skills', ['people/skills']),
  feature('people.succession', 'Succession', 'scale', '/people/succession', ['people/succession']),
  feature('people.learning-home', 'Courses', 'scale', '/people/learning', ['people/learning']),
  feature('people.auto-assign', 'Auto-assign rules', 'scale', '/people/auto-assign', ['people/auto-assign']),
  feature('people.compensation', 'Compensation', 'scale', '/people/compensation', ['people/compensation']),
  feature('people.pay-grades', 'Pay grades', 'scale', '/people/pay-grades', ['people/pay-grades']),
  feature('people.payroll', 'Payroll', 'scale', '/people/payroll', ['people/payroll']),
  feature('people.payslips', 'Payslips', 'scale', '/people/payslips', ['people/payslips']),
  feature('people.loans', 'Loans & advances', 'scale', '/people/loans', ['people/loans']),
  feature('people.benefits', 'Benefits', 'scale', '/people/benefits', ['people/benefits']),
  feature('people.expenses', 'Expenses', 'scale', '/people/expenses', ['people/expenses']),
  feature('people.travel', 'Travel', 'scale', '/people/travel', ['people/travel']),
  feature('people.contracts', 'Contracts', 'scale', '/people/contracts', ['people/contracts']),
  feature('people.letters', 'Letters', 'scale', '/people/letters', ['people/letters']),
  feature('people.assets-home', 'Assets', 'scale', '/people/assets', ['people/assets']),
  feature('people.engagement-home', 'Engagement', 'scale', '/people/engagement', ['people/engagement']),
  feature('people.cases', 'Cases', 'scale', '/people/cases', ['people/cases']),
  feature('people.compliance-home', 'Compliance', 'scale', '/people/compliance', ['people/compliance']),
  feature('people.audit', 'Audit trail', 'scale', '/people/audit', ['people/audit']),
  feature('people.workforce-analytics', 'Workforce analytics', 'scale', '/people/workforce-analytics', ['people/workforce']),
  feature('people.headcount', 'Headcount', 'scale', '/people/headcount', ['people/headcount']),
  feature('people.manpower', 'Manpower planning', 'scale', '/people/manpower', ['people/manpower-plans', 'people/manpower']),
  feature('people.headcount-budget', 'Headcount budget', 'scale', '/people/headcount-budget'),
  feature('people.bulk-updates', 'Bulk updates', 'scale', '/people/bulk-updates', ['people/bulk-updates']),

  // Sales — Scale
  feature('sales.deliveries', 'Deliveries', 'scale', '/sales/deliveries', ['sales/deliveries']),
  feature('sales.deliveries.waves', 'Pick & pack', 'scale', '/sales/waves', ['sales/waves']),
  feature('sales.payments.gateways', 'Online payments', 'scale', '/sales/payment-gateways', ['sales/payment-gateways']),
  feature('sales.subscriptions', 'Subscriptions', 'scale', '/sales/subscriptions', ['sales/subscriptions']),
  feature('sales.commissions', 'Commissions', 'scale', '/sales/commissions', ['sales/commissions']),
  feature('sales.command', 'Sales command', 'scale', '/sales/command', ['sales/command']),
  feature('sales.analytics', 'Sales analytics', 'scale', '/sales/analytics', ['sales/analytics']),
  feature('sales.promise', 'Promise dates', 'scale', '/sales/promise', ['sales/promise']),
  feature('sales.contracts', 'Contracts', 'scale', '/sales/contracts', ['sales/contracts']),
  feature('sales.promotions', 'Promotions', 'scale', '/sales/promotions', ['sales/promotions']),
  feature('sales.collections', 'Collections', 'scale', '/sales/collections', ['sales/collections']),
  feature('sales.approvals', 'Order desk', 'scale', '/sales/approvals', ['sales/approvals']),
  feature('sales.shipping', 'Shipping', 'scale', '/sales/shipping', ['sales/shipping']),
  feature('sales.territories', 'Territories', 'scale', '/sales/territories', ['sales/territories']),
  feature('sales.schedules', 'Milestone billing', 'scale', '/sales/schedules', ['sales/schedules']),
  feature('sales.standing', 'Standing orders', 'scale', '/sales/standing', ['sales/standing']),
  feature('sales.portal', 'Customer portal', 'scale', '/sales/portal', ['sales/portal']),

  // Insights — Scale
  feature('insights.goals', 'Goals', 'scale', '/insights/goals', ['insights/goals', 'insights/members']),

  // Automations — Scale
  feature('automations.insights', 'Automation insights', 'scale', '/automations/insights', ['automations/insights']),
  feature('automations.datatables', 'Data tables', 'scale', '/automations/data-tables', ['automations/data-tables', 'automations/storage']),
  feature('automations.variables', 'Variables', 'scale', '/automations/variables', ['automations/variables']),
  feature('automations.storage', 'Storage', 'scale', '/automations/storage', ['automations/storage']),
  feature('automations.apps', 'App directory', 'scale', '/automations/apps', ['automations/apps']),
  feature('automations.credentials', 'Credentials', 'scale', '/automations/credentials', ['automations/credentials']),
  feature('automations.endpoints', 'Webhooks & forms', 'scale', '/automations/endpoints', ['automations/endpoints']),
  feature('automations.nodes', 'Node catalog', 'scale', '/automations/nodes'),
  feature('automations.audit', 'Automation audit log', 'scale', '/automations/audit', ['automations/audit']),
  feature('automations.import', 'Import & export', 'scale', '/automations/import'),
  feature('automations.settings.general', 'Automation settings', 'scale', '/automations/settings'),
  feature('automations.snippets', 'Snippets', 'scale', '/automations/snippets', ['automations/snippets']),
  feature('automations.deadletter', 'Dead letter', 'scale', '/automations/dead-letter', ['automations/dead-letters']),
  feature('automations.alerts', 'Automation alerts', 'scale', '/automations/alerts', ['automations/alerts']),
  feature('automations.map', 'Automation map', 'scale', '/automations/map', ['automations/map']),
  feature('automations.connectors', 'Custom connectors', 'scale', '/automations/connectors', ['automations/connectors']),
  feature('automations.api', 'API and MCP', 'scale', '/automations/api', ['automations/api-keys']),
  feature('automations.environments', 'Environments', 'scale', '/automations/environments', ['automations/environments']),
  feature('automations.reliability', 'Reliability', 'scale', '/automations/reliability', ['automations/ops']),
];

const BY_SLUG = new Map(PLAN_FEATURES.map((item) => [item.slug, item]));
const BY_WORKSPACE_PATH = [...PLAN_FEATURES].sort((a, b) => b.workspacePath.length - a.workspacePath.length);
const BY_API_PREFIX = PLAN_FEATURES.flatMap((item) => item.apiPrefixes.map((prefix) => ({ prefix, item }))).sort(
  (a, b) => b.prefix.length - a.prefix.length,
);

function feature(
  slug: string,
  label: string,
  minPlan: PlanId,
  workspacePath: string,
  apiPrefixes: readonly string[] = [],
): PlanFeature {
  return { slug, label, minPlan, workspacePath, apiPrefixes };
}

export function planAllows(planId: string, minPlan: PlanId): boolean {
  const rank = planRank(planId);
  return rank >= 0 && rank >= planRank(minPlan);
}

export function featureForNavSlug(slug: string): PlanFeature | null {
  return BY_SLUG.get(slug) ?? null;
}

export function featureForWorkspacePath(path: string): PlanFeature | null {
  const clean = normalize(path);
  return BY_WORKSPACE_PATH.find((item) => matches(clean, item.workspacePath)) ?? null;
}

export function featureForApiPath(path: string): PlanFeature | null {
  const clean = normalize(path);
  const workspace = /^\/api\/v1\/workspaces\/[0-9a-f-]{36}\/(.+)$/i.exec(clean);
  const rest = workspace?.[1] ?? clean.replace(/^\/+/, '');
  return BY_API_PREFIX.find((entry) => matches(rest, entry.prefix))?.item ?? null;
}

export function lockedFeature(planId: string, feature: PlanFeature | null): PlanFeature | null {
  if (!feature || planAllows(planId, feature.minPlan)) return null;
  return feature;
}

function normalize(path: string): string {
  const clean = (path.split('?')[0] ?? path).replace(/\/+$/, '');
  return clean.startsWith('/') ? clean : `/${clean}`;
}

function matches(path: string, prefix: string): boolean {
  const needle = prefix.startsWith('/') ? prefix : `/${prefix}`;
  const haystack = path.startsWith('/') ? path : `/${path}`;
  return haystack === needle || haystack.startsWith(`${needle}/`);
}
