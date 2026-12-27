import type { NavCatalogNode } from './nav-catalog.js';

/**
 * Sales product (`sls`): order-to-cash. Sales orders for CRM customers, deliveries that
 * issue Supply stock, customer invoices and incoming payments that Finance posts.
 * Groups follow the order-to-cash path: customers → orders → billing → recurring → commercial.
 */
export const SALES_NAV_CHILDREN: readonly NavCatalogNode[] = [
  {
    type: 'subsidebar',
    slug: 'sales.home',
    name: 'Overview',
    icon: 'layout-dashboard',
    children: [
      { type: 'module', slug: 'sales.dashboard', name: 'Dashboard', href: '/sales', icon: 'layout-dashboard' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'sales.accounts',
    name: 'Customers',
    icon: 'users',
    children: [
      { type: 'module', slug: 'sales.customers', name: 'Credit & terms', href: '/sales/customers', icon: 'shield' },
      { type: 'module', slug: 'sales.holds', name: 'Credit holds', href: '/sales/holds', icon: 'lock' },
      { type: 'module', slug: 'sales.pricing', name: 'Price lists', href: '/sales/pricing', icon: 'tag' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'sales.fulfilment',
    name: 'Orders',
    icon: 'shopping-cart',
    children: [
      { type: 'module', slug: 'sales.orders', name: 'Sales orders', href: '/sales/orders', icon: 'shopping-cart' },
      { type: 'module', slug: 'sales.orders.backorders', name: 'Backorders', href: '/sales/backorders', icon: 'clock' },
      { type: 'module', slug: 'sales.deliveries.waves', name: 'Pick & pack', href: '/sales/waves', icon: 'package' },
      { type: 'module', slug: 'sales.pick-exceptions', name: 'Pick exceptions', href: '/sales/pick-exceptions', icon: 'clipboard-list' },
      { type: 'module', slug: 'sales.packing', name: 'Packing slips', href: '/sales/packing', icon: 'package' },
      { type: 'module', slug: 'sales.loading', name: 'Loading slips', href: '/sales/loading', icon: 'truck' },
      { type: 'module', slug: 'sales.pickups', name: 'Customer pickups', href: '/sales/pickups', icon: 'package' },
      { type: 'module', slug: 'sales.deliveries', name: 'Deliveries', href: '/sales/deliveries', icon: 'truck' },
      { type: 'module', slug: 'sales.pods', name: 'Proof of delivery', href: '/sales/pods', icon: 'file-text' },
      { type: 'module', slug: 'sales.returns', name: 'Returns', href: '/sales/returns', icon: 'undo' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'sales.billing',
    name: 'Billing',
    icon: 'receipt',
    children: [
      { type: 'module', slug: 'sales.proformas', name: 'Proformas', href: '/sales/proformas', icon: 'file-text' },
      { type: 'module', slug: 'sales.invoices', name: 'Invoices', href: '/sales/invoices', icon: 'receipt' },
      { type: 'module', slug: 'sales.payments', name: 'Payments received', href: '/sales/payments', icon: 'banknote' },
      { type: 'module', slug: 'sales.payments.gateways', name: 'Online payments', href: '/sales/payment-gateways', icon: 'credit-card' },
      { type: 'module', slug: 'sales.credit-notes', name: 'Credit notes', href: '/sales/credit-notes', icon: 'file-minus' },
      { type: 'module', slug: 'sales.debits', name: 'Debit notes', href: '/sales/debits', icon: 'file-text' },
      { type: 'module', slug: 'sales.disputes', name: 'Invoice disputes', href: '/sales/disputes', icon: 'file-text' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'sales.recurring',
    name: 'Recurring revenue',
    icon: 'repeat',
    children: [
      { type: 'module', slug: 'sales.subscriptions', name: 'Subscriptions', href: '/sales/subscriptions', icon: 'repeat' },
      { type: 'module', slug: 'sales.commissions', name: 'Commissions', href: '/sales/commissions', icon: 'wallet' },
      { type: 'module', slug: 'sales.usage', name: 'Usage billing', href: '/sales/usage', icon: 'activity' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'sales.commercial',
    name: 'Commercial',
    icon: 'briefcase',
    children: [
      { type: 'module', slug: 'sales.contracts', name: 'Contracts', href: '/sales/contracts', icon: 'file-text' },
      { type: 'module', slug: 'sales.renewals', name: 'Contract renewals', href: '/sales/renewals', icon: 'repeat' },
      { type: 'module', slug: 'sales.standing', name: 'Standing orders', href: '/sales/standing', icon: 'repeat' },
      { type: 'module', slug: 'sales.schedules', name: 'Milestone billing', href: '/sales/schedules', icon: 'calendar' },
      { type: 'module', slug: 'sales.kits', name: 'Kits', href: '/sales/kits', icon: 'package' },
      { type: 'module', slug: 'sales.samples', name: 'Sample shipments', href: '/sales/samples', icon: 'package' },
      { type: 'module', slug: 'sales.customer-items', name: 'Customer items', href: '/sales/customer-items', icon: 'hash' },
      { type: 'module', slug: 'sales.promotions', name: 'Promotions', href: '/sales/promotions', icon: 'tag' },
      { type: 'module', slug: 'sales.rebates', name: 'Rebates', href: '/sales/rebates', icon: 'percent' },
      { type: 'module', slug: 'sales.surcharges', name: 'Surcharges', href: '/sales/surcharges', icon: 'plus' },
      { type: 'module', slug: 'sales.territories', name: 'Territories', href: '/sales/territories', icon: 'map' },
      { type: 'module', slug: 'sales.routes', name: 'Route plans', href: '/sales/routes', icon: 'map' },
      { type: 'module', slug: 'sales.ship-tos', name: 'Ship-to book', href: '/sales/ship-tos', icon: 'map-pin' },
      { type: 'module', slug: 'sales.portal', name: 'Customer portal', href: '/sales/portal', icon: 'globe' },
      { type: 'module', slug: 'sales.statements', name: 'Statements', href: '/sales/statements', icon: 'file-text' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'sales.desks',
    name: 'Desks',
    icon: 'radar',
    children: [
      { type: 'module', slug: 'sales.command', name: 'Command', href: '/sales/command', icon: 'radar' },
      { type: 'module', slug: 'sales.approvals', name: 'Order desk', href: '/sales/approvals', icon: 'shield' },
      { type: 'module', slug: 'sales.promise', name: 'Promise dates', href: '/sales/promise', icon: 'calendar' },
      { type: 'module', slug: 'sales.shipping', name: 'Shipping', href: '/sales/shipping', icon: 'truck' },
      { type: 'module', slug: 'sales.claims', name: 'Freight claims', href: '/sales/claims', icon: 'truck' },
      { type: 'module', slug: 'sales.exceptions', name: 'Delivery exceptions', href: '/sales/exceptions', icon: 'truck' },
      { type: 'module', slug: 'sales.collections', name: 'Collections', href: '/sales/collections', icon: 'phone' },
      { type: 'module', slug: 'sales.leakage', name: 'Cash leakage', href: '/sales/leakage', icon: 'activity' },
      { type: 'module', slug: 'sales.analytics', name: 'Analytics', href: '/sales/analytics', icon: 'bar-chart' },
    ],
  },
];
