export const FINANCE_SLUGS = {
  dashboard: 'finance.dashboard',
  reports: 'finance.reports',
  accounts: 'finance.accounts',
  ledger: 'finance.ledger',
  receivables: 'finance.invoices',
  payables: 'finance.bills',
  expenses: 'finance.expenses',
  settings: 'finance.settings',
  periods: 'finance.periods',
  banking: 'finance.banking',
  recurring: 'finance.recurring',
  segments: 'finance.segments',
  entities: 'finance.entities',
  currencies: 'finance.currencies',
  intercompany: 'finance.intercompany',
  consolidation: 'finance.consolidation',
  planning: 'finance.planning',
  variance: 'finance.variance',
  revenue: 'finance.revenue',
} as const;

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export const ACCOUNT_TYPES: readonly AccountType[] = ['asset', 'liability', 'equity', 'revenue', 'expense'];

/** Debit-normal accounts grow with debits; the rest grow with credits. */
export function isDebitNormal(type: AccountType): boolean {
  return type === 'asset' || type === 'expense';
}

/** Accounts the subledger sync posts to. Each is seeded once per workspace and cannot be deleted. */
export type SystemKey =
  | 'cash'
  | 'bank'
  | 'ar'
  | 'inventory'
  | 'tax_receivable'
  | 'ap'
  | 'reimbursements'
  | 'tax_payable'
  | 'retained_earnings'
  | 'revenue'
  | 'purchases'
  | 'employee_expenses'
  | 'ic_receivable'
  | 'ic_payable'
  | 'fx_gain_loss'
  | 'deferred_revenue';

export const DEFAULT_CHART: readonly { code: string; name: string; type: AccountType; subtype: string; systemKey?: SystemKey }[] = [
  { code: '1000', name: 'Cash in hand', type: 'asset', subtype: 'cash', systemKey: 'cash' },
  { code: '1010', name: 'Bank account', type: 'asset', subtype: 'bank', systemKey: 'bank' },
  { code: '1100', name: 'Accounts receivable', type: 'asset', subtype: 'receivable', systemKey: 'ar' },
  { code: '1200', name: 'Inventory', type: 'asset', subtype: 'current', systemKey: 'inventory' },
  { code: '1300', name: 'Input tax credit', type: 'asset', subtype: 'current', systemKey: 'tax_receivable' },
  { code: '1400', name: 'Intercompany receivable', type: 'asset', subtype: 'intercompany', systemKey: 'ic_receivable' },
  { code: '1500', name: 'Fixed assets', type: 'asset', subtype: 'fixed' },
  { code: '1590', name: 'Accumulated depreciation', type: 'asset', subtype: 'fixed' },
  { code: '2000', name: 'Accounts payable', type: 'liability', subtype: 'payable', systemKey: 'ap' },
  { code: '2100', name: 'Employee reimbursements payable', type: 'liability', subtype: 'payable', systemKey: 'reimbursements' },
  { code: '2200', name: 'Output tax payable', type: 'liability', subtype: 'current', systemKey: 'tax_payable' },
  { code: '2300', name: 'Salaries payable', type: 'liability', subtype: 'current' },
  { code: '2400', name: 'Intercompany payable', type: 'liability', subtype: 'intercompany', systemKey: 'ic_payable' },
  { code: '2450', name: 'Deferred revenue', type: 'liability', subtype: 'current', systemKey: 'deferred_revenue' },
  { code: '2500', name: 'Loans', type: 'liability', subtype: 'long_term' },
  { code: '3000', name: "Owner's capital", type: 'equity', subtype: 'capital' },
  { code: '3100', name: 'Retained earnings', type: 'equity', subtype: 'retained', systemKey: 'retained_earnings' },
  { code: '4000', name: 'Sales revenue', type: 'revenue', subtype: 'operating', systemKey: 'revenue' },
  { code: '4100', name: 'Service revenue', type: 'revenue', subtype: 'operating' },
  { code: '4900', name: 'Other income', type: 'revenue', subtype: 'other' },
  { code: '4950', name: 'Foreign exchange gain / loss', type: 'revenue', subtype: 'other', systemKey: 'fx_gain_loss' },
  { code: '5000', name: 'Cost of goods sold', type: 'expense', subtype: 'cogs' },
  { code: '6000', name: 'Purchases and supplies', type: 'expense', subtype: 'operating', systemKey: 'purchases' },
  { code: '6100', name: 'Salaries and wages', type: 'expense', subtype: 'operating' },
  { code: '6200', name: 'Travel and employee expenses', type: 'expense', subtype: 'operating', systemKey: 'employee_expenses' },
  { code: '6300', name: 'Rent', type: 'expense', subtype: 'operating' },
  { code: '6400', name: 'Utilities', type: 'expense', subtype: 'operating' },
  { code: '6500', name: 'Software and subscriptions', type: 'expense', subtype: 'operating' },
  { code: '6600', name: 'Depreciation', type: 'expense', subtype: 'operating' },
  { code: '6900', name: 'Bank charges', type: 'expense', subtype: 'other' },
];

/** Journal `source_type` values written by the subledger sync. */
export const SOURCE_TYPES = {
  manual: 'manual',
  reversal: 'reversal',
  crmInvoice: 'crm_invoice',
  crmReceipt: 'crm_receipt',
  salesPayment: 'sls_payment',
  salesCreditNote: 'sls_credit_note',
  vendorInvoice: 'scm_invoice',
  vendorPayment: 'scm_payment',
  expenseClaim: 'peo_expense',
  expenseReimbursement: 'peo_reimbursement',
  bankLine: 'fin_bank_line',
  recurring: 'fin_recurring',
  revaluation: 'fin_revaluation',
  intercompany: 'fin_intercompany',
  revenueDeferral: 'fin_rev_deferral',
  revenueRecognition: 'fin_rev_recognition',
} as const;

/** Entries a user may reverse from the ledger; everything else is owned by its source document. */
export const REVERSIBLE_SOURCES: readonly string[] = [SOURCE_TYPES.manual, SOURCE_TYPES.recurring];

export const SOURCE_LABELS: Record<string, string> = {
  manual: 'Manual entry',
  reversal: 'Reversal',
  crm_invoice: 'Customer invoice',
  crm_receipt: 'Customer payment',
  sls_payment: 'Payment received',
  sls_credit_note: 'Customer credit note',
  scm_invoice: 'Vendor invoice',
  scm_payment: 'Vendor payment',
  peo_expense: 'Expense claim',
  peo_reimbursement: 'Expense reimbursement',
  fin_bank_line: 'Bank transaction',
  fin_recurring: 'Recurring entry',
  fin_revaluation: 'FX revaluation',
  fin_intercompany: 'Intercompany',
  fin_rev_deferral: 'Revenue deferral',
  fin_rev_recognition: 'Revenue recognition',
};
