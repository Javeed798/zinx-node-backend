import type { MigrationInterface, QueryRunner } from 'typeorm';

const NEW_KEYS = ['sgn', 'rma', 'evt', 'vis', 'blg', 'mbs', 'wty', 'dms', 'lrn', 'gft'] as const;
const ALL_KEYS = [
  'aut', 'wrk', 'crm', 'peo', 'svc', 'fin', 'ins', 'scm', 'mfg', 'sls', 'fsm', 'apt',
  'pos', 'shp', 'lch', 'flt', 'rnt', 'svy', 'clm', 'mkt',
  ...NEW_KEYS,
];

export class SuiteWave31740000025000 implements MigrationInterface {
  name = 'SuiteWave31740000025000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const keysSql = ALL_KEYS.map((k) => `'${k}'`).join(',');

    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check CHECK (product_key IN (${keysSql}))`);
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, p.key, 'standard' FROM core_workspaces w
      CROSS JOIN (VALUES ${NEW_KEYS.map((k) => `('${k}')`).join(',')}) AS p(key)
       WHERE EXISTS (SELECT 1 FROM core_workspace_products x WHERE x.workspace_id = w.id)
      ON CONFLICT DO NOTHING
    `);

    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'scale', k FROM unnest(ARRAY['sgn','evt','vis','blg','mbs']) AS k
      ON CONFLICT DO NOTHING
    `);
    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'enterprise', k FROM unnest(ARRAY[${NEW_KEYS.map((k) => `'${k}'`).join(',')}]) AS k
      ON CONFLICT DO NOTHING
    `);

    await q(`
      CREATE TABLE sgn_envelopes (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), number text NOT NULL,
        title text NOT NULL, body text, status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id), created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sgn_envelopes_status_check CHECK (status IN ('draft','sent','completed','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sgn_envelopes_number_idx ON sgn_envelopes (workspace_id, number)`);
    await q(`
      CREATE TABLE sgn_signers (
        id uuid PRIMARY KEY, envelope_id uuid NOT NULL REFERENCES sgn_envelopes(id) ON DELETE CASCADE,
        name text NOT NULL, email text NOT NULL, token_hash text NOT NULL,
        status text NOT NULL DEFAULT 'pending', signed_name text, signed_at timestamptz,
        CONSTRAINT sgn_signers_status_check CHECK (status IN ('pending','signed','declined'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sgn_signers_token_idx ON sgn_signers (token_hash)`);

    await q(`
      CREATE TABLE rma_orders (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), number text NOT NULL,
        customer_name text NOT NULL, customer_email text NOT NULL, product_name text NOT NULL,
        reason text NOT NULL, notes text, token_hash text NOT NULL,
        status text NOT NULL DEFAULT 'requested',
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT rma_orders_status_check CHECK (status IN ('requested','approved','in_repair','ready','closed','rejected'))
      )
    `);
    await q(`CREATE UNIQUE INDEX rma_orders_number_idx ON rma_orders (workspace_id, number)`);

    await q(`
      CREATE TABLE evt_events (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), name text NOT NULL, slug text NOT NULL,
        starts_at timestamptz, venue text, capacity integer NOT NULL DEFAULT 100, published boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX evt_events_slug_idx ON evt_events (workspace_id, lower(slug))`);
    await q(`
      CREATE TABLE evt_registrations (
        id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES evt_events(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        guest_name text NOT NULL, guest_email text NOT NULL, status text NOT NULL DEFAULT 'registered',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT evt_registrations_status_check CHECK (status IN ('registered','checked_in','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE vis_visits (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        visitor_name text NOT NULL, visitor_email text, host_name text NOT NULL, purpose text,
        badge text, status text NOT NULL DEFAULT 'expected',
        checked_in_at timestamptz, checked_out_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT vis_visits_status_check CHECK (status IN ('expected','checked_in','checked_out','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE blg_posts (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL, slug text NOT NULL, body text, published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id), created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX blg_posts_slug_idx ON blg_posts (workspace_id, lower(slug))`);

    await q(`
      CREATE TABLE mbs_plans (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL, price numeric(14,2) NOT NULL DEFAULT 0, period text NOT NULL DEFAULT 'year',
        is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE mbs_members (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        plan_id uuid NOT NULL REFERENCES mbs_plans(id), name text NOT NULL, email text NOT NULL,
        status text NOT NULL DEFAULT 'active', renews_on date,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mbs_members_status_check CHECK (status IN ('active','lapsed','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE wty_records (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        serial text NOT NULL, product_name text NOT NULL, customer_email text,
        starts_on date, ends_on date, status text NOT NULL DEFAULT 'active',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT wty_records_status_check CHECK (status IN ('active','expired','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX wty_records_serial_idx ON wty_records (workspace_id, lower(serial))`);
    await q(`
      CREATE TABLE wty_claims (
        id uuid PRIMARY KEY, record_id uuid NOT NULL REFERENCES wty_records(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        description text NOT NULL, status text NOT NULL DEFAULT 'open',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT wty_claims_status_check CHECK (status IN ('open','approved','rejected','closed'))
      )
    `);

    await q(`
      CREATE TABLE dms_folders (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE dms_files (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        folder_id uuid REFERENCES dms_folders(id), name text NOT NULL, body text,
        version integer NOT NULL DEFAULT 1, expires_on date, share_token_hash text,
        created_by uuid REFERENCES core_users(id), created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE lrn_courses (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL, slug text NOT NULL, summary text, published boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX lrn_courses_slug_idx ON lrn_courses (workspace_id, lower(slug))`);
    await q(`
      CREATE TABLE lrn_lessons (
        id uuid PRIMARY KEY, course_id uuid NOT NULL REFERENCES lrn_courses(id) ON DELETE CASCADE,
        title text NOT NULL, body text, position integer NOT NULL DEFAULT 1
      )
    `);
    await q(`
      CREATE TABLE lrn_enrollments (
        id uuid PRIMARY KEY, course_id uuid NOT NULL REFERENCES lrn_courses(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        guest_name text NOT NULL, guest_email text NOT NULL, status text NOT NULL DEFAULT 'enrolled',
        completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT lrn_enrollments_status_check CHECK (status IN ('enrolled','completed'))
      )
    `);

    await q(`
      CREATE TABLE gft_cards (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        code_hash text NOT NULL, code_last4 text NOT NULL, balance numeric(14,2) NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'active', created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT gft_cards_status_check CHECK (status IN ('active','redeemed','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX gft_cards_code_idx ON gft_cards (workspace_id, code_hash)`);
    await q(`
      CREATE TABLE gft_coupons (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        code text NOT NULL, percent numeric(5,2) NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX gft_coupons_code_idx ON gft_coupons (workspace_id, lower(code))`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            sgn_envelopes, sgn_signers, rma_orders, evt_events, evt_registrations, vis_visits,
            blg_posts, mbs_plans, mbs_members, wty_records, wty_claims, dms_folders, dms_files,
            lrn_courses, lrn_lessons, lrn_enrollments, gft_cards, gft_coupons
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'gft_coupons', 'gft_cards', 'lrn_enrollments', 'lrn_lessons', 'lrn_courses',
      'dms_files', 'dms_folders', 'wty_claims', 'wty_records', 'mbs_members', 'mbs_plans',
      'blg_posts', 'vis_visits', 'evt_registrations', 'evt_events', 'rma_orders',
      'sgn_signers', 'sgn_envelopes',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
    await q(`DELETE FROM billing_plan_products WHERE product_key IN (${NEW_KEYS.map((k) => `'${k}'`).join(',')})`);
    await q(`DELETE FROM core_workspace_products WHERE product_key IN (${NEW_KEYS.map((k) => `'${k}'`).join(',')})`);
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN (
          'aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls','fsm','apt',
          'pos','shp','lch','flt','rnt','svy','clm','mkt'
        ))
    `);
  }
}
