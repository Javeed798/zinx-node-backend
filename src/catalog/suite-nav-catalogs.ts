import type { NavCatalogNode } from './nav-catalog.js';

function mod(slug: string, name: string, href: string, icon: string): NavCatalogNode {
  return { type: 'module', slug, name, href, icon };
}
function sub(slug: string, name: string, icon: string, children: NavCatalogNode[]): NavCatalogNode {
  return { type: 'subsidebar', slug, name, icon, children };
}

export const POS_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('pos.home', 'Overview', 'layout-dashboard', [mod('pos.dashboard', 'Dashboard', '/pos', 'layout-dashboard')]),
  sub('pos.desk', 'Till', 'credit-card', [
    mod('pos.sessions', 'Sessions', '/pos/sessions', 'clock'),
    mod('pos.register', 'Register', '/pos/register', 'credit-card'),
    mod('pos.orders', 'Receipts', '/pos/orders', 'receipt'),
  ]),
];

export const STORE_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('store.home', 'Overview', 'layout-dashboard', [mod('store.dashboard', 'Dashboard', '/store', 'layout-dashboard')]),
  sub('store.desk', 'Commerce', 'shopping-cart', [
    mod('store.settings', 'Store settings', '/store/settings', 'settings'),
    mod('store.catalog', 'Catalog', '/store/catalog', 'package'),
    mod('store.orders', 'Orders', '/store/orders', 'receipt'),
    mod('store.loyalty', 'Loyalty', '/store/loyalty', 'star'),
  ]),
];
