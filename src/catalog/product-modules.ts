/**
 * Sellable product modules (entitlements). Sidebar slugs map to product keys for nav filtering.
 * `aut` = Automations — standalone workflow product, not a CRM/Work sub-feature.
 */
export const PRODUCT_KEYS = [
  'aut',
  'wrk',
  'crm',
  'peo',
  'svc',
  'fin',
  'ins',
  'scm',
  'mfg',
  'sls',
  'pos',
  'shp',
] as const;

export type ProductKey = (typeof PRODUCT_KEYS)[number];

export type ProductModuleDef = {
  key: ProductKey;
  name: string;
  sidebarSlug: string;
  routePrefix: string;
};

export const PRODUCT_MODULES: Record<ProductKey, ProductModuleDef> = {
  aut: {
    key: 'aut',
    name: 'Automations',
    sidebarSlug: 'automations',
    routePrefix: '/automations',
  },
  wrk: {
    key: 'wrk',
    name: 'Work',
    sidebarSlug: 'work',
    routePrefix: '/work',
  },
  crm: {
    key: 'crm',
    name: 'CRM',
    sidebarSlug: 'crm',
    routePrefix: '/crm',
  },
  peo: {
    key: 'peo',
    name: 'People',
    sidebarSlug: 'people',
    routePrefix: '/people',
  },
  svc: {
    key: 'svc',
    name: 'Service',
    sidebarSlug: 'service',
    routePrefix: '/service',
  },
  fin: {
    key: 'fin',
    name: 'Finance',
    sidebarSlug: 'finance',
    routePrefix: '/finance',
  },
  ins: {
    key: 'ins',
    name: 'Insights',
    sidebarSlug: 'insights',
    routePrefix: '/insights',
  },
  scm: {
    key: 'scm',
    name: 'Supply Chain',
    sidebarSlug: 'supply',
    routePrefix: '/supply',
  },
  mfg: {
    key: 'mfg',
    name: 'Manufacturing',
    sidebarSlug: 'manufacturing',
    routePrefix: '/manufacturing',
  },
  sls: {
    key: 'sls',
    name: 'Sales',
    sidebarSlug: 'sales',
    routePrefix: '/sales',
  },
  pos: { key: 'pos', name: 'Point of Sale', sidebarSlug: 'pos', routePrefix: '/pos' },
  shp: { key: 'shp', name: 'Storefront', sidebarSlug: 'store', routePrefix: '/store' },
};

/** Sidebars with no product gate (always visible when RBAC allows). */
export const UNGATED_SIDEBAR_SLUGS = new Set(['platform', 'settings']);

export function productKeyForSidebar(slug: string): ProductKey | null {
  for (const def of Object.values(PRODUCT_MODULES)) {
    if (def.sidebarSlug === slug) return def.key;
  }
  return null;
}

/** Trial bundle. Paid plans replace this through the organization subscription. */
export const DEFAULT_WORKSPACE_PRODUCTS: readonly ProductKey[] = ['wrk', 'crm'];
