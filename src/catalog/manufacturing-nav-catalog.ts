import type { NavCatalogNode } from './nav-catalog.js';

/**
 * Manufacturing product (`mfg`): engineering data (bills of materials, work centers, change
 * orders, costing), production (orders, planning, shop floor, scheduling, subcontracting),
 * quality and performance insights. Stock moves through the Supply ledger.
 * Engineering comes first so a BOM and work center exist before a production order.
 */
export const MANUFACTURING_NAV_CHILDREN: readonly NavCatalogNode[] = [
  {
    type: 'subsidebar',
    slug: 'manufacturing.home',
    name: 'Overview',
    icon: 'layout-dashboard',
    children: [
      { type: 'module', slug: 'manufacturing.dashboard', name: 'Dashboard', href: '/manufacturing', icon: 'layout-dashboard' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'manufacturing.engineering',
    name: 'Engineering',
    icon: 'layers',
    children: [
      { type: 'module', slug: 'manufacturing.boms', name: 'Bills of materials', href: '/manufacturing/boms', icon: 'layers' },
      { type: 'module', slug: 'manufacturing.work-centers', name: 'Work centers', href: '/manufacturing/work-centers', icon: 'wrench' },
      { type: 'module', slug: 'manufacturing.routings', name: 'Routings', href: '/manufacturing/routings', icon: 'layers' },
      { type: 'module', slug: 'manufacturing.instructions', name: 'Work instructions', href: '/manufacturing/instructions', icon: 'clipboard-list' },
      { type: 'module', slug: 'manufacturing.costing', name: 'Costing & where-used', href: '/manufacturing/costing', icon: 'scale' },
      { type: 'module', slug: 'manufacturing.change-orders', name: 'Change orders', href: '/manufacturing/change-orders', icon: 'repeat' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'manufacturing.production',
    name: 'Production',
    icon: 'factory',
    children: [
      { type: 'module', slug: 'manufacturing.planning', name: 'Material planning', href: '/manufacturing/planning', icon: 'activity' },
      { type: 'module', slug: 'manufacturing.schedule', name: 'Schedule', href: '/manufacturing/schedule', icon: 'gantt' },
      { type: 'module', slug: 'manufacturing.capacity', name: 'Capacity', href: '/manufacturing/capacity', icon: 'bar-chart-2' },
      { type: 'module', slug: 'manufacturing.orders', name: 'Production orders', href: '/manufacturing/orders', icon: 'clipboard-list' },
      { type: 'module', slug: 'manufacturing.shop-floor', name: 'Shop floor', href: '/manufacturing/shop-floor', icon: 'timer' },
      { type: 'module', slug: 'manufacturing.handover', name: 'Shift handover', href: '/manufacturing/handover', icon: 'repeat' },
      { type: 'module', slug: 'manufacturing.changeovers', name: 'Changeovers', href: '/manufacturing/changeovers', icon: 'repeat' },
      { type: 'module', slug: 'manufacturing.clearance', name: 'Line clearance', href: '/manufacturing/clearance', icon: 'clipboard-list' },
      { type: 'module', slug: 'manufacturing.andon', name: 'Andon', href: '/manufacturing/andon', icon: 'activity' },
      { type: 'module', slug: 'manufacturing.subcontracting', name: 'Subcontracting', href: '/manufacturing/subcontracting', icon: 'truck' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'manufacturing.quality',
    name: 'Quality',
    icon: 'shield',
    children: [
      { type: 'module', slug: 'manufacturing.inspection-plans', name: 'Inspection plans', href: '/manufacturing/inspection-plans', icon: 'clipboard-list' },
      { type: 'module', slug: 'manufacturing.quality-checks', name: 'Quality checks', href: '/manufacturing/quality-checks', icon: 'check-circle' },
      { type: 'module', slug: 'manufacturing.fai', name: 'First-article inspections', href: '/manufacturing/fai', icon: 'check-circle' },
      { type: 'module', slug: 'manufacturing.batches', name: 'Batch records', href: '/manufacturing/batches', icon: 'clipboard-list' },
      { type: 'module', slug: 'manufacturing.ncr', name: 'Non-conformances', href: '/manufacturing/ncr', icon: 'shield' },
      { type: 'module', slug: 'manufacturing.rework', name: 'Rework orders', href: '/manufacturing/rework', icon: 'repeat' },
      { type: 'module', slug: 'manufacturing.tooling', name: 'Tooling', href: '/manufacturing/tooling', icon: 'wrench' },
      { type: 'module', slug: 'manufacturing.calibration', name: 'Tool calibration', href: '/manufacturing/calibration', icon: 'wrench' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'manufacturing.insights',
    name: 'Insights',
    icon: 'pie-chart',
    children: [
      { type: 'module', slug: 'manufacturing.oee', name: 'OEE & losses', href: '/manufacturing/oee', icon: 'target' },
      { type: 'module', slug: 'manufacturing.downtime', name: 'Downtime', href: '/manufacturing/downtime', icon: 'clock' },
      { type: 'module', slug: 'manufacturing.traceability', name: 'Traceability', href: '/manufacturing/traceability', icon: 'search' },
      { type: 'module', slug: 'manufacturing.iot', name: 'IoT', href: '/manufacturing/iot', icon: 'activity' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'manufacturing.setup',
    name: 'Setup',
    icon: 'settings',
    children: [
      { type: 'module', slug: 'manufacturing.reason-codes', name: 'Reason codes', href: '/manufacturing/reason-codes', icon: 'tag' },
    ],
  },
];
