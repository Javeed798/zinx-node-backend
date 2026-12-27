import { Column, Entity, PrimaryColumn } from 'typeorm';

import { numeric } from './numeric.transformer.js';

@Entity({ name: 'fin_control_settings' })
export class FinControlSettingsRecord {
  @PrimaryColumn('uuid', { name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'boolean', name: 'require_journal_approval' })
  requireJournalApproval!: boolean;

  @Column({ type: 'numeric', name: 'journal_approval_threshold', transformer: numeric })
  journalApprovalThreshold!: number;

  @Column({ type: 'text', name: 'budget_control_mode' })
  budgetControlMode!: 'off' | 'warn' | 'block';

  @Column({ type: 'int', name: 'dunning_days', array: true })
  dunningDays!: number[];

  @Column({ type: 'uuid', name: 'default_tax_code_id', nullable: true })
  defaultTaxCodeId!: string | null;

  @Column({ type: 'numeric', name: 'deferred_tax_rate', transformer: numeric })
  deferredTaxRate!: number;

  @Column({ type: 'numeric', name: 'withholding_rate', transformer: numeric })
  withholdingRate!: number;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_fixed_assets' })
export class FinFixedAssetRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  category!: string;

  @Column({ type: 'date', name: 'acquired_on' })
  acquiredOn!: string;

  @Column({ type: 'date', name: 'in_service_on' })
  inServiceOn!: string;

  @Column({ type: 'numeric', transformer: numeric })
  cost!: number;

  @Column({ type: 'numeric', transformer: numeric })
  salvage!: number;

  @Column({ type: 'int', name: 'useful_life_months' })
  usefulLifeMonths!: number;

  @Column({ type: 'text' })
  method!: 'straight_line' | 'declining_balance' | 'none';

  @Column({ type: 'text', name: 'tax_method' })
  taxMethod!: 'straight_line' | 'declining_balance' | 'none' | 'macrs';

  @Column({ type: 'int', name: 'tax_life_months', nullable: true })
  taxLifeMonths!: number | null;

  @Column({ type: 'numeric', transformer: numeric })
  accumulated!: number;

  @Column({ type: 'numeric', name: 'tax_accumulated', transformer: numeric })
  taxAccumulated!: number;

  @Column({ type: 'numeric', name: 'book_value', transformer: numeric })
  bookValue!: number;

  @Column({ type: 'date', name: 'depreciated_through', nullable: true })
  depreciatedThrough!: string | null;

  @Column({ type: 'text' })
  status!: 'draft' | 'active' | 'impaired' | 'disposed';

  @Column({ type: 'uuid', name: 'asset_account_id', nullable: true })
  assetAccountId!: string | null;

  @Column({ type: 'uuid', name: 'accum_account_id', nullable: true })
  accumAccountId!: string | null;

  @Column({ type: 'uuid', name: 'expense_account_id', nullable: true })
  expenseAccountId!: string | null;

  @Column({ type: 'uuid', name: 'department_id', nullable: true })
  departmentId!: string | null;

  @Column({ type: 'uuid', name: 'location_id', nullable: true })
  locationId!: string | null;

  @Column({ type: 'uuid', name: 'source_asset_id', nullable: true })
  sourceAssetId!: string | null;

  @Column({ type: 'date', name: 'disposed_on', nullable: true })
  disposedOn!: string | null;

  @Column({ type: 'numeric', name: 'disposal_proceeds', nullable: true, transformer: numeric })
  disposalProceeds!: number | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_fa_depreciation' })
export class FinFaDepreciationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'asset_id' })
  assetId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'text' })
  book!: 'gaap' | 'tax';

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'numeric', name: 'opening_value', transformer: numeric })
  openingValue!: number;

  @Column({ type: 'numeric', name: 'closing_value', transformer: numeric })
  closingValue!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_tax_codes' })
export class FinTaxCodeRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  code!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  kind!: 'vat' | 'gst' | 'sales' | 'withholding' | 'exempt';

  @Column({ type: 'numeric', transformer: numeric })
  rate!: number;

  @Column({ type: 'text', nullable: true })
  jurisdiction!: string | null;

  @Column({ type: 'boolean' })
  recoverable!: boolean;

  @Column({ type: 'boolean', name: 'reverse_charge' })
  reverseCharge!: boolean;

  @Column({ type: 'boolean', name: 'is_active' })
  isActive!: boolean;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_tax_returns' })
