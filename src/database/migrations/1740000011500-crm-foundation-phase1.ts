import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 1b — CRM foundation aligned with docs/crm-data-model.md.
 * Does not add any RBAC tables; all data remains workspace-scoped.
 */
export class CrmFoundationPhase11740000011500 implements MigrationInterface {
  name = 'CrmFoundationPhase11740000011500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_industries (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        code          varchar(100) NOT NULL,
        name          varchar(255) NOT NULL,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        UNIQUE (workspace_id, code)
      )
    `);

    await q(`
      CREATE TABLE crm_lead_sources (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        code          varchar(100) NOT NULL,
        name          varchar(255) NOT NULL,
        category      varchar(50),
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        UNIQUE (workspace_id, code)
      )
    `);

    await q(`
      CREATE TABLE crm_addresses (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        line1           varchar(255),
        line2           varchar(255),
        city            varchar(120),
        region          varchar(120),
        postal_code     varchar(30),
        country_code    char(2),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_tags (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          varchar(100) NOT NULL,
        slug          varchar(100) NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, slug)
      )
    `);

    await q(`
      CREATE TABLE crm_contact_tags (
        contact_id  uuid NOT NULL REFERENCES crm_contacts(id) ON DELETE CASCADE,
        tag_id      uuid NOT NULL REFERENCES crm_tags(id) ON DELETE CASCADE,
        PRIMARY KEY (contact_id, tag_id)
      )
    `);

    await q(`
      CREATE TABLE crm_company_tags (
        company_id  uuid NOT NULL REFERENCES crm_companies(id) ON DELETE CASCADE,
        tag_id      uuid NOT NULL REFERENCES crm_tags(id) ON DELETE CASCADE,
        PRIMARY KEY (company_id, tag_id)
      )
    `);

    await q(`
      CREATE TABLE crm_contact_consents (
        id              uuid PRIMARY KEY,
        contact_id      uuid NOT NULL REFERENCES crm_contacts(id) ON DELETE CASCADE,
        channel         varchar(30) NOT NULL,
        purpose         varchar(50) NOT NULL DEFAULT 'marketing',
        consent_status  varchar(20) NOT NULL,
        recorded_at     timestamptz NOT NULL DEFAULT now(),
        withdrawn_at    timestamptz,
        recorded_by     uuid REFERENCES core_users(id),
        CONSTRAINT crm_contact_consents_channel_check CHECK (
          channel IN ('email','sms','whatsapp','phone','other')
        ),
        CONSTRAINT crm_contact_consents_status_check CHECK (
          consent_status IN ('granted','denied','withdrawn')
        )
      )
    `);

    await q(`CREATE INDEX crm_contact_consents_contact_idx ON crm_contact_consents (contact_id, recorded_at DESC)`);

    await q(`
      ALTER TABLE crm_contacts
        ADD COLUMN IF NOT EXISTS middle_name varchar(100),
        ADD COLUMN IF NOT EXISTS contact_type varchar(30) NOT NULL DEFAULT 'person',
        ADD COLUMN IF NOT EXISTS status varchar(20) NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS lead_source_id uuid REFERENCES crm_lead_sources(id),
        ADD COLUMN IF NOT EXISTS campaign_id uuid,
        ADD COLUMN IF NOT EXISTS mailing_address_id uuid REFERENCES crm_addresses(id),
        ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES core_users(id),
        ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES core_users(id),
        ADD COLUMN IF NOT EXISTS phone_country_code varchar(8),
        ADD COLUMN IF NOT EXISTS phone_number varchar(30),
        ADD COLUMN IF NOT EXISTS mobile_country_code varchar(8),
        ADD COLUMN IF NOT EXISTS mobile_number varchar(30)
    `);

    await q(`
      ALTER TABLE crm_contacts
        ADD CONSTRAINT crm_contacts_status_check CHECK (status IN ('active','inactive'))
    `);

    await q(`
      ALTER TABLE crm_companies
        ADD COLUMN IF NOT EXISTS legal_name varchar(255),
        ADD COLUMN IF NOT EXISTS email varchar(255),
        ADD COLUMN IF NOT EXISTS phone_country_code varchar(8),
        ADD COLUMN IF NOT EXISTS phone_number varchar(30),
        ADD COLUMN IF NOT EXISTS industry_id uuid REFERENCES crm_industries(id),
        ADD COLUMN IF NOT EXISTS employee_count integer,
        ADD COLUMN IF NOT EXISTS annual_revenue_currency char(3),
        ADD COLUMN IF NOT EXISTS registration_number varchar(100),
        ADD COLUMN IF NOT EXISTS tax_registration_number varchar(100),
        ADD COLUMN IF NOT EXISTS linkedin_url text,
        ADD COLUMN IF NOT EXISTS account_type varchar(30),
        ADD COLUMN IF NOT EXISTS status varchar(20) NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS billing_address_id uuid REFERENCES crm_addresses(id),
        ADD COLUMN IF NOT EXISTS shipping_address_id uuid REFERENCES crm_addresses(id),
        ADD COLUMN IF NOT EXISTS lead_source_id uuid REFERENCES crm_lead_sources(id),
        ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES core_users(id),
        ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES core_users(id)
    `);

    await q(`
      ALTER TABLE crm_companies
        ADD CONSTRAINT crm_companies_status_check CHECK (status IN ('active','inactive'))
    `);

    await q(`
      CREATE INDEX crm_contacts_lead_source_idx ON crm_contacts (workspace_id, lead_source_id)
        WHERE deleted_at IS NULL
    `);
    await q(`
      CREATE INDEX crm_companies_industry_idx ON crm_companies (workspace_id, industry_id)
        WHERE deleted_at IS NULL
    `);

    await q(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        crm_industries,
        crm_lead_sources,
        crm_addresses,
        crm_tags,
        crm_contact_tags,
        crm_company_tags,
        crm_contact_consents
      TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE crm_companies DROP CONSTRAINT IF EXISTS crm_companies_status_check`);
    await q(`
      ALTER TABLE crm_companies
        DROP COLUMN IF EXISTS legal_name,
        DROP COLUMN IF EXISTS email,
        DROP COLUMN IF EXISTS phone_country_code,
        DROP COLUMN IF EXISTS phone_number,
        DROP COLUMN IF EXISTS industry_id,
        DROP COLUMN IF EXISTS employee_count,
        DROP COLUMN IF EXISTS annual_revenue_currency,
        DROP COLUMN IF EXISTS registration_number,
        DROP COLUMN IF EXISTS tax_registration_number,
        DROP COLUMN IF EXISTS linkedin_url,
        DROP COLUMN IF EXISTS account_type,
        DROP COLUMN IF EXISTS status,
        DROP COLUMN IF EXISTS billing_address_id,
        DROP COLUMN IF EXISTS shipping_address_id,
        DROP COLUMN IF EXISTS lead_source_id,
        DROP COLUMN IF EXISTS created_by,
        DROP COLUMN IF EXISTS updated_by
    `);

    await q(`ALTER TABLE crm_contacts DROP CONSTRAINT IF EXISTS crm_contacts_status_check`);
    await q(`
      ALTER TABLE crm_contacts
        DROP COLUMN IF EXISTS middle_name,
        DROP COLUMN IF EXISTS contact_type,
        DROP COLUMN IF EXISTS status,
        DROP COLUMN IF EXISTS lead_source_id,
        DROP COLUMN IF EXISTS campaign_id,
        DROP COLUMN IF EXISTS mailing_address_id,
        DROP COLUMN IF EXISTS created_by,
        DROP COLUMN IF EXISTS updated_by,
        DROP COLUMN IF EXISTS phone_country_code,
        DROP COLUMN IF EXISTS phone_number,
        DROP COLUMN IF EXISTS mobile_country_code,
        DROP COLUMN IF EXISTS mobile_number
    `);

    await q(`DROP TABLE IF EXISTS crm_contact_consents`);
    await q(`DROP TABLE IF EXISTS crm_company_tags`);
    await q(`DROP TABLE IF EXISTS crm_contact_tags`);
    await q(`DROP TABLE IF EXISTS crm_tags`);
    await q(`DROP TABLE IF EXISTS crm_addresses`);
    await q(`DROP TABLE IF EXISTS crm_lead_sources`);
    await q(`DROP TABLE IF EXISTS crm_industries`);
  }
}
