import type { NavCatalogNode } from './nav-catalog.js';

function mod(slug: string, name: string, href: string, icon: string): NavCatalogNode {
  return { type: 'module', slug, name, href, icon };
}

function sub(slug: string, name: string, icon: string, children: NavCatalogNode[]): NavCatalogNode {
  return { type: 'subsidebar', slug, name, icon, children };
}

/** Standalone AUT product sidebar — not nested under CRM or Work. Home first, then connect, then build and run. */
export const AUTOMATIONS_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('automations.overview', 'Overview', 'home', [
    mod('automations.home', 'Home', '/automations', 'home'),
  ]),
  sub('automations.connect', 'Connect', 'globe', [
    mod('automations.credentials', 'Credentials', '/automations/credentials', 'key'),
    mod('automations.apps', 'App directory', '/automations/apps', 'box'),
    mod('automations.endpoints', 'Webhooks & forms', '/automations/endpoints', 'globe'),
    mod('automations.nodes', 'Node catalog', '/automations/nodes', 'layout-dashboard'),
  ]),
  sub('automations.build', 'Build', 'zap', [
    mod('automations.templates', 'Templates', '/automations/templates', 'book-open'),
    mod('automations.workflows', 'Workflows', '/automations/workflows', 'layers'),
  ]),
  sub('automations.data', 'Data', 'database', [
    mod('automations.variables', 'Variables', '/automations/variables', 'code'),
    mod('automations.datatables', 'Data tables', '/automations/data-tables', 'database'),
    mod('automations.storage', 'Storage', '/automations/storage', 'box'),
  ]),
  sub('automations.run', 'Runs', 'activity', [
    mod('automations.executions', 'Executions', '/automations/executions', 'list'),
    mod('automations.approvals', 'Approvals', '/automations/approvals', 'inbox'),
    mod('automations.insights', 'Insights', '/automations/insights', 'bar-chart-2'),
  ]),
  sub('automations.operate', 'Operate', 'activity', [
    mod('automations.environments', 'Environments', '/automations/environments', 'git-branch'),
    mod('automations.snippets', 'Snippets', '/automations/snippets', 'copy'),
    mod('automations.connectors', 'Custom connectors', '/automations/connectors', 'plug'),
    mod('automations.deadletter', 'Dead letter', '/automations/dead-letter', 'inbox'),
    mod('automations.alerts', 'Alerts', '/automations/alerts', 'bell'),
    mod('automations.reliability', 'Reliability', '/automations/reliability', 'shield'),
    mod('automations.map', 'Map', '/automations/map', 'share-2'),
    mod('automations.api', 'API & MCP', '/automations/api', 'key'),
  ]),
  sub('automations.settings', 'Admin', 'shield', [
    mod('automations.settings.general', 'General', '/automations/settings', 'settings'),
    mod('automations.import', 'Import & export', '/automations/import', 'arrow-left-right'),
    mod('automations.audit', 'Audit log', '/automations/audit', 'shield'),
  ]),
];
