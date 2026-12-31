import type { NavNodeType } from '../types/nav.js';
import { AUTOMATIONS_NAV_CHILDREN } from './automations-nav-catalog.js';
import { CRM_NAV_CHILDREN } from './crm-nav-catalog.js';
import { FINANCE_NAV_CHILDREN } from './finance-nav-catalog.js';
import { MANUFACTURING_NAV_CHILDREN } from './manufacturing-nav-catalog.js';
import { SALES_NAV_CHILDREN } from './sales-nav-catalog.js';
import { SERVICE_NAV_CHILDREN } from './service-nav-catalog.js';
import { SUPPLY_NAV_CHILDREN } from './supply-nav-catalog.js';
import { POS_NAV_CHILDREN, STORE_NAV_CHILDREN } from './suite-nav-catalogs.js';

export interface NavCatalogNode {
  readonly type: NavNodeType;
  readonly slug: string;
  readonly name: string;
  readonly icon?: string;
  readonly href?: string;
  readonly children?: readonly NavCatalogNode[];
}

/**
 * The product sidebar. One tree, four product families:
 * Work, CRM (sales + inbox), Service, Finance, People, Insights, and Platform admin.
 */
export const NAV_CATALOG: readonly NavCatalogNode[] = [
  {
    type: 'sidebar',
    slug: 'work',
    name: 'Work',
    icon: 'briefcase',
    children: [
      {
        type: 'subsidebar',
        slug: 'work.management',
        name: 'Work Management',
        icon: 'kanban',
        children: [
          { type: 'module', slug: 'work.home', name: 'Home', href: '/work/home', icon: 'home' },
          { type: 'module', slug: 'work.projects', name: 'Projects', href: '/work/projects', icon: 'folder' },
          { type: 'module', slug: 'work.tasks', name: 'Tasks', href: '/work/tasks', icon: 'clipboard-list' },
          { type: 'module', slug: 'work.boards', name: 'Boards', href: '/work/boards', icon: 'layout' },
          { type: 'module', slug: 'work.portfolios', name: 'Portfolios', href: '/work/portfolios', icon: 'layers' },
          { type: 'module', slug: 'work.goals', name: 'Goals', href: '/work/goals', icon: 'flag' },
          { type: 'module', slug: 'work.intake', name: 'Intake', href: '/work/intake', icon: 'inbox' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'work.agile',
        name: 'Agile',
        icon: 'repeat',
        children: [
          { type: 'module', slug: 'work.backlog', name: 'Backlog', href: '/work/backlog', icon: 'list' },
          { type: 'module', slug: 'work.sprints', name: 'Sprints', href: '/work/sprints', icon: 'zap' },
          { type: 'module', slug: 'work.releases', name: 'Releases', href: '/work/releases', icon: 'tag' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'work.planning',
        name: 'Planning',
        icon: 'gantt',
        children: [
          { type: 'module', slug: 'work.calendar', name: 'Calendar', href: '/work/calendar', icon: 'calendar' },
          { type: 'module', slug: 'work.schedule', name: 'Schedule', href: '/work/schedule', icon: 'gantt' },
          { type: 'module', slug: 'work.gantt', name: 'Gantt', href: '/work/gantt', icon: 'gantt' },
          { type: 'module', slug: 'work.timeline', name: 'Timeline', href: '/work/timeline', icon: 'activity' },
          { type: 'module', slug: 'work.workload', name: 'Workload', href: '/work/workload', icon: 'activity' },
          { type: 'module', slug: 'work.timesheets', name: 'Timesheets', href: '/work/timesheets', icon: 'clock' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'work.pmo',
        name: 'Control',
        icon: 'flag',
        children: [
          { type: 'module', slug: 'work.command', name: 'Command', href: '/work/command', icon: 'activity' },
          { type: 'module', slug: 'work.meetings', name: 'Meetings', href: '/work/meetings', icon: 'calendar' },
          { type: 'module', slug: 'work.updates', name: 'Status updates', href: '/work/updates', icon: 'clipboard-list' },
          { type: 'module', slug: 'work.raid', name: 'RAID', href: '/work/raid', icon: 'flag' },
          { type: 'module', slug: 'work.changes', name: 'Changes', href: '/work/changes', icon: 'clipboard-list' },
          { type: 'module', slug: 'work.control', name: 'Control', href: '/work/control', icon: 'flag' },
          { type: 'module', slug: 'work.project-accounting', name: 'Project accounting', href: '/work/project-accounting', icon: 'wallet' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'work.collaboration',
        name: 'Collaboration',
        icon: 'layers',
        children: [
          { type: 'module', slug: 'work.invitations', name: 'Invitations', href: '/work/invitations', icon: 'mail' },
          { type: 'module', slug: 'work.docs', name: 'Docs & Files', href: '/work/docs', icon: 'file-text' },
          { type: 'module', slug: 'work.sheets', name: 'Sheets', href: '/work/sheets', icon: 'file-spreadsheet' },
          { type: 'module', slug: 'work.files', name: 'File storage', href: '/work/files', icon: 'database' },
          { type: 'module', slug: 'work.record', name: 'Record screen', href: '/work/record', icon: 'camera' },
          { type: 'module', slug: 'work.whiteboards', name: 'Whiteboards', href: '/work/whiteboards', icon: 'layers' },
          { type: 'module', slug: 'work.automations', name: 'Automations', href: '/work/automations', icon: 'zap' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'work.communication',
        name: 'Communication',
        icon: 'message-circle',
        children: [
          { type: 'module', slug: 'work.chat', name: 'Messages', href: '/work/chat', icon: 'message-circle' },
        ],
      },
    ],
  },
  {
    type: 'sidebar',
    slug: 'crm',
    name: 'CRM',
    icon: 'users',
    children: CRM_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'sales',
    name: 'Sales',
    icon: 'shopping-cart',
    children: SALES_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'service',
    name: 'Service',
    icon: 'life-buoy',
    children: SERVICE_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'pos',
    name: 'Point of Sale',
    icon: 'credit-card',
    children: POS_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'store',
    name: 'Storefront',
    icon: 'shopping-cart',
    children: STORE_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'supply',
    name: 'Supply Chain',
    icon: 'package',
    children: SUPPLY_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'manufacturing',
    name: 'Manufacturing',
    icon: 'factory',
    children: MANUFACTURING_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'finance',
    name: 'Finance',
    icon: 'wallet',
    children: FINANCE_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'people',
    name: 'HR',
    icon: 'user-cog',
    children: [
      {
        type: 'subsidebar',
        slug: 'people.overview',
        name: 'Overview',
        icon: 'layout-dashboard',
        children: [
          { type: 'module', slug: 'people.dashboard', name: 'HR dashboard', href: '/people/dashboard', icon: 'layout-dashboard' },
          { type: 'module', slug: 'people.approvals', name: 'Approvals', href: '/people/approvals', icon: 'check-circle' },
          { type: 'module', slug: 'people.announcements', name: 'Announcements', href: '/people/announcements', icon: 'megaphone' },
          { type: 'module', slug: 'people.celebrations', name: 'Celebrations', href: '/people/celebrations', icon: 'star' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.self',
        name: 'My HR',
        icon: 'user',
        children: [
          { type: 'module', slug: 'people.ess', name: 'Employee hub', href: '/people/ess', icon: 'contact' },
          { type: 'module', slug: 'people.my-profile', name: 'My profile', href: '/people/me', icon: 'user' },
          { type: 'module', slug: 'people.my-onboarding', name: 'My onboarding', href: '/people/onboarding/mine', icon: 'user-plus' },
          { type: 'module', slug: 'people.my-resources', name: 'My resources', href: '/people/resources', icon: 'package' },
          { type: 'module', slug: 'people.my-referrals', name: 'My referrals', href: '/people/recruiting/my-referrals', icon: 'handshake' },
          { type: 'module', slug: 'people.notifications', name: 'Notifications', href: '/people/notifications', icon: 'bell' },
          { type: 'module', slug: 'people.my-offboarding', name: 'My offboarding', href: '/people/offboarding/mine', icon: 'log-out' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.directory',
        name: 'People',
        icon: 'users',
        children: [
          { type: 'module', slug: 'people.locations', name: 'Locations', href: '/people/locations', icon: 'map' },
          { type: 'module', slug: 'people.departments', name: 'Departments', href: '/people/departments', icon: 'building' },
          { type: 'module', slug: 'people.designations', name: 'Designations', href: '/people/designations', icon: 'briefcase' },
          { type: 'module', slug: 'people.teams', name: 'Teams', href: '/people/teams', icon: 'contact' },
          { type: 'module', slug: 'people.employees', name: 'Employees', href: '/people/employees', icon: 'users' },
          { type: 'module', slug: 'people.org-chart', name: 'Org chart', href: '/people/org-chart', icon: 'layers' },
          { type: 'module', slug: 'people.search', name: 'People search', href: '/people/search', icon: 'search' },
          { type: 'module', slug: 'people.change-requests', name: 'Profile changes', href: '/people/change-requests', icon: 'user-check' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.recruit',
        name: 'Recruitment',
        icon: 'search',
        children: [
          { type: 'module', slug: 'people.recruit.dashboard', name: 'Overview', href: '/people/recruiting', icon: 'layout-dashboard' },
          { type: 'module', slug: 'people.recruit.settings', name: 'Hiring settings', href: '/people/recruiting/settings', icon: 'settings' },
          { type: 'module', slug: 'people.recruit.requisitions', name: 'Requisitions', href: '/people/recruiting/requisitions', icon: 'clipboard-list' },
          { type: 'module', slug: 'people.jobs', name: 'Jobs', href: '/people/recruiting/jobs', icon: 'briefcase' },
          { type: 'module', slug: 'people.candidates', name: 'Candidates', href: '/people/recruiting/candidates', icon: 'user-check' },
          { type: 'module', slug: 'people.recruit.pipeline', name: 'Pipeline', href: '/people/recruiting/pipeline', icon: 'kanban' },
          { type: 'module', slug: 'people.interviews', name: 'Interviews', href: '/people/recruiting/interviews', icon: 'calendar' },
          { type: 'module', slug: 'people.recruit.assessments', name: 'Assessments', href: '/people/recruiting/assessments', icon: 'code' },
          { type: 'module', slug: 'people.offers', name: 'Offers', href: '/people/recruiting/offers', icon: 'file-text' },
          { type: 'module', slug: 'people.recruit.referrals', name: 'Referrals', href: '/people/recruiting/referrals', icon: 'handshake' },
          { type: 'module', slug: 'people.recruit.talent', name: 'Talent pools', href: '/people/recruiting/talent', icon: 'layers' },
          { type: 'module', slug: 'people.recruit.analytics', name: 'Hiring analytics', href: '/people/recruiting/analytics', icon: 'bar-chart-2' },
          { type: 'module', slug: 'people.recruit.diversity', name: 'Diversity reports', href: '/people/recruiting/diversity', icon: 'pie-chart' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.hr',
        name: 'Employee lifecycle',
        icon: 'repeat',
        children: [
          { type: 'module', slug: 'people.preboarding', name: 'Pre-boarding', href: '/people/preboarding', icon: 'rocket' },
          { type: 'module', slug: 'people.onboarding', name: 'Onboarding', href: '/people/onboarding', icon: 'user-plus' },
          { type: 'module', slug: 'people.buddies', name: 'Buddies', href: '/people/buddies', icon: 'handshake' },
          { type: 'module', slug: 'people.probation', name: 'Probation', href: '/people/probation', icon: 'clock' },
          { type: 'module', slug: 'people.transfers', name: 'Transfers', href: '/people/transfers', icon: 'arrow-left-right' },
          { type: 'module', slug: 'people.promotions', name: 'Promotions', href: '/people/promotions', icon: 'trending-up' },
          { type: 'module', slug: 'people.offboarding', name: 'Offboarding', href: '/people/offboarding', icon: 'log-out' },
          { type: 'module', slug: 'people.exit-interviews', name: 'Exit interviews', href: '/people/exit-interviews', icon: 'message-circle' },
          { type: 'module', slug: 'people.settlements', name: 'Final settlements', href: '/people/settlements', icon: 'banknote' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.time',
        name: 'Time & attendance',
        icon: 'clock',
        children: [
          { type: 'module', slug: 'people.holidays', name: 'Holidays', href: '/people/holidays', icon: 'calendar' },
          { type: 'module', slug: 'people.shifts', name: 'Shifts', href: '/people/shifts', icon: 'repeat' },
          { type: 'module', slug: 'people.attendance', name: 'Attendance', href: '/people/attendance', icon: 'clock' },
          { type: 'module', slug: 'people.leave', name: 'Leave', href: '/people/leave', icon: 'palmtree' },
          { type: 'module', slug: 'people.overtime', name: 'Overtime', href: '/people/overtime', icon: 'timer' },
          { type: 'module', slug: 'people.timesheets', name: 'Timesheets', href: '/people/timesheets', icon: 'clipboard-list' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.pay-benefits',
        name: 'Pay & benefits',
        icon: 'wallet',
        children: [
          { type: 'module', slug: 'people.pay-grades', name: 'Pay grades', href: '/people/pay-grades', icon: 'layers' },
          { type: 'module', slug: 'people.compensation', name: 'Compensation', href: '/people/compensation', icon: 'wallet' },
          { type: 'module', slug: 'people.benefits', name: 'Benefits', href: '/people/benefits', icon: 'heart' },
          { type: 'module', slug: 'people.payroll', name: 'Payroll', href: '/people/payroll', icon: 'receipt' },
          { type: 'module', slug: 'people.payslips', name: 'Payslips', href: '/people/payslips', icon: 'file-text' },
          { type: 'module', slug: 'people.loans', name: 'Loans & advances', href: '/people/loans', icon: 'coins' },
          { type: 'module', slug: 'people.expenses', name: 'Expenses', href: '/people/expenses', icon: 'credit-card' },
          { type: 'module', slug: 'people.travel', name: 'Travel', href: '/people/travel', icon: 'globe' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.performance',
        name: 'Performance',
        icon: 'target',
        children: [
          { type: 'module', slug: 'people.performance.overview', name: 'Overview', href: '/people/performance', icon: 'layout-dashboard' },
          { type: 'module', slug: 'people.skills', name: 'Skills', href: '/people/skills', icon: 'zap' },
          { type: 'module', slug: 'people.goals', name: 'Goals', href: '/people/goals', icon: 'target' },
          { type: 'module', slug: 'people.reviews', name: 'Reviews', href: '/people/reviews', icon: 'clipboard-list' },
          { type: 'module', slug: 'people.feedback', name: 'Feedback', href: '/people/feedback', icon: 'message-circle' },
          { type: 'module', slug: 'people.one-on-ones', name: 'One-on-ones', href: '/people/one-on-ones', icon: 'users' },
          { type: 'module', slug: 'people.recognition', name: 'Recognition', href: '/people/recognition', icon: 'star' },
          { type: 'module', slug: 'people.succession', name: 'Succession', href: '/people/succession', icon: 'trending-up' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.learning',
        name: 'Learning',
        icon: 'book',
        children: [
          { type: 'module', slug: 'people.learning-home', name: 'Courses', href: '/people/learning', icon: 'book-open' },
          { type: 'module', slug: 'people.auto-assign', name: 'Auto-assign rules', href: '/people/auto-assign', icon: 'repeat' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.records',
        name: 'Documents & policies',
        icon: 'folder',
        children: [
          { type: 'module', slug: 'people.policies', name: 'Policies', href: '/people/policies', icon: 'shield' },
          { type: 'module', slug: 'people.documents', name: 'Documents', href: '/people/documents', icon: 'folder' },
          { type: 'module', slug: 'people.contracts', name: 'Contracts', href: '/people/contracts', icon: 'file-text' },
          { type: 'module', slug: 'people.letters', name: 'Letters', href: '/people/letters', icon: 'mail' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.workplace',
        name: 'Workplace',
        icon: 'life-buoy',
        children: [
          { type: 'module', slug: 'people.requests', name: 'Requests', href: '/people/requests', icon: 'ticket' },
          { type: 'module', slug: 'people.assets-home', name: 'Assets', href: '/people/assets', icon: 'box' },
          { type: 'module', slug: 'people.engagement-home', name: 'Engagement', href: '/people/engagement', icon: 'sparkles' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.relations',
        name: 'Relations & compliance',
        icon: 'scale',
        children: [
          { type: 'module', slug: 'people.cases', name: 'Cases', href: '/people/cases', icon: 'scale' },
          { type: 'module', slug: 'people.compliance-home', name: 'Compliance', href: '/people/compliance', icon: 'shield' },
          { type: 'module', slug: 'people.audit', name: 'Audit trail', href: '/people/audit', icon: 'activity' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.planning',
        name: 'Workforce planning',
        icon: 'pie-chart',
        children: [
          { type: 'module', slug: 'people.headcount-budget', name: 'Headcount budget', href: '/people/headcount-budget', icon: 'wallet' },
          { type: 'module', slug: 'people.manpower', name: 'Manpower planning', href: '/people/manpower', icon: 'target' },
          { type: 'module', slug: 'people.headcount', name: 'Headcount', href: '/people/headcount', icon: 'users' },
          { type: 'module', slug: 'people.workforce-analytics', name: 'Workforce analytics', href: '/people/workforce-analytics', icon: 'bar-chart-2' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.settings',
        name: 'HR settings',
        icon: 'settings',
        children: [
          { type: 'module', slug: 'people.custom-fields', name: 'Custom fields', href: '/people/custom-fields', icon: 'list' },
          { type: 'module', slug: 'people.bulk-updates', name: 'Bulk updates', href: '/people/bulk-updates', icon: 'database' },
        ],
      },
    ],
  },
  {
    type: 'sidebar',
    slug: 'automations',
    name: 'Automations',
    icon: 'zap',
    children: AUTOMATIONS_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'insights',
    name: 'Insights',
    icon: 'pie-chart',
    children: [
      {
        type: 'subsidebar',
        slug: 'insights.analytics',
        name: 'Analytics',
        icon: 'bar-chart-2',
        children: [
          { type: 'module', slug: 'insights.dashboards', name: 'Dashboards', href: '/insights/dashboards', icon: 'layout-dashboard' },
          { type: 'module', slug: 'insights.goals', name: 'Goals', href: '/insights/goals', icon: 'target' },
        ],
      },
    ],
  },
  {
    type: 'sidebar',
    slug: 'settings',
    name: 'Settings',
    icon: 'settings',
    children: [
      {
        type: 'subsidebar',
        slug: 'settings.workspace',
        name: 'Workspace',
        icon: 'settings',
        children: [
          { type: 'module', slug: 'settings.general', name: 'General', href: '/settings', icon: 'settings' },
          { type: 'module', slug: 'settings.details', name: 'Workspace Details', href: '/settings/details', icon: 'building' },
          { type: 'module', slug: 'settings.branding', name: 'Branding', href: '/settings/branding', icon: 'palette' },
          { type: 'module', slug: 'settings.preferences', name: 'Preferences', href: '/settings/preferences', icon: 'sliders' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.access',
        name: 'Members & Access',
        icon: 'users',
        children: [
          { type: 'module', slug: 'settings.roles', name: 'Roles & Permissions', href: '/settings/roles', icon: 'key' },
          { type: 'module', slug: 'settings.teams', name: 'Teams', href: '/settings/teams', icon: 'users' },
          { type: 'module', slug: 'settings.members', name: 'Members', href: '/settings/members', icon: 'users' },
          { type: 'module', slug: 'settings.invites', name: 'Invite People', href: '/settings/invites', icon: 'user-plus' },
          { type: 'module', slug: 'settings.activity', name: 'Activity Logs', href: '/settings/activity', icon: 'scroll' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.customization',
        name: 'Customization',
        icon: 'tag',
        children: [
          { type: 'module', slug: 'settings.departments', name: 'Departments', href: '/settings/departments', icon: 'building' },
          { type: 'module', slug: 'settings.designations', name: 'Designations', href: '/settings/designations', icon: 'briefcase' },
          { type: 'module', slug: 'settings.currencies', name: 'Currencies', href: '/settings/currencies', icon: 'layers' },
          { type: 'module', slug: 'settings.fields', name: 'Custom Fields', href: '/settings/fields', icon: 'sliders' },
          { type: 'module', slug: 'settings.statuses', name: 'Custom Statuses', href: '/settings/statuses', icon: 'list' },
          { type: 'module', slug: 'settings.task-types', name: 'Task Types', href: '/settings/task-types', icon: 'tag' },
          { type: 'module', slug: 'settings.labels', name: 'Labels', href: '/settings/labels', icon: 'tag' },
          { type: 'module', slug: 'settings.priorities', name: 'Priorities', href: '/settings/priorities', icon: 'tag' },
          { type: 'module', slug: 'settings.health', name: 'Health', href: '/settings/health', icon: 'heart' },
          { type: 'module', slug: 'settings.workflows', name: 'Workflows', href: '/settings/workflows', icon: 'workflow' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.communication',
        name: 'Communication',
        icon: 'bell',
        children: [
          { type: 'module', slug: 'settings.notifications', name: 'Notifications', href: '/settings/notifications', icon: 'bell' },
          { type: 'module', slug: 'settings.email', name: 'Email Settings', href: '/settings/email', icon: 'mail' },
          { type: 'module', slug: 'settings.calendar', name: 'Calendar', href: '/settings/calendar', icon: 'calendar' },
          { type: 'module', slug: 'settings.integrations', name: 'Slack & Chat', href: '/settings/integrations', icon: 'message-square' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.security',
        name: 'Security',
        icon: 'shield',
        children: [
          { type: 'module', slug: 'settings.authentication', name: 'Authentication', href: '/settings/authentication', icon: 'shield' },
          { type: 'module', slug: 'settings.two-factor', name: 'Two-Factor Authentication', href: '/settings/two-factor', icon: 'fingerprint' },
          { type: 'module', slug: 'settings.sso', name: 'SSO & SAML', href: '/settings/sso', icon: 'key' },
          { type: 'module', slug: 'settings.sessions', name: 'Sessions', href: '/settings/sessions', icon: 'shield' },
          { type: 'module', slug: 'settings.audit', name: 'Audit Logs', href: '/settings/audit', icon: 'scroll' },
          { type: 'module', slug: 'settings.server-logs', name: 'Server Logs', href: '/settings/server-logs', icon: 'scroll' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.billing',
        name: 'Billing',
        icon: 'credit-card',
        children: [
          { type: 'module', slug: 'settings.plan', name: 'Plan & Usage', href: '/settings/plan', icon: 'credit-card' },
          { type: 'module', slug: 'settings.payments', name: 'Payment Methods', href: '/settings/payments', icon: 'credit-card' },
          { type: 'module', slug: 'settings.invoices', name: 'Invoices', href: '/settings/invoices', icon: 'receipt' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.data',
        name: 'Data & Privacy',
        icon: 'database',
        children: [
          { type: 'module', slug: 'settings.export', name: 'Import & Export', href: '/settings/export', icon: 'download' },
          { type: 'module', slug: 'settings.retention', name: 'Data Retention', href: '/settings/retention', icon: 'scroll' },
          { type: 'module', slug: 'settings.privacy', name: 'Privacy', href: '/settings/privacy', icon: 'shield' },
        ],
      },
    ],
  },
  {
    type: 'sidebar',
    slug: 'platform',
    name: 'Platform',
    icon: 'settings',
    children: [
      {
        type: 'subsidebar',
        slug: 'platform.admin',
        name: 'Admin',
        icon: 'shield',
        children: [
          { type: 'module', slug: 'workspaces', name: 'Workspaces', href: '/admin/workspaces', icon: 'folder' },
          { type: 'module', slug: 'rbac.roles', name: 'Roles', href: '/admin/roles', icon: 'key' },
          { type: 'module', slug: 'rbac.users', name: 'Users', href: '/admin/users', icon: 'users' },
          { type: 'module', slug: 'rbac.nav', name: 'Navigation', href: '/admin/navigation', icon: 'menu' },
        ],
      },
    ],
  },
];
