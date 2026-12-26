import type { SettingsSection } from '../services/workspace-settings.types.js';

/** Maps settings UI path segment to RBAC nav module slug. */
export const SETTINGS_PAGE_NAV_SLUG: Record<string, string> = {
  '': 'settings.general',
  branding: 'settings.branding',
  details: 'settings.details',
  preferences: 'settings.preferences',
  members: 'settings.members',
  teams: 'settings.teams',
  roles: 'settings.roles',
  invites: 'settings.invites',
  activity: 'settings.activity',
  fields: 'settings.fields',
  statuses: 'settings.statuses',
  labels: 'settings.labels',
  'task-types': 'settings.task-types',
  workflows: 'settings.workflows',
  notifications: 'settings.notifications',
  email: 'settings.email',
  calendar: 'settings.calendar',
  integrations: 'settings.integrations',
  authentication: 'settings.authentication',
  sso: 'settings.sso',
  'two-factor': 'settings.two-factor',
  sessions: 'settings.sessions',
  audit: 'settings.audit',
  'server-logs': 'settings.server-logs',
  plan: 'settings.plan',
  invoices: 'settings.invoices',
  payments: 'settings.payments',
  export: 'settings.export',
  retention: 'settings.retention',
  privacy: 'settings.privacy',
};

export const SETTINGS_SECTION_NAV_SLUG: Record<SettingsSection, string> = {
  branding: 'settings.branding',
  communication: 'settings.notifications',
  security: 'settings.authentication',
  billing: 'settings.plan',
  data: 'settings.privacy',
  customization: 'settings.fields',
};

export function navSlugForSettingsPage(segment: string): string {
  return SETTINGS_PAGE_NAV_SLUG[segment] ?? 'settings.general';
}
