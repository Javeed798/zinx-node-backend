import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmJourneyExtensions1740000012500 implements MigrationInterface {
  name = 'CrmJourneyExtensions1740000012500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_products (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        sku             text,
        description     text,
        unit_price      numeric(14,2) NOT NULL DEFAULT 0,
        currency        text NOT NULL DEFAULT 'USD',
        active          boolean NOT NULL DEFAULT true,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_quotes (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        deal_id         uuid REFERENCES crm_deals(id),
        contact_id      uuid REFERENCES crm_contacts(id),
        company_id      uuid REFERENCES crm_companies(id),
        name            text NOT NULL,
        status          text NOT NULL DEFAULT 'draft',
        subtotal        numeric(14,2) NOT NULL DEFAULT 0,
        currency        text NOT NULL DEFAULT 'USD',
        valid_until     date,
        owner_user_id   uuid REFERENCES core_users(id),
        notes           text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_quotes_status_check CHECK (status IN ('draft','sent','accepted','rejected'))
      )
    `);

    await q(`
      CREATE TABLE crm_quote_lines (
        id              uuid PRIMARY KEY,
        quote_id        uuid NOT NULL REFERENCES crm_quotes(id) ON DELETE CASCADE,
        product_id      uuid REFERENCES crm_products(id),
        description     text NOT NULL,
        quantity        numeric(12,4) NOT NULL DEFAULT 1,
        unit_price      numeric(14,2) NOT NULL DEFAULT 0,
        sort_order      int NOT NULL DEFAULT 0,
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE crm_lead_forms (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        slug            text NOT NULL,
        public_token    uuid NOT NULL DEFAULT gen_random_uuid(),
        enabled         boolean NOT NULL DEFAULT true,
        default_source  text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        UNIQUE (workspace_id, slug)
      )
    `);

    await q(`CREATE INDEX crm_deals_workspace_status_idx ON crm_deals (workspace_id, status) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX crm_activities_workspace_kind_idx ON crm_activities (workspace_id, kind) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX crm_quotes_workspace_deal_idx ON crm_quotes (workspace_id, deal_id) WHERE deleted_at IS NULL`);

    await q(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON crm_products, crm_quotes, crm_quote_lines, crm_lead_forms TO zinx_app`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_quote_lines`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_quotes`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_products`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_lead_forms`);
    await queryRunner.query(`DROP INDEX IF EXISTS crm_deals_workspace_status_idx`);
    await queryRunner.query(`DROP INDEX IF EXISTS crm_activities_workspace_kind_idx`);
    await queryRunner.query(`DROP INDEX IF EXISTS crm_quotes_workspace_deal_idx`);
  }
}
