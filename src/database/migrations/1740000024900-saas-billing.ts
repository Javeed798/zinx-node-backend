import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Organization-level SaaS billing: plan catalog, trial/subscription lifecycle,
 * invoices, PayU payments, and an append-only entitlement audit.
 */
export class SaasBilling1740000024900 implements MigrationInterface {
  name = 'SaasBilling1740000024900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE billing_plans (
        id            text PRIMARY KEY,
        name          text NOT NULL,
        tagline       text NOT NULL,
        amount_inr    numeric(12,2) NOT NULL,
        seat_limit    integer NOT NULL,
        features      jsonb NOT NULL DEFAULT '[]'::jsonb,
        sort_order    integer NOT NULL,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE billing_plan_products (
        plan_id       text NOT NULL REFERENCES billing_plans(id) ON DELETE CASCADE,
        product_key   text NOT NULL,
        PRIMARY KEY (plan_id, product_key)
      )
    `);
    await q(`
      CREATE TABLE billing_subscriptions (
        id                      uuid PRIMARY KEY,
        organization_id         uuid NOT NULL UNIQUE REFERENCES core_organizations(id) ON DELETE CASCADE,
        plan_id                 text NOT NULL REFERENCES billing_plans(id),
        pending_plan_id         text REFERENCES billing_plans(id),
        status                  text NOT NULL,
        source                  text NOT NULL DEFAULT 'trial',
        trial_ends_at           timestamptz,
        current_period_start    timestamptz,
        current_period_end      timestamptz,
        grace_ends_at           timestamptz,
        complimentary_until     timestamptz,
        canceled_at             timestamptz,
        created_at              timestamptz NOT NULL DEFAULT now(),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT billing_subscriptions_status_check
          CHECK (status IN ('trialing','active','past_due','expired','canceled')),
        CONSTRAINT billing_subscriptions_source_check
          CHECK (source IN ('trial','payu','complimentary'))
      )
    `);
    await q(`CREATE INDEX billing_subscriptions_status_idx ON billing_subscriptions (status, current_period_end, trial_ends_at)`);
    await q(`
      CREATE TABLE billing_invoices (
        id                      uuid PRIMARY KEY,
        organization_id         uuid NOT NULL REFERENCES core_organizations(id) ON DELETE CASCADE,
        subscription_id         uuid REFERENCES billing_subscriptions(id),
        plan_id                 text NOT NULL REFERENCES billing_plans(id),
        number                  text NOT NULL UNIQUE,
        status                  text NOT NULL,
        currency                text NOT NULL DEFAULT 'INR',
        subtotal_inr            numeric(12,2) NOT NULL,
        gst_percent             numeric(5,2) NOT NULL,
        gst_inr                 numeric(12,2) NOT NULL,
        total_inr               numeric(12,2) NOT NULL,
        period_start            timestamptz,
        period_end              timestamptz,
        paid_at                 timestamptz,
        created_by              uuid REFERENCES core_users(id),
        created_at              timestamptz NOT NULL DEFAULT now(),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT billing_invoices_status_check
          CHECK (status IN ('draft','open','paid','void','failed'))
      )
    `);
    await q(`CREATE INDEX billing_invoices_org_idx ON billing_invoices (organization_id, created_at DESC)`);
    await q(`
      CREATE TABLE billing_payments (
        id                      uuid PRIMARY KEY,
        organization_id         uuid NOT NULL REFERENCES core_organizations(id) ON DELETE CASCADE,
        invoice_id              uuid NOT NULL REFERENCES billing_invoices(id) ON DELETE CASCADE,
        provider                text NOT NULL DEFAULT 'payu',
        txnid                   text NOT NULL UNIQUE,
        mihpayid                text,
        amount_inr              numeric(12,2) NOT NULL,
        status                  text NOT NULL,
        method                  text,
        failure_reason          text,
        verified_hash           text,
        created_at              timestamptz NOT NULL DEFAULT now(),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT billing_payments_status_check
          CHECK (status IN ('created','pending','paid','failed','canceled'))
      )
    `);
    await q(`CREATE INDEX billing_payments_invoice_idx ON billing_payments (invoice_id)`);
    await q(`
      CREATE TABLE billing_events (
        id                      uuid PRIMARY KEY,
        organization_id         uuid NOT NULL REFERENCES core_organizations(id) ON DELETE CASCADE,
        actor_user_id           uuid,
        kind                    text NOT NULL,
        payload                 jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at              timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX billing_events_org_idx ON billing_events (organization_id, created_at DESC)`);

    await q(`
      INSERT INTO billing_plans (id, name, tagline, amount_inr, seat_limit, features, sort_order) VALUES
        ('starter', 'Starter', 'Work and CRM for a small team getting the operating system in place.', 1699, 10,
          '["Work management","CRM and inbox","Roles and permissions","10 seats"]'::jsonb, 1),
        ('growth', 'Growth', 'Add people, selling, insights, and automations on the same login.', 4199, 25,
          '["Everything in Starter","People and recruiting","Sales operations","Insights","Automations","25 seats"]'::jsonb, 2),
        ('scale', 'Scale', 'Finance, service, and customer operations for a growing company.', 8499, 75,
          '["Everything in Growth","Finance","Service desk","Marketing and contracts","Live chat and appointments","75 seats"]'::jsonb, 3),
        ('enterprise', 'Enterprise', 'The full suite, including supply, manufacturing, and commerce.', 16999, 250,
          '["Everything in Scale","Supply chain and manufacturing","Field service","POS and storefront","Fleet and rentals","250 seats"]'::jsonb, 4)
    `);
    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'starter', k FROM unnest(ARRAY['wrk','crm']) AS k
    `);
    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'growth', k FROM unnest(ARRAY['wrk','crm','peo','sls','ins','aut']) AS k
    `);
    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'scale', k FROM unnest(ARRAY['wrk','crm','peo','sls','ins','aut','fin','svc','mkt','clm','svy','lch','apt']) AS k
    `);
    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'enterprise', k FROM unnest(ARRAY['aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls','fsm','apt','pos','shp','lch','flt','rnt','svy','clm','mkt']) AS k
    `);

    // Existing organizations keep the full suite for seven days, then must subscribe.
    await q(`
      INSERT INTO billing_subscriptions (
        id, organization_id, plan_id, status, source, trial_ends_at, complimentary_until, current_period_start, current_period_end
      )
      SELECT gen_random_uuid(), o.id, 'enterprise', 'trialing', 'complimentary',
             now() + interval '7 days', now() + interval '7 days', now(), now() + interval '7 days'
        FROM core_organizations o
       WHERE o.deleted_at IS NULL
      ON CONFLICT (organization_id) DO NOTHING
    `);

    await q(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        billing_plans, billing_plan_products, billing_subscriptions,
        billing_invoices, billing_payments, billing_events
      TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS billing_events`);
    await q(`DROP TABLE IF EXISTS billing_payments`);
    await q(`DROP TABLE IF EXISTS billing_invoices`);
    await q(`DROP TABLE IF EXISTS billing_subscriptions`);
    await q(`DROP TABLE IF EXISTS billing_plan_products`);
    await q(`DROP TABLE IF EXISTS billing_plans`);
  }
}
