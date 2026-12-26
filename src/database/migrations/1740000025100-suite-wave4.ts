import type { MigrationInterface, QueryRunner } from 'typeorm';

const NEW_KEYS = ['frm', 'rom', 'lnc', 'pln', 'ida', 'plm', 'soc', 'sft'] as const;
const ALL_KEYS = [
  'aut', 'wrk', 'crm', 'peo', 'svc', 'fin', 'ins', 'scm', 'mfg', 'sls', 'fsm', 'apt',
  'pos', 'shp', 'lch', 'flt', 'rnt', 'svy', 'clm', 'mkt',
  'sgn', 'rma', 'evt', 'vis', 'blg', 'mbs', 'wty', 'dms', 'lrn', 'gft',
  ...NEW_KEYS,
];

export class SuiteWave41740000025100 implements MigrationInterface {
  name = 'SuiteWave41740000025100';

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
      SELECT 'scale', k FROM unnest(ARRAY['frm','rom','ida','soc']) AS k
      ON CONFLICT DO NOTHING
    `);
    await q(`
      INSERT INTO billing_plan_products (plan_id, product_key)
      SELECT 'enterprise', k FROM unnest(ARRAY[${NEW_KEYS.map((k) => `'${k}'`).join(',')}]) AS k
      ON CONFLICT DO NOTHING
    `);

    await q(`
      CREATE TABLE frm_threads (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), title text NOT NULL, slug text NOT NULL,
        body text NOT NULL, author_name text NOT NULL, author_email text,
        status text NOT NULL DEFAULT 'open', created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT frm_threads_status_check CHECK (status IN ('open','locked','hidden'))
      )
    `);
    await q(`CREATE UNIQUE INDEX frm_threads_slug_idx ON frm_threads (workspace_id, lower(slug))`);
    await q(`
      CREATE TABLE frm_posts (
        id uuid PRIMARY KEY, thread_id uuid NOT NULL REFERENCES frm_threads(id) ON DELETE CASCADE,
        body text NOT NULL, author_name text NOT NULL, author_email text,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE rom_rooms (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), name text NOT NULL,
        capacity integer NOT NULL DEFAULT 6, location text, is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE rom_bookings (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        room_id uuid NOT NULL REFERENCES rom_rooms(id) ON DELETE CASCADE,
        title text NOT NULL, guest_name text NOT NULL, guest_email text,
        starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
        status text NOT NULL DEFAULT 'booked', created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT rom_bookings_status_check CHECK (status IN ('booked','cancelled')),
        CONSTRAINT rom_bookings_range_check CHECK (ends_at > starts_at)
      )
    `);

    await q(`
      CREATE TABLE lnc_dishes (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), name text NOT NULL,
        price numeric(12,2) NOT NULL DEFAULT 0, served_on date NOT NULL DEFAULT current_date,
        is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE lnc_orders (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        dish_id uuid NOT NULL REFERENCES lnc_dishes(id), number text NOT NULL,
        guest_name text NOT NULL, guest_email text, qty integer NOT NULL DEFAULT 1,
        status text NOT NULL DEFAULT 'placed', created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT lnc_orders_status_check CHECK (status IN ('placed','ready','collected','cancelled')),
        CONSTRAINT lnc_orders_qty_check CHECK (qty > 0)
      )
    `);
    await q(`CREATE UNIQUE INDEX lnc_orders_number_idx ON lnc_orders (workspace_id, number)`);

    await q(`
      CREATE TABLE pln_resources (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), name text NOT NULL,
        role text, created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE pln_slots (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        resource_id uuid NOT NULL REFERENCES pln_resources(id) ON DELETE CASCADE,
        title text NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
        published boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT pln_slots_range_check CHECK (ends_at > starts_at)
      )
    `);

    await q(`
      CREATE TABLE ida_ideas (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), title text NOT NULL,
        body text NOT NULL, author_name text NOT NULL, author_email text,
        status text NOT NULL DEFAULT 'open', created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ida_ideas_status_check CHECK (status IN ('open','planned','shipped','declined'))
      )
    `);
    await q(`
      CREATE TABLE ida_votes (
        idea_id uuid NOT NULL REFERENCES ida_ideas(id) ON DELETE CASCADE,
        email text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (idea_id, email)
      )
    `);

    await q(`
      CREATE TABLE plm_changes (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), number text NOT NULL,
        title text NOT NULL, product_name text NOT NULL, reason text,
        status text NOT NULL DEFAULT 'draft', created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT plm_changes_status_check CHECK (status IN ('draft','review','approved','released','rejected'))
      )
    `);
    await q(`CREATE UNIQUE INDEX plm_changes_number_idx ON plm_changes (workspace_id, number)`);

    await q(`
      CREATE TABLE soc_posts (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), channel text NOT NULL DEFAULT 'linkedin',
        body text NOT NULL, status text NOT NULL DEFAULT 'draft',
        published_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT soc_posts_status_check CHECK (status IN ('draft','scheduled','published'))
      )
    `);

    await q(`
      CREATE TABLE sft_incidents (
        id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id), number text NOT NULL,
        title text NOT NULL, location text, severity text NOT NULL DEFAULT 'low',
        description text NOT NULL, reporter_name text, reporter_email text,
        status text NOT NULL DEFAULT 'open', created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sft_incidents_severity_check CHECK (severity IN ('low','medium','high','critical')),
        CONSTRAINT sft_incidents_status_check CHECK (status IN ('open','investigating','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX sft_incidents_number_idx ON sft_incidents (workspace_id, number)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            frm_threads, frm_posts, rom_rooms, rom_bookings, lnc_dishes, lnc_orders,
            pln_resources, pln_slots, ida_ideas, ida_votes, plm_changes, soc_posts, sft_incidents
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'sft_incidents', 'soc_posts', 'plm_changes', 'ida_votes', 'ida_ideas',
      'pln_slots', 'pln_resources', 'lnc_orders', 'lnc_dishes', 'rom_bookings', 'rom_rooms',
      'frm_posts', 'frm_threads',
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
          'pos','shp','lch','flt','rnt','svy','clm','mkt',
          'sgn','rma','evt','vis','blg','mbs','wty','dms','lrn','gft'
        ))
    `);
  }
}
