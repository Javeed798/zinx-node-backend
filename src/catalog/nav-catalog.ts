import type { NavNodeType } from '../types/nav.js';
import { AUTOMATIONS_NAV_CHILDREN } from './automations-nav-catalog.js';
import { CRM_NAV_CHILDREN } from './crm-nav-catalog.js';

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
          { type: 'module', slug: 'work.boards', name: 'Boards', href: '/work/boards', icon: 'layout' },
          { type: 'module', slug: 'work.projects', name: 'Projects', href: '/work/projects', icon: 'folder' },
          { type: 'module', slug: 'work.tasks', name: 'Tasks', href: '/work/tasks', icon: 'clipboard-list' },
          { type: 'module', slug: 'work.gantt', name: 'Gantt', href: '/work/gantt', icon: 'gantt' },
          { type: 'module', slug: 'work.calendar', name: 'Calendar', href: '/work/calendar', icon: 'calendar' },
          { type: 'module', slug: 'work.timeline', name: 'Timeline', href: '/work/timeline', icon: 'activity' },
          { type: 'module', slug: 'work.whiteboards', name: 'Whiteboards', href: '/work/whiteboards', icon: 'layers' },
          { type: 'module', slug: 'work.docs', name: 'Docs & Files', href: '/work/docs', icon: 'file-text' },
          { type: 'module', slug: 'work.files', name: 'File storage', href: '/work/files', icon: 'database' },
          { type: 'module', slug: 'work.invitations', name: 'Invitations', href: '/work/invitations', icon: 'mail' },
          { type: 'module', slug: 'work.timesheets', name: 'Timesheets', href: '/work/timesheets', icon: 'clock' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'work.agile',
        name: 'Agile',
        icon: 'repeat',
        children: [
          { type: 'module', slug: 'work.sprints', name: 'Sprints', href: '/work/sprints', icon: 'zap' },
          { type: 'module', slug: 'work.backlog', name: 'Backlog', href: '/work/backlog', icon: 'list' },
          { type: 'module', slug: 'work.releases', name: 'Releases', href: '/work/releases', icon: 'tag' },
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
    slug: 'automations',
    name: 'Automations',
    icon: 'zap',
    children: AUTOMATIONS_NAV_CHILDREN,
  },
  {
    type: 'sidebar',
    slug: 'service',
    name: 'Service',
    icon: 'life-buoy',
    children: [
      {
        type: 'subsidebar',
        slug: 'service.desk',
        name: 'Desk',
        icon: 'headphones',
        children: [
          { type: 'module', slug: 'service.tickets', name: 'Tickets', href: '/service/tickets', icon: 'ticket' },
          { type: 'module', slug: 'service.slas', name: 'SLAs', href: '/service/slas', icon: 'timer' },
          { type: 'module', slug: 'service.knowledge', name: 'Knowledge Base', href: '/service/knowledge', icon: 'book' },
        ],
      },
    ],
  },
  {
    type: 'sidebar',
    slug: 'finance',
    name: 'Finance',
    icon: 'wallet',
    children: [
      {
        type: 'subsidebar',
        slug: 'finance.books',
        name: 'Books',
        icon: 'book',
        children: [
          { type: 'module', slug: 'finance.invoices', name: 'Invoices', href: '/finance/invoices', icon: 'file-invoice' },
          { type: 'module', slug: 'finance.bills', name: 'Bills', href: '/finance/bills', icon: 'receipt' },
          { type: 'module', slug: 'finance.ledger', name: 'Ledger', href: '/finance/ledger', icon: 'scale' },
          { type: 'module', slug: 'finance.expenses', name: 'Expenses', href: '/finance/expenses', icon: 'credit-card' },
        ],
      },
    ],
  },
  {
    type: 'sidebar',
    slug: 'people',
    name: 'HR',
    icon: 'user-cog',
    children: [
      {
        type: 'subsidebar',
        slug: 'people.directory',
        name: 'People',
        icon: 'users',
        children: [
          { type: 'module', slug: 'people.employees', name: 'Employees', href: '/people/employees', icon: 'users' },
          { type: 'module', slug: 'people.teams', name: 'Teams', href: '/people/teams', icon: 'users' },
          { type: 'module', slug: 'people.departments', name: 'Departments', href: '/people/departments', icon: 'building' },
          { type: 'module', slug: 'people.designations', name: 'Designations', href: '/people/designations', icon: 'briefcase' },
          { type: 'module', slug: 'people.org-chart', name: 'Organization Chart', href: '/people/org-chart', icon: 'layers' },
          { type: 'module', slug: 'people.locations', name: 'Locations', href: '/people/locations', icon: 'map' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.self',
        name: 'My HR',
        icon: 'user',
        children: [
          { type: 'module', slug: 'people.ess', name: 'Employee hub', href: '/people/ess', icon: 'layout-grid' },
          { type: 'module', slug: 'people.my-profile', name: 'My profile', href: '/people/me', icon: 'user' },
          { type: 'module', slug: 'people.my-onboarding', name: 'My onboarding', href: '/people/onboarding/mine', icon: 'user-plus' },
          { type: 'module', slug: 'people.my-offboarding', name: 'My offboarding', href: '/people/offboarding/mine', icon: 'log-out' },
          { type: 'module', slug: 'people.announcements', name: 'Announcements', href: '/people/announcements', icon: 'message-circle' },
          { type: 'module', slug: 'people.notifications', name: 'Notifications', href: '/people/notifications', icon: 'inbox' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.hr',
        name: 'Lifecycle',
        icon: 'repeat',
        children: [
          { type: 'module', slug: 'people.onboarding', name: 'Onboarding', href: '/people/onboarding', icon: 'user-plus' },
          { type: 'module', slug: 'people.offboarding', name: 'Offboarding', href: '/people/offboarding', icon: 'log-out' },
          { type: 'module', slug: 'people.transfers', name: 'Transfers', href: '/people/transfers', icon: 'repeat' },
          { type: 'module', slug: 'people.promotions', name: 'Promotions', href: '/people/promotions', icon: 'trending-up' },
          { type: 'module', slug: 'people.probation', name: 'Probation', href: '/people/probation', icon: 'clock' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.time',
        name: 'Time',
        icon: 'clock',
        children: [
          { type: 'module', slug: 'people.attendance', name: 'Attendance', href: '/people/attendance', icon: 'clock' },
          { type: 'module', slug: 'people.timesheets', name: 'Timesheets', href: '/people/timesheets', icon: 'clipboard-list' },
          { type: 'module', slug: 'people.shifts', name: 'Shifts', href: '/people/shifts', icon: 'calendar' },
          { type: 'module', slug: 'people.overtime', name: 'Overtime', href: '/people/overtime', icon: 'timer' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.leave-group',
        name: 'Leave',
        icon: 'palmtree',
        children: [
          { type: 'module', slug: 'people.leave', name: 'Leave', href: '/people/leave', icon: 'palmtree' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.holiday-group',
        name: 'Holidays',
        icon: 'calendar',
        children: [
          { type: 'module', slug: 'people.holidays', name: 'Holidays', href: '/people/holidays', icon: 'calendar' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.recruit',
        name: 'Recruitment',
        icon: 'search',
        children: [
          { type: 'module', slug: 'people.jobs', name: 'Jobs', href: '/people/jobs', icon: 'briefcase' },
          { type: 'module', slug: 'people.candidates', name: 'Candidates', href: '/people/candidates', icon: 'user-check' },
          { type: 'module', slug: 'people.interviews', name: 'Interviews', href: '/people/interviews', icon: 'calendar' },
          { type: 'module', slug: 'people.offers', name: 'Offers', href: '/people/offers', icon: 'file-text' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.performance',
        name: 'Performance',
        icon: 'target',
        children: [
          { type: 'module', slug: 'people.performance.overview', name: 'Overview', href: '/people/performance', icon: 'layout-dashboard' },
          { type: 'module', slug: 'people.reviews', name: 'Reviews', href: '/people/reviews', icon: 'clipboard-list' },
          { type: 'module', slug: 'people.goals', name: 'Goals', href: '/people/goals', icon: 'target' },
          { type: 'module', slug: 'people.feedback', name: 'Feedback', href: '/people/feedback', icon: 'message-circle' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.compensation-group',
        name: 'Compensation',
        icon: 'wallet',
        children: [
          { type: 'module', slug: 'people.compensation', name: 'Compensation', href: '/people/compensation', icon: 'wallet' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.payroll-group',
        name: 'Payroll',
        icon: 'receipt',
        children: [
          { type: 'module', slug: 'people.payroll', name: 'Payroll', href: '/people/payroll', icon: 'receipt' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.benefits-group',
        name: 'Benefits',
        icon: 'heart',
        children: [
          { type: 'module', slug: 'people.benefits', name: 'Benefits', href: '/people/benefits', icon: 'heart' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.expenses-group',
        name: 'Expenses',
        icon: 'credit-card',
        children: [
          { type: 'module', slug: 'people.expenses', name: 'Expenses', href: '/people/expenses', icon: 'credit-card' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.records',
        name: 'Documents',
        icon: 'folder',
        children: [
          { type: 'module', slug: 'people.documents', name: 'Documents', href: '/people/documents', icon: 'file-text' },
          { type: 'module', slug: 'people.contracts', name: 'Contracts', href: '/people/contracts', icon: 'file-text' },
          { type: 'module', slug: 'people.policies', name: 'Policies', href: '/people/policies', icon: 'shield' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.learning',
        name: 'Learning',
        icon: 'book',
        children: [
          { type: 'module', slug: 'people.learning-home', name: 'Learning', href: '/people/learning', icon: 'book' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.assets',
        name: 'Assets',
        icon: 'box',
        children: [
          { type: 'module', slug: 'people.assets-home', name: 'Assets', href: '/people/assets', icon: 'box' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.engagement',
        name: 'Engagement',
        icon: 'sparkles',
        children: [
          { type: 'module', slug: 'people.engagement-home', name: 'Engagement', href: '/people/engagement', icon: 'sparkles' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.operations',
        name: 'Operations',
        icon: 'clipboard-list',
        children: [
          { type: 'module', slug: 'people.requests', name: 'Requests', href: '/people/requests', icon: 'inbox' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.compliance',
        name: 'Compliance',
        icon: 'shield',
        children: [
          { type: 'module', slug: 'people.compliance-home', name: 'Compliance', href: '/people/compliance', icon: 'shield' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.planning',
        name: 'Planning',
        icon: 'layers',
        children: [
          { type: 'module', slug: 'people.headcount', name: 'Headcount', href: '/people/headcount', icon: 'users' },
          { type: 'module', slug: 'people.manpower', name: 'Manpower planning', href: '/people/manpower', icon: 'users' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'people.analytics',
        name: 'Analytics',
        icon: 'bar-chart-2',
        children: [
          { type: 'module', slug: 'people.dashboard', name: 'Dashboard', href: '/people/dashboard', icon: 'layout-dashboard' },
        ],
      },
    ],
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
          { type: 'module', slug: 'settings.branding', name: 'Branding', href: '/settings/branding', icon: 'palette' },
          { type: 'module', slug: 'settings.details', name: 'Workspace Details', href: '/settings/details', icon: 'building' },
          { type: 'module', slug: 'settings.preferences', name: 'Preferences', href: '/settings/preferences', icon: 'sliders' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.access',
        name: 'Members & Access',
        icon: 'users',
        children: [
          { type: 'module', slug: 'settings.members', name: 'Members', href: '/settings/members', icon: 'users' },
          { type: 'module', slug: 'settings.teams', name: 'Teams', href: '/settings/teams', icon: 'users' },
          { type: 'module', slug: 'settings.roles', name: 'Roles & Permissions', href: '/settings/roles', icon: 'key' },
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
          { type: 'module', slug: 'settings.fields', name: 'Custom Fields', href: '/settings/fields', icon: 'sliders' },
          { type: 'module', slug: 'settings.statuses', name: 'Custom Statuses', href: '/settings/statuses', icon: 'list' },
          { type: 'module', slug: 'settings.labels', name: 'Labels', href: '/settings/labels', icon: 'tag' },
          { type: 'module', slug: 'settings.task-types', name: 'Task Types', href: '/settings/task-types', icon: 'tag' },
          { type: 'module', slug: 'settings.workflows', name: 'Workflows', href: '/settings/workflows', icon: 'workflow' },
          { type: 'module', slug: 'settings.priorities', name: 'Priorities', href: '/settings/priorities', icon: 'tag' },
          { type: 'module', slug: 'settings.health', name: 'Health', href: '/settings/health', icon: 'heart' },
          { type: 'module', slug: 'settings.departments', name: 'Departments', href: '/settings/departments', icon: 'building' },
          { type: 'module', slug: 'settings.designations', name: 'Designations', href: '/settings/designations', icon: 'briefcase' },
          { type: 'module', slug: 'settings.currencies', name: 'Currencies', href: '/settings/currencies', icon: 'layers' },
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
          { type: 'module', slug: 'settings.sso', name: 'SSO & SAML', href: '/settings/sso', icon: 'key' },
          { type: 'module', slug: 'settings.two-factor', name: 'Two-Factor Authentication', href: '/settings/two-factor', icon: 'fingerprint' },
          { type: 'module', slug: 'settings.sessions', name: 'Sessions', href: '/settings/sessions', icon: 'shield' },
          { type: 'module', slug: 'settings.audit', name: 'Audit Logs', href: '/settings/audit', icon: 'scroll' },
        ],
      },
      {
        type: 'subsidebar',
        slug: 'settings.billing',
        name: 'Billing',
        icon: 'credit-card',
        children: [
          { type: 'module', slug: 'settings.plan', name: 'Plan & Usage', href: '/settings/plan', icon: 'credit-card' },
          { type: 'module', slug: 'settings.invoices', name: 'Invoices', href: '/settings/invoices', icon: 'receipt' },
          { type: 'module', slug: 'settings.payments', name: 'Payment Methods', href: '/settings/payments', icon: 'credit-card' },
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
          { type: 'module', slug: 'rbac.nav', name: 'Navigation', href: '/admin/navigation', icon: 'menu' },
          { type: 'module', slug: 'rbac.users', name: 'Users', href: '/admin/users', icon: 'users' },
        ],
      },
    ],
  },
];
