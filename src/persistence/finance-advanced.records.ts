import { Column, Entity, PrimaryColumn } from 'typeorm';

import { numeric } from './numeric.transformer.js';

@Entity({ name: 'fin_cash_receipts' })
export class FinCashReceiptRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'organization_id' })
  organizationId!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'uuid', name: 'company_id', nullable: true })
  companyId!: string | null;

  @Column({ type: 'date', name: 'received_on' })
  receivedOn!: string;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'numeric', transformer: numeric })
  unapplied!: number;

  @Column({ type: 'text' })
  method!: string;

  @Column({ type: 'text', nullable: true })
  reference!: string | null;

  @Column({ type: 'text' })
  status!: 'open' | 'applied' | 'void';

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;
}

@Entity({ name: 'fin_cash_applications' })
export class FinCashApplicationRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'receipt_id' })
  receiptId!: string;

  @Column({ type: 'uuid', name: 'invoice_id' })
  invoiceId!: string;

  @Column({ type: 'uuid', name: 'payment_id', nullable: true })
  paymentId!: string | null;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_books' })
export class FinBookRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  code!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text' })
  kind!: 'primary' | 'tax' | 'ifrs' | 'management';

  @Column({ type: 'boolean', name: 'is_primary' })
  isPrimary!: boolean;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_book_adjustments' })
export class FinBookAdjustmentRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'uuid', name: 'book_id' })
  bookId!: string;

  @Column({ type: 'uuid', name: 'account_id' })
  accountId!: string;

  @Column({ type: 'date', name: 'entry_date' })
  entryDate!: string;

  @Column({ type: 'numeric', transformer: numeric })
  debit!: number;

  @Column({ type: 'numeric', transformer: numeric })
  credit!: number;

  @Column({ type: 'text', nullable: true })
  memo!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_withholding_runs' })
export class FinWithholdingRunRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'text' })
  number!: string;

  @Column({ type: 'date', name: 'as_of' })
  asOf!: string;

  @Column({ type: 'numeric', transformer: numeric })
  rate!: number;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_deferred_tax_runs' })
export class FinDeferredTaxRunRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'workspace_id' })
  workspaceId!: string;

  @Column({ type: 'date', name: 'as_of' })
  asOf!: string;

  @Column({ type: 'numeric', transformer: numeric })
  rate!: number;

  @Column({ type: 'numeric', name: 'temporary_diff', transformer: numeric })
  temporaryDiff!: number;

  @Column({ type: 'numeric', transformer: numeric })
  amount!: number;

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}

@Entity({ name: 'fin_ic_netting' })
export class FinIcNettingRecord {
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

  @Column({ type: 'numeric', transformer: numeric })
  receivable!: number;

  @Column({ type: 'numeric', transformer: numeric })
  payable!: number;

  @Column({ type: 'numeric', transformer: numeric })
  net!: number;

  @Column({ type: 'text' })
  status!: 'proposed' | 'settled';

  @Column({ type: 'uuid', name: 'journal_id', nullable: true })
  journalId!: string | null;

  @Column({ type: 'uuid', name: 'created_by', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
