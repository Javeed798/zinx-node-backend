import type { NavCatalogNode } from './nav-catalog.js';

/**
 * Service product (`svc`): customer service desk. SLA policies and knowledge articles
 * are set up first, then tickets are worked against them, then the portal and billing.
 */
export const SERVICE_NAV_CHILDREN: readonly NavCatalogNode[] = [
  {
    type: 'subsidebar',
    slug: 'service.home',
    name: 'Overview',
    icon: 'layout-dashboard',
    children: [
      { type: 'module', slug: 'service.dashboard', name: 'Dashboard', href: '/service', icon: 'layout-dashboard' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'service.desk',
    name: 'Desk',
    icon: 'headphones',
    children: [
      { type: 'module', slug: 'service.slas', name: 'SLAs', href: '/service/slas', icon: 'timer' },
      { type: 'module', slug: 'service.knowledge', name: 'Knowledge Base', href: '/service/knowledge', icon: 'book' },
      { type: 'module', slug: 'service.tickets', name: 'Tickets', href: '/service/tickets', icon: 'ticket' },
      { type: 'module', slug: 'service.portal', name: 'Customer portal', href: '/service/portal', icon: 'globe' },
      { type: 'module', slug: 'service.billing', name: 'Billable time', href: '/service/billing', icon: 'receipt' },
    ],
  },
];