export class FinTaxReturnRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'date', name: 'period_start' })
  periodStart!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'numeric', name: 'output_tax', transformer: numeric })
  outputTax!: number;

  @Column({ type: 'numeric', name: 'input_tax', transformer: numeric })
  inputTax!: number;

  @Column({ type: 'numeric', name: 'net_payable', transformer: numeric })
  netPayable!: number;

  @Column({ type: 'text' })
  status!: 'draft' | 'filed' | 'paid';

  @Column({ type: 'timestamptz', name: 'filed_at', nullable: true })
  filedAt!: Date | null;

  @Column({ type: 'uuid', name: 'filed_by', nullable: true })
  filedBy!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'text', nullable: true })
  regime!: string | null;

  @Column({ type: 'jsonb', default: {} })
  boxes!: Record<string, number>;

  @Column({ type: 'numeric', name: 'invoice_output', nullable: true, transformer: numeric })
  invoiceOutput!: number | null;

  @Column({ type: 'numeric', name: 'invoice_input', nullable: true, transformer: numeric })
  invoiceInput!: number | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_account_recs' })
export class FinAccountRecRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'account_id' })
  accountId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'numeric', name: 'gl_balance', transformer: numeric })
  glBalance!: number;

  @Column({ type: 'numeric', name: 'support_balance', transformer: numeric })
  supportBalance!: number;

  @Column({ type: 'numeric', transformer: numeric })
  difference!: number;

  @Column({ type: 'text' })
  risk!: 'low' | 'medium' | 'high';

  @Column({ type: 'text' })
  status!: 'open' | 'prepared' | 'certified' | 'rejected';

  @Column({ type: 'uuid', name: 'preparer_id', nullable: true })
  preparerId!: string | null;

  @Column({ type: 'uuid', name: 'reviewer_id', nullable: true })
  reviewerId!: string | null;

  @Column({ type: 'timestamptz', name: 'certified_at', nullable: true })
  certifiedAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_account_rec_items' })
export class FinAccountRecItemRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'rec_id' })
  recId!: string;

  @Column({ type: 'text' })
  description!: string;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'date', name: 'item_date', nullable: true })
  itemDate!: string | null;

  @Column({ type: 'boolean' })
  cleared!: boolean;
}

@Entity({ name: 'fin_allocation_rules' })
export class FinAllocationRuleRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'uuid', name: 'source_account_id' })
  sourceAccountId!: string;

  @Column({ type: 'uuid', name: 'source_department_id', nullable: true })
  sourceDepartmentId!: string | null;

  @Column({ type: 'text' })
  basis!: 'percent' | 'equal' | 'headcount';

  @Column({ type: 'boolean', name: 'is_active' })
  isActive!: boolean;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_allocation_targets' })
export class FinAllocationTargetRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'rule_id' })
  ruleId!: string;

  @Column({ type: 'uuid', name: 'account_id' })
  accountId!: string;

  @Column({ type: 'uuid', name: 'department_id', nullable: true })
  departmentId!: string | null;

  @Column({ type: 'numeric', transformer: numeric })
  percent!: number;
}

@Entity({ name: 'fin_allocation_runs' })
export class FinAllocationRunRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'rule_id' })
  ruleId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_schedules' })
export class FinScheduleRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'text' })
  kind!: 'prepaid' | 'accrual' | 'deferral';

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'date', name: 'start_on' })
  startOn!: string;

  @Column({ type: 'int' })
  periods!: number;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'numeric', transformer: numeric })
  remaining!: number;

  @Column({ type: 'uuid', name: 'debit_account_id' })
  debitAccountId!: string;

  @Column({ type: 'uuid', name: 'credit_account_id' })
  creditAccountId!: string;

  @Column({ type: 'text' })
  status!: 'active' | 'complete' | 'cancelled';

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_schedule_lines' })
export class FinScheduleLineRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'schedule_id' })
  scheduleId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'timestamptz', name: 'posted_at', nullable: true })
  postedAt!: Date | null;
}

