import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Revenue desk for CRM and Sales:
 * - Quotes gain numbering, line discounts, optional lines, tax, approval routing, a public link the
 *   customer opens to accept with a typed signature, revisions, and an event trail.
 * - Subscriptions bill customers on a fixed cycle into ordinary Sales invoices, renew at term end
 *   and record every MRR movement.
 * - Commission plans pay reps on invoiced or collected revenue; approved statements are frozen snapshots.
 */
export class DealDeskRecurringCommissions1740000022100 implements MigrationInterface {
  name = 'DealDeskRecurringCommissions1740000022100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE crm_quotes
        ADD COLUMN number            text,
        ADD COLUMN discount_total    numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN tax_rate          numeric(6,2) NOT NULL DEFAULT 0,
        ADD COLUMN tax_total         numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN total             numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN terms             text,
        ADD COLUMN public_token      uuid,
        ADD COLUMN approval_status   text NOT NULL DEFAULT 'not_required',
        ADD COLUMN approval_reasons  jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN approval_note     text,
        ADD COLUMN submitted_by      uuid REFERENCES core_users(id),
        ADD COLUMN submitted_at      timestamptz,
        ADD COLUMN decided_by        uuid REFERENCES core_users(id),
        ADD COLUMN decided_at        timestamptz,
        ADD COLUMN sent_at           timestamptz,
        ADD COLUMN first_viewed_at   timestamptz,
        ADD COLUMN last_viewed_at    timestamptz,
        ADD COLUMN view_count        integer NOT NULL DEFAULT 0,
        ADD COLUMN signer_name       text,
        ADD COLUMN signer_email      text,
        ADD COLUMN signer_title      text,
        ADD COLUMN signature         text,
        ADD COLUMN signed_at         timestamptz,
        ADD COLUMN signed_ip         text,
        ADD COLUMN decline_reason    text,
        ADD COLUMN version           integer NOT NULL DEFAULT 1,
        ADD COLUMN revision_of       uuid REFERENCES crm_quotes(id)
    `);
    await q(`UPDATE crm_quotes SET total = subtotal`);
    await q(`ALTER TABLE crm_quotes DROP CONSTRAINT IF EXISTS crm_quotes_status_check`);
    await q(`ALTER TABLE crm_quotes ADD CONSTRAINT crm_quotes_status_check CHECK (status IN ('draft','sent','accepted','rejected','superseded'))`);
    await q(`ALTER TABLE crm_quotes ADD CONSTRAINT crm_quotes_approval_check CHECK (approval_status IN ('not_required','pending','approved','rejected'))`);
    await q(`CREATE UNIQUE INDEX crm_quotes_public_token_idx ON crm_quotes (public_token) WHERE public_token IS NOT NULL`);
    await q(`CREATE INDEX crm_quotes_approval_idx ON crm_quotes (workspace_id, approval_status) WHERE deleted_at IS NULL`);

    await q(`
      ALTER TABLE crm_quote_lines
        ADD COLUMN discount_pct  numeric(6,2) NOT NULL DEFAULT 0,
        ADD COLUMN optional      boolean NOT NULL DEFAULT false,
        ADD COLUMN selected      boolean NOT NULL DEFAULT true,
        ADD CONSTRAINT crm_quote_lines_discount_check CHECK (discount_pct BETWEEN 0 AND 100)
    `);

    await q(`
      CREATE TABLE crm_quote_events (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        quote_id       uuid NOT NULL REFERENCES crm_quotes(id) ON DELETE CASCADE,
        kind           text NOT NULL,
        actor_user_id  uuid REFERENCES core_users(id),
        actor_label    text,
        note           text,
        data           jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX crm_quote_events_quote_idx ON crm_quote_events (quote_id, created_at)`);

    await q(`
      CREATE TABLE crm_cpq_settings (
        workspace_id           uuid PRIMARY KEY REFERENCES core_workspaces(id),
        approval_discount_pct  numeric(6,2) NOT NULL DEFAULT 20,
        approval_total         numeric(14,2),
        default_valid_days     integer NOT NULL DEFAULT 30,
        default_tax_rate       numeric(6,2) NOT NULL DEFAULT 0,
        default_terms          text,
        updated_by             uuid REFERENCES core_users(id),
        updated_at             timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_cpq_settings_discount_check CHECK (approval_discount_pct BETWEEN 0 AND 100),
        CONSTRAINT crm_cpq_settings_days_check CHECK (default_valid_days BETWEEN 1 AND 365)
      )
    `);

    await q(`
      CREATE TABLE sls_subscriptions (
        id                  uuid PRIMARY KEY,
        organization_id     uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        number              text NOT NULL,
        company_id          uuid NOT NULL REFERENCES crm_companies(id),
        contact_id          uuid REFERENCES crm_contacts(id),
        quote_id            uuid REFERENCES crm_quotes(id),
        deal_id             uuid REFERENCES crm_deals(id),
        name                text NOT NULL,
        status              text NOT NULL DEFAULT 'draft',
        billing_interval    text NOT NULL DEFAULT 'month',
        start_date          date NOT NULL,
        anchor_date         date NOT NULL,
        cycle               integer NOT NULL DEFAULT 0,
        next_bill_date      date,
        term_months         integer,
        term_end            date,
        auto_renew          boolean NOT NULL DEFAULT true,
        renewal_uplift_pct  numeric(6,2) NOT NULL DEFAULT 0,
        payment_terms_days  integer NOT NULL DEFAULT 30,
        currency            text NOT NULL,
        mrr                 numeric(18,2) NOT NULL DEFAULT 0,
        cancel_at           date,
        cancel_reason       text,
        activated_at        timestamptz,
        paused_at           timestamptz,
        ended_at            timestamptz,
        notes               text,
        owner_user_id       uuid REFERENCES core_users(id),
        created_by          uuid REFERENCES core_users(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sls_subscriptions_status_check CHECK (status IN ('draft','active','paused','cancelled','expired')),
        CONSTRAINT sls_subscriptions_interval_check CHECK (billing_interval IN ('month','quarter','year')),
        CONSTRAINT sls_subscriptions_term_check CHECK (term_months IS NULL OR term_months BETWEEN 1 AND 120),
        CONSTRAINT sls_subscriptions_uplift_check CHECK (renewal_uplift_pct BETWEEN -100 AND 100)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_subscriptions_number_idx ON sls_subscriptions (workspace_id, number)`);
    await q(`CREATE INDEX sls_subscriptions_due_idx ON sls_subscriptions (workspace_id, status, next_bill_date)`);
    await q(`CREATE INDEX sls_subscriptions_company_idx ON sls_subscriptions (company_id)`);

    await q(`
      CREATE TABLE sls_subscription_lines (
        id               uuid PRIMARY KEY,
        subscription_id  uuid NOT NULL REFERENCES sls_subscriptions(id) ON DELETE CASCADE,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        line_no          integer NOT NULL,
        item_id          uuid REFERENCES scm_items(id),
        description      text NOT NULL,
        quantity         numeric(18,4) NOT NULL,
        unit_price       numeric(18,4) NOT NULL,
        discount_pct     numeric(6,2) NOT NULL DEFAULT 0,
        tax_rate         numeric(6,2) NOT NULL DEFAULT 0,
        CONSTRAINT sls_subscription_lines_qty_check CHECK (quantity > 0 AND unit_price >= 0)
      )
    `);
    await q(`CREATE INDEX sls_subscription_lines_sub_idx ON sls_subscription_lines (subscription_id, line_no)`);

    await q(`
      CREATE TABLE sls_subscription_invoices (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        subscription_id  uuid NOT NULL REFERENCES sls_subscriptions(id),
        invoice_id       uuid NOT NULL REFERENCES crm_invoices(id),
        period_start     date NOT NULL,
        period_end       date NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX sls_subscription_invoices_sub_idx ON sls_subscription_invoices (subscription_id, period_start)`);
    await q(`CREATE UNIQUE INDEX sls_subscription_invoices_invoice_idx ON sls_subscription_invoices (invoice_id)`);

    await q(`
      CREATE TABLE sls_subscription_events (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        subscription_id  uuid NOT NULL REFERENCES sls_subscriptions(id) ON DELETE CASCADE,
        kind             text NOT NULL,
        mrr_before       numeric(18,2) NOT NULL DEFAULT 0,
        mrr_after        numeric(18,2) NOT NULL DEFAULT 0,
        effective_on     date NOT NULL DEFAULT current_date,
        note             text,
        data             jsonb NOT NULL DEFAULT '{}'::jsonb,
        actor_user_id    uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX sls_subscription_events_sub_idx ON sls_subscription_events (subscription_id, created_at)`);
    await q(`CREATE INDEX sls_subscription_events_ws_idx ON sls_subscription_events (workspace_id, effective_on)`);

    await q(`
      CREATE TABLE sls_commission_plans (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        name              text NOT NULL,
        basis             text NOT NULL DEFAULT 'collected',
        period            text NOT NULL DEFAULT 'month',
        base_rate         numeric(6,3) NOT NULL,
        quota             numeric(18,2),
        accelerator_rate  numeric(6,3),
        active            boolean NOT NULL DEFAULT true,
        notes             text,
        created_by        uuid REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT sls_commission_plans_basis_check CHECK (basis IN ('invoiced','collected')),
        CONSTRAINT sls_commission_plans_period_check CHECK (period IN ('month','quarter')),
        CONSTRAINT sls_commission_plans_rate_check CHECK (base_rate BETWEEN 0 AND 100 AND (accelerator_rate IS NULL OR accelerator_rate BETWEEN 0 AND 100)),
        CONSTRAINT sls_commission_plans_quota_check CHECK (quota IS NULL OR quota > 0)
      )
    `);
    await q(`
      CREATE TABLE sls_commission_plan_members (
        plan_id       uuid NOT NULL REFERENCES sls_commission_plans(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (plan_id, user_id)
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_commission_plan_members_user_idx ON sls_commission_plan_members (workspace_id, user_id)`);
    await q(`
      CREATE TABLE sls_commission_statements (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        plan_id           uuid NOT NULL REFERENCES sls_commission_plans(id),
        user_id           uuid NOT NULL REFERENCES core_users(id),
        period_start      date NOT NULL,
        period_end        date NOT NULL,
        revenue           numeric(18,2) NOT NULL,
        commission        numeric(18,2) NOT NULL,
        attainment        numeric(8,2),
        status            text NOT NULL DEFAULT 'approved',
        lines             jsonb NOT NULL DEFAULT '[]'::jsonb,
        approved_by       uuid REFERENCES core_users(id),
        approved_at       timestamptz NOT NULL DEFAULT now(),
        paid_by           uuid REFERENCES core_users(id),
        paid_at           timestamptz,
        payout_reference  text,
        CONSTRAINT sls_commission_statements_status_check CHECK (status IN ('approved','paid'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sls_commission_statements_period_idx ON sls_commission_statements (workspace_id, user_id, period_start)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON crm_quote_events, crm_cpq_settings, sls_subscriptions, sls_subscription_lines,
            sls_subscription_invoices, sls_subscription_events, sls_commission_plans, sls_commission_plan_members,
            sls_commission_statements TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS sls_commission_statements`);
    await q(`DROP TABLE IF EXISTS sls_commission_plan_members`);
    await q(`DROP TABLE IF EXISTS sls_commission_plans`);
    await q(`DROP TABLE IF EXISTS sls_subscription_events`);
    await q(`DROP TABLE IF EXISTS sls_subscription_invoices`);
    await q(`DROP TABLE IF EXISTS sls_subscription_lines`);
    await q(`DROP TABLE IF EXISTS sls_subscriptions`);
    await q(`DROP TABLE IF EXISTS crm_cpq_settings`);
    await q(`DROP TABLE IF EXISTS crm_quote_events`);
    await q(`ALTER TABLE crm_quote_lines DROP CONSTRAINT IF EXISTS crm_quote_lines_discount_check,
             DROP COLUMN IF EXISTS selected, DROP COLUMN IF EXISTS optional, DROP COLUMN IF EXISTS discount_pct`);
    await q(`UPDATE crm_quotes SET status = 'rejected' WHERE status = 'superseded'`);
    await q(`ALTER TABLE crm_quotes DROP CONSTRAINT IF EXISTS crm_quotes_approval_check`);
    await q(`ALTER TABLE crm_quotes DROP CONSTRAINT IF EXISTS crm_quotes_status_check`);
    await q(`ALTER TABLE crm_quotes ADD CONSTRAINT crm_quotes_status_check CHECK (status IN ('draft','sent','accepted','rejected'))`);
    await q(`DROP INDEX IF EXISTS crm_quotes_approval_idx`);
    await q(`DROP INDEX IF EXISTS crm_quotes_public_token_idx`);
    await q(`ALTER TABLE crm_quotes
      DROP COLUMN IF EXISTS revision_of, DROP COLUMN IF EXISTS version, DROP COLUMN IF EXISTS decline_reason,
      DROP COLUMN IF EXISTS signed_ip, DROP COLUMN IF EXISTS signed_at, DROP COLUMN IF EXISTS signature,
      DROP COLUMN IF EXISTS signer_title, DROP COLUMN IF EXISTS signer_email, DROP COLUMN IF EXISTS signer_name,
      DROP COLUMN IF EXISTS view_count, DROP COLUMN IF EXISTS last_viewed_at, DROP COLUMN IF EXISTS first_viewed_at,
      DROP COLUMN IF EXISTS sent_at, DROP COLUMN IF EXISTS decided_at, DROP COLUMN IF EXISTS decided_by,
      DROP COLUMN IF EXISTS submitted_at, DROP COLUMN IF EXISTS submitted_by, DROP COLUMN IF EXISTS approval_note,
      DROP COLUMN IF EXISTS approval_reasons, DROP COLUMN IF EXISTS approval_status, DROP COLUMN IF EXISTS public_token,
      DROP COLUMN IF EXISTS terms, DROP COLUMN IF EXISTS total, DROP COLUMN IF EXISTS tax_total, DROP COLUMN IF EXISTS tax_rate,
      DROP COLUMN IF EXISTS discount_total, DROP COLUMN IF EXISTS number`);
  }
}
