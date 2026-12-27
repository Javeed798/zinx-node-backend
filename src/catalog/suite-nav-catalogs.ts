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
    mod('pos.drawer', 'Cash drawer', '/pos/drawer', 'credit-card'),
    mod('pos.gift-cards', 'Gift cards', '/pos/gift-cards', 'credit-card'),
    mod('pos.holds', 'Parked sales', '/pos/holds', 'inbox'),
    mod('pos.tips', 'Tips', '/pos/tips', 'credit-card'),
    mod('pos.returns', 'Till returns', '/pos/returns', 'credit-card'),
    mod('pos.discounts', 'Till discounts', '/pos/discounts', 'tag'),
    mod('pos.layaway', 'Layaway', '/pos/layaway', 'inbox'),
    mod('pos.audits', 'Till audits', '/pos/audits', 'clipboard-list'),
    mod('pos.drops', 'Cash drops', '/pos/drops', 'banknote'),
    mod('pos.nosales', 'No-sales', '/pos/nosales', 'inbox'),
    mod('pos.voids', 'Till voids', '/pos/voids', 'inbox'),
    mod('pos.exchanges', 'Till exchanges', '/pos/exchanges', 'repeat'),
    mod('pos.comps', 'Till comps', '/pos/comps', 'tag'),
    mod('pos.rainchecks', 'Rain checks', '/pos/rainchecks', 'shopping-cart'),
    mod('pos.payouts', 'Paid outs', '/pos/payouts', 'banknote'),
    mod('pos.cash-counts', 'Cash counts', '/pos/cash-counts', 'banknote'),
    mod('pos.floats', 'Float requests', '/pos/floats', 'wallet'),
    mod('pos.gift-receipts', 'Gift receipts', '/pos/gift-receipts', 'receipt'),
  ]),
];

export const STORE_NAV_CHILDREN: readonly NavCatalogNode[] = [
  sub('store.home', 'Overview', 'layout-dashboard', [mod('store.dashboard', 'Dashboard', '/store', 'layout-dashboard')]),
  sub('store.desk', 'Commerce', 'shopping-cart', [
    mod('store.catalog', 'Catalog', '/store/catalog', 'package'),
    mod('store.orders', 'Orders', '/store/orders', 'receipt'),
    mod('store.loyalty', 'Loyalty', '/store/loyalty', 'star'),
    mod('store.coupons', 'Coupons', '/store/coupons', 'tag'),
    mod('store.reviews', 'Reviews', '/store/reviews', 'star'),
    mod('store.carts', 'Abandoned carts', '/store/carts', 'shopping-cart'),
    mod('store.wishlists', 'Wishlists', '/store/wishlists', 'star'),
    mod('store.shipping-rules', 'Shipping rules', '/store/shipping-rules', 'truck'),
    mod('store.bundles', 'Bundles', '/store/bundles', 'box'),
    mod('store.restock', 'Restock alerts', '/store/restock', 'inbox'),
    mod('store.pickup', 'Store pickup', '/store/pickup', 'package'),
    mod('store.preorders', 'Preorders', '/store/preorders', 'shopping-cart'),
    mod('store.wraps', 'Gift wraps', '/store/wraps', 'package'),
    mod('store.notes', 'Gift notes', '/store/notes', 'file-text'),
    mod('store.registries', 'Gift registries', '/store/registries', 'star'),
    mod('store.credit', 'Store credit', '/store/credit', 'wallet'),
    mod('store.questions', 'Product questions', '/store/questions', 'message-circle'),
    mod('store.guides', 'Size guides', '/store/guides', 'book'),
    mod('store.care', 'Care guides', '/store/care', 'book'),
    mod('store.lookbooks', 'Lookbooks', '/store/lookbooks', 'book'),
    mod('store.waitlists', 'Waitlists', '/store/waitlists', 'inbox'),
    mod('store.recommendations', 'Recommendations', '/store/recommendations', 'star'),
    mod('store.marketplace', 'Marketplace', '/store/marketplace', 'shopping-cart'),
    mod('store.settings', 'Store settings', '/store/settings', 'settings'),
  ]),
];
