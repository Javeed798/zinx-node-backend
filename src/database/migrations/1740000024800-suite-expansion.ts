import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Remaining first-party suite modules: POS, storefront, live chat, fleet,
 * rentals, customer surveys, contracts, marketing pages, and the partner portal.
 */
export class SuiteExpansion1740000024800 implements MigrationInterface {
  name = 'SuiteExpansion1740000024800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN (
          'aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls','fsm','apt',
          'pos','shp','lch','flt','rnt','svy','clm','mkt'
        ))
    `);
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, p.key, 'standard' FROM core_workspaces w
      CROSS JOIN (VALUES ('pos'),('shp'),('lch'),('flt'),('rnt'),('svy'),('clm'),('mkt')) AS p(key)
       WHERE EXISTS (SELECT 1 FROM core_workspace_products x WHERE x.workspace_id = w.id)
      ON CONFLICT DO NOTHING
    `);

    await q(`
      CREATE TABLE pos_registers (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        location text,
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE pos_sessions (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        register_id uuid NOT NULL REFERENCES pos_registers(id),
        opened_by uuid REFERENCES core_users(id),
        closed_by uuid REFERENCES core_users(id),
        opening_cash numeric(14,2) NOT NULL DEFAULT 0,
        closing_cash numeric(14,2),
        status text NOT NULL DEFAULT 'open',
        opened_at timestamptz NOT NULL DEFAULT now(),
        closed_at timestamptz,
        CONSTRAINT pos_sessions_status_check CHECK (status IN ('open','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX pos_sessions_open_register_idx ON pos_sessions (register_id) WHERE status = 'open'`);
    await q(`
      CREATE TABLE pos_orders (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        session_id uuid NOT NULL REFERENCES pos_sessions(id),
        number text NOT NULL,
        customer_name text,
        payment_method text NOT NULL DEFAULT 'cash',
        subtotal numeric(14,2) NOT NULL DEFAULT 0,
        tax numeric(14,2) NOT NULL DEFAULT 0,
        total numeric(14,2) NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'paid',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT pos_orders_pay_check CHECK (payment_method IN ('cash','card','upi','other')),
        CONSTRAINT pos_orders_status_check CHECK (status IN ('paid','void'))
      )
    `);
    await q(`CREATE UNIQUE INDEX pos_orders_number_idx ON pos_orders (workspace_id, number)`);
    await q(`
      CREATE TABLE pos_order_lines (
        id uuid PRIMARY KEY,
        order_id uuid NOT NULL REFERENCES pos_orders(id) ON DELETE CASCADE,
        product_id uuid REFERENCES crm_products(id),
        name text NOT NULL,
        quantity numeric(14,3) NOT NULL,
        unit_price numeric(14,2) NOT NULL,
        line_total numeric(14,2) NOT NULL
      )
    `);

    await q(`
      CREATE TABLE shp_settings (
        workspace_id uuid PRIMARY KEY REFERENCES core_workspaces(id) ON DELETE CASCADE,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        enabled boolean NOT NULL DEFAULT false,
        headline text NOT NULL DEFAULT 'Shop',
        intro text,
        currency text NOT NULL DEFAULT 'INR',
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE shp_listings (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        product_id uuid NOT NULL REFERENCES crm_products(id),
        published boolean NOT NULL DEFAULT true,
        featured boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, product_id)
      )
    `);
    await q(`
      CREATE TABLE shp_orders (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        number text NOT NULL,
        guest_name text NOT NULL,
        guest_email text NOT NULL,
        guest_phone text,
        shipping_address text,
        subtotal numeric(14,2) NOT NULL DEFAULT 0,
        total numeric(14,2) NOT NULL DEFAULT 0,
        currency text NOT NULL DEFAULT 'INR',
        status text NOT NULL DEFAULT 'placed',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT shp_orders_status_check CHECK (status IN ('placed','paid','fulfilled','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX shp_orders_number_idx ON shp_orders (workspace_id, number)`);
    await q(`
      CREATE TABLE shp_order_lines (
        id uuid PRIMARY KEY,
        order_id uuid NOT NULL REFERENCES shp_orders(id) ON DELETE CASCADE,
        product_id uuid REFERENCES crm_products(id),
        name text NOT NULL,
        quantity numeric(14,3) NOT NULL,
        unit_price numeric(14,2) NOT NULL,
        line_total numeric(14,2) NOT NULL
      )
    `);
    await q(`
      CREATE TABLE shp_loyalty (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        email text NOT NULL,
        name text,
        points integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, email)
      )
    `);

    await q(`
      CREATE TABLE lch_settings (
        workspace_id uuid PRIMARY KEY REFERENCES core_workspaces(id) ON DELETE CASCADE,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        enabled boolean NOT NULL DEFAULT false,
        welcome text NOT NULL DEFAULT 'Hi — how can we help?',
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE lch_conversations (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        guest_name text NOT NULL,
        guest_email text NOT NULL,
        token_hash text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        assigned_to uuid REFERENCES core_users(id),
        last_message_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT lch_conversations_status_check CHECK (status IN ('open','pending','closed'))
      )
    `);
    await q(`CREATE INDEX lch_conversations_workspace_idx ON lch_conversations (workspace_id, last_message_at DESC)`);
    await q(`
      CREATE TABLE lch_messages (
        id uuid PRIMARY KEY,
        conversation_id uuid NOT NULL REFERENCES lch_conversations(id) ON DELETE CASCADE,
        author_type text NOT NULL,
        author_user_id uuid REFERENCES core_users(id),
        body text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT lch_messages_author_check CHECK (author_type IN ('guest','agent'))
      )
    `);

    await q(`
      CREATE TABLE flt_vehicles (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        plate text NOT NULL,
        make text,
        model text,
        year integer,
        status text NOT NULL DEFAULT 'available',
        odometer integer NOT NULL DEFAULT 0,
        assigned_user_id uuid REFERENCES core_users(id),
        notes text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT flt_vehicles_status_check CHECK (status IN ('available','assigned','maintenance','retired'))
      )
    `);
    await q(`CREATE UNIQUE INDEX flt_vehicles_plate_idx ON flt_vehicles (workspace_id, lower(plate)) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE flt_fuel (
        id uuid PRIMARY KEY,
        vehicle_id uuid NOT NULL REFERENCES flt_vehicles(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        liters numeric(10,2) NOT NULL,
        cost numeric(14,2) NOT NULL DEFAULT 0,
        odometer integer,
        filled_at timestamptz NOT NULL DEFAULT now(),
        created_by uuid REFERENCES core_users(id)
      )
    `);
    await q(`
      CREATE TABLE flt_maintenance (
        id uuid PRIMARY KEY,
        vehicle_id uuid NOT NULL REFERENCES flt_vehicles(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        due_on date,
        status text NOT NULL DEFAULT 'open',
        cost numeric(14,2),
        notes text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT flt_maintenance_status_check CHECK (status IN ('open','done','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE rnt_items (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        sku text,
        daily_rate numeric(14,2) NOT NULL DEFAULT 0,
        deposit numeric(14,2) NOT NULL DEFAULT 0,
        quantity integer NOT NULL DEFAULT 1,
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE rnt_bookings (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        item_id uuid NOT NULL REFERENCES rnt_items(id),
        number text NOT NULL,
        customer_name text NOT NULL,
        customer_email text,
        start_on date NOT NULL,
        end_on date NOT NULL,
        quantity integer NOT NULL DEFAULT 1,
        total numeric(14,2) NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'reserved',
        notes text,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT rnt_bookings_status_check CHECK (status IN ('reserved','out','returned','cancelled')),
        CONSTRAINT rnt_bookings_range_check CHECK (end_on >= start_on)
      )
    `);
    await q(`CREATE UNIQUE INDEX rnt_bookings_number_idx ON rnt_bookings (workspace_id, number)`);

    await q(`
      CREATE TABLE svy_surveys (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        intro text,
        questions jsonb NOT NULL DEFAULT '[]',
        is_active boolean NOT NULL DEFAULT true,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX svy_surveys_slug_idx ON svy_surveys (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE svy_responses (
        id uuid PRIMARY KEY,
        survey_id uuid NOT NULL REFERENCES svy_surveys(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        guest_name text,
        guest_email text,
        answers jsonb NOT NULL DEFAULT '{}',
        nps integer,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE clm_contracts (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        number text NOT NULL,
        title text NOT NULL,
        company_id uuid REFERENCES crm_companies(id),
        counterparty text,
        value numeric(14,2) NOT NULL DEFAULT 0,
        currency text NOT NULL DEFAULT 'INR',
        start_on date,
        end_on date,
        status text NOT NULL DEFAULT 'draft',
        owner_user_id uuid REFERENCES core_users(id),
        notes text,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT clm_contracts_status_check CHECK (status IN ('draft','active','expired','terminated'))
      )
    `);
    await q(`CREATE UNIQUE INDEX clm_contracts_number_idx ON clm_contracts (workspace_id, number) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE mkt_pages (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        slug text NOT NULL,
        headline text NOT NULL,
        body text,
        cta_label text NOT NULL DEFAULT 'Get in touch',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX mkt_pages_slug_idx ON mkt_pages (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE mkt_page_leads (
        id uuid PRIMARY KEY,
        page_id uuid NOT NULL REFERENCES mkt_pages(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        email text NOT NULL,
        phone text,
        message text,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE mkt_audiences (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        description text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE mkt_audience_members (
        audience_id uuid NOT NULL REFERENCES mkt_audiences(id) ON DELETE CASCADE,
        email text NOT NULL,
        name text,
        PRIMARY KEY (audience_id, email)
      )
    `);
    await q(`
      CREATE TABLE mkt_sends (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        campaign_id uuid REFERENCES crm_campaigns(id),
        audience_id uuid REFERENCES mkt_audiences(id),
        subject text NOT NULL,
        body text NOT NULL,
        status text NOT NULL DEFAULT 'queued',
        recipient_count integer NOT NULL DEFAULT 0,
        sent_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT mkt_sends_status_check CHECK (status IN ('queued','sent','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE crm_partner_settings (
        workspace_id uuid PRIMARY KEY REFERENCES core_workspaces(id) ON DELETE CASCADE,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        enabled boolean NOT NULL DEFAULT false,
        headline text NOT NULL DEFAULT 'Partner desk',
        intro text,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE crm_partner_tokens (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        company_id uuid NOT NULL REFERENCES crm_companies(id),
        email text NOT NULL,
        token_hash text NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            pos_registers, pos_sessions, pos_orders, pos_order_lines,
            shp_settings, shp_listings, shp_orders, shp_order_lines, shp_loyalty,
            lch_settings, lch_conversations, lch_messages,
            flt_vehicles, flt_fuel, flt_maintenance,
            rnt_items, rnt_bookings,
            svy_surveys, svy_responses,
            clm_contracts,
            mkt_pages, mkt_page_leads, mkt_audiences, mkt_audience_members, mkt_sends,
            crm_partner_settings, crm_partner_tokens
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const tables = [
      'crm_partner_tokens', 'crm_partner_settings',
      'mkt_sends', 'mkt_audience_members', 'mkt_audiences', 'mkt_page_leads', 'mkt_pages',
      'clm_contracts', 'svy_responses', 'svy_surveys',
      'rnt_bookings', 'rnt_items',
      'flt_maintenance', 'flt_fuel', 'flt_vehicles',
      'lch_messages', 'lch_conversations', 'lch_settings',
      'shp_loyalty', 'shp_order_lines', 'shp_orders', 'shp_listings', 'shp_settings',
      'pos_order_lines', 'pos_orders', 'pos_sessions', 'pos_registers',
    ];
    for (const table of tables) await q(`DROP TABLE IF EXISTS ${table}`);
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm','mfg','sls','fsm','apt'))
    `);
  }
}