@Entity({ name: 'fin_journal_approvals' })
export class FinJournalApprovalRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'journal_id' })
  journalId!: string;

  @Column({ type: 'text' })
  status!: 'pending' | 'approved' | 'rejected';

  @Column({ type: 'uuid', name: 'requested_by', nullable: true })
  requestedBy!: string | null;

  @Column({ type: 'uuid', name: 'decided_by', nullable: true })
  decidedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'decided_at', nullable: true })
  decidedAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_year_end_runs' })
export class FinYearEndRunRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'int', name: 'fiscal_year' })
  fiscalYear!: number;

  @Column({ type: 'numeric', name: 'net_income', transformer: numeric })
  netIncome!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_flux_notes' })
export class FinFluxNoteRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'account_id' })
  accountId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'text' })
  basis!: 'prior_period' | 'prior_year';

  @Column({ type: 'numeric', transformer: numeric })
  variance!: number;

  @Column({ type: 'text' })
  explanation!: string;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_credit_limits' })
export class FinCreditLimitRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'company_id' })
  companyId!: string;

  @Column({ type: 'numeric', name: 'credit_limit', transformer: numeric })
  creditLimit!: number;

  @Column({ type: 'boolean' })
  hold!: boolean;

  @Column({ type: 'int', name: 'risk_score' })
  riskScore!: number;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', name: 'updated_by', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_dunning_runs' })
export class FinDunningRunRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'date', name: 'as_of' })
  asOf!: string;

  @Column({ type: 'int' })
  notices!: number;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_dunning_notices' })
export class FinDunningNoticeRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'run_id' })
  runId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'invoice_id' })
  invoiceId!: string;

  @Column({ type: 'uuid', name: 'company_id', nullable: true })
  companyId!: string | null;

  @Column({ type: 'int' })
  level!: number;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'int', name: 'days_overdue' })
  daysOverdue!: number;

  @Column({ type: 'text' })
  status!: 'queued' | 'sent' | 'paused';
}

@Entity({ name: 'fin_leases' })
export class FinLeaseRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  lessor!: string | null;

  @Column({ type: 'date', name: 'start_on' })
  startOn!: string;

  @Column({ type: 'int', name: 'term_months' })
  termMonths!: number;

  @Column({ type: 'numeric', transformer: numeric })
  payment!: number;

  @Column({ type: 'numeric', name: 'discount_rate', transformer: numeric })
  discountRate!: number;

  @Column({ type: 'numeric', name: 'rou_asset', transformer: numeric })
  rouAsset!: number;

  @Column({ type: 'numeric', transformer: numeric })
  liability!: number;

  @Column({ type: 'numeric', name: 'accum_dep', transformer: numeric })
  accumDep!: number;

  @Column({ type: 'text' })
  status!: 'draft' | 'active' | 'ended';

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_lease_periods' })
export class FinLeasePeriodRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'lease_id' })
  leaseId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'numeric', transformer: numeric })
  interest!: number;

  @Column({ type: 'numeric', transformer: numeric })
  principal!: number;

  @Column({ type: 'numeric', transformer: numeric })
  depreciation!: number;

  @Column({ type: 'numeric', name: 'liability_after', transformer: numeric })
  liabilityAfter!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;
}

@Entity({ name: 'fin_provisions' })
export class FinProvisionRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'date', name: 'as_of' })
  asOf!: string;

  @Column({ type: 'text' })
  method!: 'aging' | 'percent';

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_saved_reports' })
export class FinSavedReportRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  kind!: 'pnl' | 'balance_sheet' | 'trial_balance' | 'flux' | 'cash';

  @Column({ type: 'jsonb' })
  definition!: Record<string, unknown>;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_ic_matches' })
export class FinIcMatchRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'counterparty_workspace_id' })
  counterpartyWorkspaceId!: string;

  @Column({ type: 'date', name: 'period_end' })
  periodEnd!: string;

  @Column({ type: 'numeric', name: 'our_balance', transformer: numeric })
  ourBalance!: number;

  @Column({ type: 'numeric', name: 'their_balance', transformer: numeric })
  theirBalance!: number;

  @Column({ type: 'numeric', transformer: numeric })
  difference!: number;

  @Column({ type: 'text' })
  status!: 'open' | 'matched' | 'exception';

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
