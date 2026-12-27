import type { NavCatalogNode } from './nav-catalog.js';

/**
 * Supply Chain product (`scm`): inventory, warehouses, procurement, vendors,
 * assets and spend. The `supply.cap` group holds capability grants only: their
 * `href` points at the page the capability unlocks, and the frontend hides the
 * group from the sidebar so they are granted per role or per user, never navigated.
 * Groups follow stock in: items → warehouses → plan → source → buy → receive → pay.
 */
export const SUPPLY_NAV_CHILDREN: readonly NavCatalogNode[] = [
  {
    type: 'subsidebar',
    slug: 'supply.home',
    name: 'Overview',
    icon: 'layout-dashboard',
    children: [
      { type: 'module', slug: 'supply.dashboard', name: 'Dashboard', href: '/supply', icon: 'layout-dashboard' },
      { type: 'module', slug: 'supply.approvals', name: 'Approvals', href: '/supply/approvals', icon: 'check-circle' },
      { type: 'module', slug: 'supply.scanner', name: 'Scanner', href: '/supply/scan', icon: 'scan' },
      { type: 'module', slug: 'supply.analytics', name: 'Reports', href: '/supply/analytics', icon: 'bar-chart-2' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.inventory',
    name: 'Inventory',
    icon: 'package',
    children: [
      { type: 'module', slug: 'supply.items', name: 'Items', href: '/supply/items', icon: 'package' },
      { type: 'module', slug: 'supply.units-variants', name: 'Units & variants', href: '/supply/units-variants', icon: 'tag' },
      { type: 'module', slug: 'supply.kits', name: 'Kits', href: '/supply/kits', icon: 'box' },
      { type: 'module', slug: 'supply.stock', name: 'Stock', href: '/supply/stock', icon: 'layers' },
      { type: 'module', slug: 'supply.van-stock', name: 'Van stock', href: '/supply/van-stock', icon: 'truck' },
      { type: 'module', slug: 'supply.lots', name: 'Lots', href: '/supply/lots', icon: 'box' },
      { type: 'module', slug: 'supply.expiry', name: 'Expiry alerts', href: '/supply/expiry', icon: 'timer' },
      { type: 'module', slug: 'supply.recalls', name: 'Lot recalls', href: '/supply/recalls', icon: 'package' },
      { type: 'module', slug: 'supply.quarantine', name: 'Quarantine', href: '/supply/quarantine', icon: 'lock' },
      { type: 'module', slug: 'supply.stock-card', name: 'Stock card', href: '/supply/stock-card', icon: 'file-text' },
      { type: 'module', slug: 'supply.reservations', name: 'Reservations', href: '/supply/reservations', icon: 'lock' },
      { type: 'module', slug: 'supply.adjustments', name: 'Adjustments', href: '/supply/adjustments', icon: 'sliders' },
      { type: 'module', slug: 'supply.counts', name: 'Stock counts', href: '/supply/counts', icon: 'clipboard-list' },
      { type: 'module', slug: 'supply.cycle-counting', name: 'Cycle counting', href: '/supply/cycle-counting', icon: 'repeat' },
      { type: 'module', slug: 'supply.stock-health', name: 'Stock health', href: '/supply/stock-health', icon: 'activity' },
      { type: 'module', slug: 'supply.valuation', name: 'Valuation', href: '/supply/valuation', icon: 'scale' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.warehouse',
    name: 'Warehouses',
    icon: 'building',
    children: [
      { type: 'module', slug: 'supply.warehouses', name: 'Warehouses', href: '/supply/warehouses', icon: 'building' },
      { type: 'module', slug: 'supply.putaway', name: 'Putaway & bins', href: '/supply/putaway', icon: 'map' },
      { type: 'module', slug: 'supply.putaway-exceptions', name: 'Putaway exceptions', href: '/supply/putaway-exceptions', icon: 'clipboard-list' },
      { type: 'module', slug: 'supply.pallets', name: 'Pallet IDs', href: '/supply/pallets', icon: 'box' },
      { type: 'module', slug: 'supply.docks', name: 'Dock slots', href: '/supply/docks', icon: 'truck' },
      { type: 'module', slug: 'supply.consignments', name: 'Consignments', href: '/supply/consignments', icon: 'package' },
      { type: 'module', slug: 'supply.warehouse-tasks', name: 'Task queue', href: '/supply/warehouse-tasks', icon: 'clipboard-list' },
      { type: 'module', slug: 'supply.transfers', name: 'Transfers', href: '/supply/transfers', icon: 'repeat' },
      { type: 'module', slug: 'supply.internal-replenishment', name: 'Internal replenishment', href: '/supply/internal-replenishment', icon: 'truck' },
      { type: 'module', slug: 'supply.cross-dock', name: 'Cross-docking', href: '/supply/cross-dock', icon: 'repeat' },
      { type: 'module', slug: 'supply.fulfillment', name: 'Pick & issue', href: '/supply/fulfillment', icon: 'clipboard-list' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.planning',
    name: 'Planning',
    icon: 'trending-up',
    children: [
      { type: 'module', slug: 'supply.forecast', name: 'Demand forecast', href: '/supply/forecast', icon: 'activity' },
      { type: 'module', slug: 'supply.inventory-analysis', name: 'ABC / XYZ analysis', href: '/supply/inventory-analysis', icon: 'pie-chart' },
      { type: 'module', slug: 'supply.replenishment', name: 'Replenishment', href: '/supply/replenishment', icon: 'zap' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.partners',
    name: 'Vendors',
    icon: 'users',
    children: [
      { type: 'module', slug: 'supply.vendors', name: 'Vendors', href: '/supply/vendors', icon: 'users' },
      { type: 'module', slug: 'supply.contracts', name: 'Contracts', href: '/supply/contracts', icon: 'file-text' },
      { type: 'module', slug: 'supply.supplier-quality', name: 'Supplier quality', href: '/supply/supplier-quality', icon: 'shield' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.sourcing',
    name: 'Sourcing',
    icon: 'handshake',
    children: [
      { type: 'module', slug: 'supply.price-lists', name: 'Price lists', href: '/supply/price-lists', icon: 'tag' },
      { type: 'module', slug: 'supply.agreements', name: 'Blanket agreements', href: '/supply/agreements', icon: 'file-text' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.procurement',
    name: 'Procurement',
    icon: 'shopping-cart',
    children: [
      { type: 'module', slug: 'supply.requisitions', name: 'Requisitions', href: '/supply/requisitions', icon: 'file-text' },
      { type: 'module', slug: 'supply.rfqs', name: 'RFQs & quotes', href: '/supply/rfqs', icon: 'message-square' },
      { type: 'module', slug: 'supply.purchase-orders', name: 'Purchase orders', href: '/supply/purchase-orders', icon: 'file-invoice' },
      { type: 'module', slug: 'supply.receiving', name: 'Receiving', href: '/supply/receiving', icon: 'download' },
      { type: 'module', slug: 'supply.inbound-qc', name: 'Inbound QC', href: '/supply/inbound-qc', icon: 'clipboard-list' },
      { type: 'module', slug: 'supply.discrepancies', name: 'Receiving discrepancies', href: '/supply/discrepancies', icon: 'clipboard-list' },
      { type: 'module', slug: 'supply.returns', name: 'Returns', href: '/supply/returns', icon: 'repeat' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.logistics',
    name: 'Logistics',
    icon: 'globe',
    children: [
      { type: 'module', slug: 'supply.shipments', name: 'Inbound shipments', href: '/supply/shipments', icon: 'send' },
      { type: 'module', slug: 'supply.asn', name: 'Advance notices', href: '/supply/asn', icon: 'truck' },
      { type: 'module', slug: 'supply.landed-costs', name: 'Landed costs', href: '/supply/landed-costs', icon: 'scale' },
      { type: 'module', slug: 'supply.transport', name: 'Transportation', href: '/supply/transport', icon: 'truck' },
      { type: 'module', slug: 'supply.partner-fulfillment', name: 'Partner fulfillment', href: '/supply/partner-fulfillment', icon: 'package' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.spend',
    name: 'Spend',
    icon: 'wallet',
    children: [
      { type: 'module', slug: 'supply.invoices', name: 'Vendor invoices', href: '/supply/invoices', icon: 'receipt' },
      { type: 'module', slug: 'supply.unbilled', name: 'Received, not invoiced', href: '/supply/unbilled', icon: 'scale' },
      { type: 'module', slug: 'supply.payment-runs', name: 'Payment runs', href: '/supply/payment-runs', icon: 'banknote' },
      { type: 'module', slug: 'supply.budgets', name: 'Budgets', href: '/supply/budgets', icon: 'target' },
      { type: 'module', slug: 'supply.spend.analytics', name: 'Spend analytics', href: '/supply/spend-analytics', icon: 'pie-chart' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.asset-mgmt',
    name: 'Assets',
    icon: 'monitor',
    children: [
      { type: 'module', slug: 'supply.assets', name: 'Assets', href: '/supply/assets', icon: 'monitor' },
      { type: 'module', slug: 'supply.licenses', name: 'Licenses', href: '/supply/licenses', icon: 'key' },
      { type: 'module', slug: 'supply.maintenance', name: 'Maintenance', href: '/supply/maintenance', icon: 'settings' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.admin',
    name: 'Setup',
    icon: 'settings',
    children: [
      { type: 'module', slug: 'supply.settings', name: 'Settings', href: '/supply/settings', icon: 'settings' },
      { type: 'module', slug: 'supply.automation', name: 'Automation', href: '/supply/automation', icon: 'zap' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'supply.cap',
    name: 'Supply capabilities',
    icon: 'shield',
    children: [
      { type: 'module', slug: 'supply.cap.stock-post', name: 'Post stock adjustments', href: '/supply/adjustments' },
      { type: 'module', slug: 'supply.cap.vendor-approve', name: 'Approve and block vendors', href: '/supply/vendors' },
      { type: 'module', slug: 'supply.cap.payments', name: 'Record vendor payments', href: '/supply/invoices' },
      { type: 'module', slug: 'supply.cap.match-override', name: 'Override invoice match exceptions', href: '/supply/invoices' },
      { type: 'module', slug: 'supply.cap.asset-dispose', name: 'Dispose and write off assets', href: '/supply/assets' },
      { type: 'module', slug: 'supply.cap.cost-view', name: 'View stock cost and valuation', href: '/supply/stock' },
    ],
  },
];
