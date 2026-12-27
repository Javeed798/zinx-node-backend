import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { ensureFinanceDefaults, loadFinanceSettings } from '../finance/access.js';
import { SOURCE_TYPES, type SystemKey } from '../finance/common.js';
import { assertOpenPeriod, createJournal, ensureSystemAccount, openDate, type JournalLineInput } from '../finance/journal.js';
import { money } from '../supply/common.js';

const PAYROLL_ACCOUNTS: SystemKey[] = [
  'salaries_expense',
  'employer_contrib',
  'bank',
  'statutory_payable',
  'benefits_payable',
  'employee_loans',
  'salaries_payable',
];

export type PayrollBooksInput = {
  workspaceId: string;
  runId: string;
  label: string;
  periodEnd: string;
  userId: string;
  gross: number;
  net: number;
  loanRecovery: number;
  statutoryEmployee: number;
  statutoryEmployer: number;
  benefitsEmployee: number;
  benefitsEmployer: number;
  otherDeductions: number;
};

export async function postPayrollJournal(tx: SqlExecutor, input: PayrollBooksInput): Promise<{ id: string; number: string } | null> {
  const existing = await tx.query<{ id: string; number: string }>(
    `SELECT id, number FROM fin_journal_entries
      WHERE workspace_id = $1 AND source_type = $2 AND source_id = $3`,
    [input.workspaceId, SOURCE_TYPES.payroll, input.runId],
  );
  if (existing[0]) return existing[0];

  const [org] = await tx.query<{ id: string }>(`SELECT organization_id AS id FROM core_workspaces WHERE id = $1`, [input.workspaceId]);
  if (!org) return null;
  await ensureFinanceDefaults(tx, org.id, input.workspaceId);
  await attachPayrollAccountKeys(tx, input.workspaceId);

  const accounts = {} as Record<SystemKey, string>;
  for (const key of PAYROLL_ACCOUNTS) accounts[key] = await ensureSystemAccount(tx, input.workspaceId, key);

  const settings = await loadFinanceSettings(tx, input.workspaceId);
  const entryDate = openDate(input.periodEnd, settings.lockDate);
  assertOpenPeriod(entryDate, settings.lockDate);

  const gross = money(input.gross);
  const net = money(input.net);
  const loans = money(input.loanRecovery);
  const statutory = money(input.statutoryEmployee + input.statutoryEmployer);
  const benefits = money(input.benefitsEmployee + input.benefitsEmployer);
  const other = money(input.otherDeductions);
  const employer = money(input.statutoryEmployer + input.benefitsEmployer);

  const lines: JournalLineInput[] = [
    { accountId: accounts.salaries_expense, debit: gross, credit: 0, description: 'Gross payroll' },
    { accountId: accounts.employer_contrib, debit: employer, credit: 0, description: 'Employer statutory and benefits' },
    { accountId: accounts.bank, debit: 0, credit: net, description: 'Net pay' },
    { accountId: accounts.statutory_payable, debit: 0, credit: statutory, description: 'Statutory withholdings' },
    { accountId: accounts.benefits_payable, debit: 0, credit: benefits, description: 'Benefit premiums' },
    { accountId: accounts.employee_loans, debit: 0, credit: loans, description: 'Loan recoveries' },
    { accountId: accounts.salaries_payable, debit: 0, credit: other, description: 'Other payroll deductions' },
  ];

  const debit = money(gross + employer);
  const credit = money(net + statutory + benefits + loans + other);
  if (debit !== credit) {
    const gap = money(debit - credit);
    if (gap > 0) lines.push({ accountId: accounts.salaries_payable, debit: 0, credit: gap, description: 'Payroll rounding' });
    else lines.push({ accountId: accounts.salaries_expense, debit: Math.abs(gap), credit: 0, description: 'Payroll rounding' });
  }

  return createJournal(tx, {
    organizationId: org.id,
    workspaceId: input.workspaceId,
    entryDate,
    memo: `Payroll ${input.label}`,
    currency: settings.baseCurrency,
    lines,
    status: 'posted',
    userId: input.userId,
    sourceType: SOURCE_TYPES.payroll,
    sourceId: input.runId,
    sourceRef: input.label,
  });
}

async function attachPayrollAccountKeys(tx: SqlExecutor, workspaceId: string): Promise<void> {
  await tx.query(
    `UPDATE fin_accounts SET system_key = 'salaries_expense'
      WHERE workspace_id = $1 AND lower(code) = '6100' AND system_key IS NULL
        AND NOT EXISTS (SELECT 1 FROM fin_accounts a2 WHERE a2.workspace_id = $1 AND a2.system_key = 'salaries_expense')`,
    [workspaceId],
  );
  await tx.query(
    `UPDATE fin_accounts SET system_key = 'salaries_payable'
      WHERE workspace_id = $1 AND lower(code) = '2300' AND system_key IS NULL
        AND NOT EXISTS (SELECT 1 FROM fin_accounts a2 WHERE a2.workspace_id = $1 AND a2.system_key = 'salaries_payable')`,
    [workspaceId],
  );
}
