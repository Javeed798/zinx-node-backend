import type { NavCatalogNode } from './nav-catalog.js';

function mod(slug: string, name: string, href: string, icon: string): NavCatalogNode {
  return { type: 'module', slug, name, href, icon };
}

function sub(slug: string, name: string, icon: string, children: NavCatalogNode[]): NavCatalogNode {
  return { type: 'subsidebar', slug, name, icon, children };
}

/** Standalone AUT product sidebar — not nested under CRM or Work. */
export const AUTOMATIONS_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('automations.build', 'Build', 'zap', [
    mod('automations.home', 'Home', '/automations', 'home'),
    mod('automations.workflows', 'Workflows', '/automations/workflows', 'layers'),
    mod('automations.templates', 'Templates', '/automations/templates', 'book-open'),
    mod('automations.snippets', 'Snippets', '/automations/snippets', 'copy'),
  ]),
  sub('automations.run', 'Runs', 'activity', [
    mod('automations.executions', 'Executions', '/automations/executions', 'list'),
    mod('automations.approvals', 'Approvals', '/automations/approvals', 'inbox'),
    mod('automations.deadLetter', 'Dead letter', '/automations/dead-letter', 'inbox'),
    mod('automations.alerts', 'Alerts', '/automations/alerts', 'bell'),
    mod('automations.insights', 'Insights', '/automations/insights', 'bar-chart-2'),
    mod('automations.map', 'Map', '/automations/map', 'share-2'),
  ]),
  sub('automations.data', 'Data', 'database', [
    mod('automations.dataTables', 'Data tables', '/automations/data-tables', 'database'),
    mod('automations.variables', 'Variables', '/automations/variables', 'code'),
    mod('automations.storage', 'Storage', '/automations/storage', 'box'),
  ]),
  sub('automations.connect', 'Connect', 'globe', [
    mod('automations.apps', 'App directory', '/automations/apps', 'box'),
    mod('automations.credentials', 'Credentials', '/automations/credentials', 'key'),
    mod('automations.endpoints', 'Webhooks & forms', '/automations/endpoints', 'globe'),
    mod('automations.connectors', 'Custom connectors', '/automations/connectors', 'plug'),
    mod('automations.api', 'API & MCP', '/automations/api', 'key'),
    mod('automations.nodes', 'Node catalog', '/automations/nodes', 'layout-dashboard'),
  ]),
  sub('automations.settings', 'Admin', 'shield', [
    mod('automations.environments', 'Environments', '/automations/environments', 'git-branch'),
    mod('automations.reliability', 'Reliability', '/automations/reliability', 'shield'),
    mod('automations.audit', 'Audit log', '/automations/audit', 'shield'),
    mod('automations.import', 'Import & export', '/automations/import', 'arrow-left-right'),
    mod('automations.settings.general', 'General', '/automations/settings', 'settings'),
  ]),
];
