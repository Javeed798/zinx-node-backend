import type { NavCatalogNode } from './nav-catalog.js';

/**
 * Finance product (`fin`): general ledger plus read-side views over the subledgers
 * that post into it (CRM customer invoices, Supply vendor invoices, People expense claims).
 * Setup masters come first, then books, subledgers, close, planning, and controller desks.
 */
export const FINANCE_NAV_CHILDREN: readonly NavCatalogNode[] = [
  {
    type: 'subsidebar',
    slug: 'finance.home',
    name: 'Overview',
    icon: 'layout-dashboard',
    children: [
      { type: 'module', slug: 'finance.dashboard', name: 'Dashboard', href: '/finance', icon: 'layout-dashboard' },
      { type: 'module', slug: 'finance.reports', name: 'Financial statements', href: '/finance/reports', icon: 'bar-chart-2' },
      { type: 'module', slug: 'finance.cash-forecast', name: 'Cash forecast', href: '/finance/cash-forecast', icon: 'trending-up' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.admin',
    name: 'Setup',
    icon: 'settings',
    children: [
      { type: 'module', slug: 'finance.entities', name: 'Entities', href: '/finance/entities', icon: 'building' },
      { type: 'module', slug: 'finance.currencies', name: 'Currencies & FX', href: '/finance/currencies', icon: 'coins' },
      { type: 'module', slug: 'finance.segments', name: 'Segments', href: '/finance/segments', icon: 'tag' },
      { type: 'module', slug: 'finance.settings', name: 'Settings', href: '/finance/settings', icon: 'settings' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.books',
    name: 'General ledger',
    icon: 'book',
    children: [
      { type: 'module', slug: 'finance.accounts', name: 'Chart of accounts', href: '/finance/accounts', icon: 'list' },
      { type: 'module', slug: 'finance.ledger', name: 'Journal entries', href: '/finance/ledger', icon: 'scale' },
      { type: 'module', slug: 'finance.recurring', name: 'Recurring entries', href: '/finance/recurring', icon: 'repeat' },
      { type: 'module', slug: 'finance.revenue', name: 'Revenue recognition', href: '/finance/revenue', icon: 'clock' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.subledgers',
    name: 'Receivables & payables',
    icon: 'wallet',
    children: [
      { type: 'module', slug: 'finance.invoices', name: 'Receivables', href: '/finance/invoices', icon: 'file-text' },
      { type: 'module', slug: 'finance.bills', name: 'Payables', href: '/finance/bills', icon: 'receipt' },
      { type: 'module', slug: 'finance.expenses', name: 'Employee expenses', href: '/finance/expenses', icon: 'credit-card' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.close',
    name: 'Banking & close',
    icon: 'banknote',
    children: [
      { type: 'module', slug: 'finance.banking', name: 'Bank reconciliation', href: '/finance/banking', icon: 'banknote' },
      { type: 'module', slug: 'finance.periods', name: 'Period close', href: '/finance/periods', icon: 'lock' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.epm',
    name: 'Planning',
    icon: 'target',
    children: [
      { type: 'module', slug: 'finance.planning', name: 'Budgets & forecasts', href: '/finance/planning', icon: 'target' },
      { type: 'module', slug: 'finance.variance', name: 'Budget vs actual', href: '/finance/planning/variance', icon: 'bar-chart-2' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.global',
    name: 'Global',
    icon: 'globe',
    children: [
      { type: 'module', slug: 'finance.intercompany', name: 'Intercompany', href: '/finance/intercompany', icon: 'arrow-left-right' },
      { type: 'module', slug: 'finance.consolidation', name: 'Consolidation', href: '/finance/consolidation', icon: 'layers' },
    ],
  },
  {
    type: 'subsidebar',
    slug: 'finance.controller',
    name: 'Controller',
    icon: 'clipboard-check',
    children: [
      { type: 'module', slug: 'finance.cockpit', name: 'CFO cockpit', href: '/finance/cockpit', icon: 'gauge' },
      { type: 'module', slug: 'finance.approvals', name: 'Journal approvals', href: '/finance/approvals', icon: 'check-circle' },
      { type: 'module', slug: 'finance.reconciliations', name: 'Account reconciliations', href: '/finance/reconciliations', icon: 'clipboard-check' },
      { type: 'module', slug: 'finance.flux', name: 'Flux analysis', href: '/finance/flux', icon: 'activity' },
      { type: 'module', slug: 'finance.credit', name: 'Credit & dunning', href: '/finance/credit', icon: 'alert-circle' },
      { type: 'module', slug: 'finance.treasury', name: 'Treasury', href: '/finance/treasury', icon: 'landmark' },
      { type: 'module', slug: 'finance.assets', name: 'Fixed assets', href: '/finance/assets', icon: 'building' },
      { type: 'module', slug: 'finance.leases', name: 'Leases', href: '/finance/leases', icon: 'key' },
      { type: 'module', slug: 'finance.schedules', name: 'Prepaids & accruals', href: '/finance/schedules', icon: 'calendar' },
      { type: 'module', slug: 'finance.allocations', name: 'Allocations', href: '/finance/allocations', icon: 'share-2' },
      { type: 'module', slug: 'finance.budget-control', name: 'Budget control', href: '/finance/budget-control', icon: 'slash' },
      { type: 'module', slug: 'finance.ic-match', name: 'Intercompany matching', href: '/finance/ic-match', icon: 'git-compare' },
      { type: 'module', slug: 'finance.provisions', name: 'Bad debt provisions', href: '/finance/provisions', icon: 'shield' },
      { type: 'module', slug: 'finance.tax', name: 'Tax', href: '/finance/tax', icon: 'percent' },
      { type: 'module', slug: 'finance.year-end', name: 'Year-end close', href: '/finance/year-end', icon: 'flag' },
    ],
  },
];
