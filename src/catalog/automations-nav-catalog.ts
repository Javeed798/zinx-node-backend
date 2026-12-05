import type { NavCatalogNode } from './nav-catalog.js';

function mod(slug: string, name: string, href: string, icon: string): NavCatalogNode {
  return { type: 'module', slug, name, href, icon };
}

function sub(slug: string, name: string, icon: string, children: NavCatalogNode[]): NavCatalogNode {
  return { type: 'subsidebar', slug, name, icon, children };
}

/** Standalone AUT product sidebar — not nested under CRM or Work. */
export const AUTOMATIONS_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('automations.build', 'Build', 'workflow', [
    mod('automations.home', 'Home', '/automations', 'home'),
    mod('automations.workflows', 'Workflows', '/automations/workflows', 'git-branch'),
  ]),
  sub('automations.run', 'Runs', 'play', [
    mod('automations.executions', 'Executions', '/automations/executions', 'history'),
    mod('automations.approvals', 'Approvals', '/automations/approvals', 'inbox'),
  ]),
  sub('automations.connect', 'Connect', 'plug', [
    mod('automations.credentials', 'Credentials', '/automations/credentials', 'key'),
    mod('automations.dataTables', 'Data tables', '/automations/data-tables', 'database'),
    mod('automations.nodes', 'Node catalog', '/automations/nodes', 'boxes'),
  ]),
  sub('automations.settings', 'Settings', 'settings', [
    mod('automations.settings.general', 'General', '/automations/settings', 'sliders-horizontal'),
  ]),
];
