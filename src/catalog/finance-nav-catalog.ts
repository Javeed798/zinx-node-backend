import type { NavCatalogNode } from './nav-catalog.js';

/**
 * Finance product (`fin`): general ledger plus read-side views over the subledgers
 * that post into it (CRM customer invoices, Supply vendor invoices, People expense claims).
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
      { type: 'module', slug: 'finance.entities', name: 'Entities', href: '/finance/entities', icon: 'building' },
      { type: 'module', slug: 'finance.currencies', name: 'Currencies & FX', href: '/finance/currencies', icon: 'coins' },
      { type: 'module', slug: 'finance.intercompany', name: 'Intercompany', href: '/finance/intercompany', icon: 'arrow-left-right' },
      { type: 'module', slug: 'finance.consolidation', name: 'Consolidation', href: '/finance/consolidation', icon: 'layers' },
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
    slug: 'finance.admin',
    name: 'Setup',
    icon: 'settings',
    children: [
      { type: 'module', slug: 'finance.segments', name: 'Segments', href: '/finance/segments', icon: 'tag' },
      { type: 'module', slug: 'finance.settings', name: 'Settings', href: '/finance/settings', icon: 'settings' },
    ],
  },
];
