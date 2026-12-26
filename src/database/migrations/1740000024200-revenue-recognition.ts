import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Revenue recognition (ASC 606 / IFRS 15 ratable recognition) and subscription proration.
 *
 * - A revenue schedule spreads one document's net amount over its service period. The amount is signed:
 *   credit notes carry negative schedules so a mid-term downgrade reduces what the original invoice releases.
 * - Each line is one calendar month; recognizing it posts deferred revenue → revenue on the month end.
 * - Subscription invoices are tagged as a regular period or a proration, and credit notes can point back
 *   at the subscription that raised them.
 */
export class RevenueRecognition1740000024200 implements MigrationInterface {
  name = 'RevenueRecognition1740000024200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE fin_rev_schedules (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        number              text NOT NULL,
        source_kind         text NOT NULL,
        invoice_id          uuid REFERENCES crm_invoices(id),
        credit_note_id      uuid REFERENCES sls_credit_notes(id),
        subscription_id     uuid REFERENCES sls_subscriptions(id) ON DELETE SET NULL,
        company_id          uuid REFERENCES crm_companies(id),
        description         text NOT NULL,
        amount              numeric(18,2) NOT NULL,
        currency            text NOT NULL,
        start_date          date NOT NULL,
        end_date            date NOT NULL,
        method              text NOT NULL DEFAULT 'daily',
        revenue_account_id  uuid REFERENCES fin_accounts(id),
        status              text NOT NULL DEFAULT 'active',
        document_date       date NOT NULL,
        deferral_entry_id   uuid REFERENCES fin_journal_entries(id),
        cancelled_at        timestamptz,
        cancel_reason       text,
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_rev_schedules_kind_check CHECK (source_kind IN ('invoice','credit_note','manual')),
        CONSTRAINT fin_rev_schedules_method_check CHECK (method IN ('daily','monthly')),
        CONSTRAINT fin_rev_schedules_status_check CHECK (status IN ('active','completed','cancelled')),
        CONSTRAINT fin_rev_schedules_dates_check CHECK (end_date >= start_date),
        CONSTRAINT fin_rev_schedules_amount_check CHECK (amount <> 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_rev_schedules_number_idx ON fin_rev_schedules (workspace_id, number)`);
    await q(`CREATE UNIQUE INDEX fin_rev_schedules_invoice_idx ON fin_rev_schedules (invoice_id) WHERE invoice_id IS NOT NULL AND status <> 'cancelled'`);
    await q(`CREATE UNIQUE INDEX fin_rev_schedules_credit_idx ON fin_rev_schedules (credit_note_id) WHERE credit_note_id IS NOT NULL AND status <> 'cancelled'`);
    await q(`CREATE INDEX fin_rev_schedules_ws_idx ON fin_rev_schedules (workspace_id, status, start_date)`);
    await q(`CREATE INDEX fin_rev_schedules_sub_idx ON fin_rev_schedules (subscription_id)`);

    await q(`
      CREATE TABLE fin_rev_schedule_lines (
        id             uuid PRIMARY KEY,
        schedule_id    uuid NOT NULL REFERENCES fin_rev_schedules(id) ON DELETE CASCADE,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        line_no        integer NOT NULL,
        period_start   date NOT NULL,
        period_end     date NOT NULL,
        amount         numeric(18,2) NOT NULL,
        recognized_on  date,
        entry_id       uuid REFERENCES fin_journal_entries(id),
        CONSTRAINT fin_rev_schedule_lines_dates_check CHECK (period_end >= period_start)
      )
    `);
    await q(`CREATE INDEX fin_rev_schedule_lines_sched_idx ON fin_rev_schedule_lines (schedule_id, line_no)`);
    await q(`CREATE INDEX fin_rev_schedule_lines_due_idx ON fin_rev_schedule_lines (workspace_id, period_end) WHERE recognized_on IS NULL`);

    await q(`ALTER TABLE sls_subscription_invoices ADD COLUMN kind text NOT NULL DEFAULT 'period'`);
    await q(`ALTER TABLE sls_subscription_invoices ADD CONSTRAINT sls_subscription_invoices_kind_check CHECK (kind IN ('period','proration'))`);
    await q(`ALTER TABLE sls_credit_notes ADD COLUMN subscription_id uuid REFERENCES sls_subscriptions(id) ON DELETE SET NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fin_rev_schedules, fin_rev_schedule_lines TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE sls_credit_notes DROP COLUMN IF EXISTS subscription_id`);
    await q(`ALTER TABLE sls_subscription_invoices DROP CONSTRAINT IF EXISTS sls_subscription_invoices_kind_check`);
    await q(`ALTER TABLE sls_subscription_invoices DROP COLUMN IF EXISTS kind`);
    await q(`DROP TABLE IF EXISTS fin_rev_schedule_lines`);
    await q(`DROP TABLE IF EXISTS fin_rev_schedules`);
  }
}
