import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmContactsExtended1740000011400 implements MigrationInterface {
  name = 'CrmContactsExtended1740000011400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE crm_contacts
        ADD COLUMN IF NOT EXISTS salutation text,
        ADD COLUMN IF NOT EXISTS preferred_name text,
        ADD COLUMN IF NOT EXISTS mobile_phone text,
        ADD COLUMN IF NOT EXISTS secondary_email text,
        ADD COLUMN IF NOT EXISTS fax text,
        ADD COLUMN IF NOT EXISTS street text,
        ADD COLUMN IF NOT EXISTS city text,
        ADD COLUMN IF NOT EXISTS state_region text,
        ADD COLUMN IF NOT EXISTS postal_code text,
        ADD COLUMN IF NOT EXISTS country_code text,
        ADD COLUMN IF NOT EXISTS linkedin_url text,
        ADD COLUMN IF NOT EXISTS twitter_url text,
        ADD COLUMN IF NOT EXISTS website text,
        ADD COLUMN IF NOT EXISTS description text,
        ADD COLUMN IF NOT EXISTS do_not_email boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS do_not_call boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS email_opt_in boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS lead_score int NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS last_contacted_at timestamptz,
        ADD COLUMN IF NOT EXISTS next_follow_up_at timestamptz,
        ADD COLUMN IF NOT EXISTS timezone text,
        ADD COLUMN IF NOT EXISTS language text,
        ADD COLUMN IF NOT EXISTS birthday date,
        ADD COLUMN IF NOT EXISTS avatar_color text,
        ADD COLUMN IF NOT EXISTS custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb
    `);

    await q(`
      CREATE TABLE crm_contact_lists (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        description     text,
        kind            text NOT NULL DEFAULT 'static' CHECK (kind IN ('static','dynamic')),
        filter          jsonb,
        color           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_contact_list_members (
        list_id         uuid NOT NULL REFERENCES crm_contact_lists(id) ON DELETE CASCADE,
        contact_id      uuid NOT NULL REFERENCES crm_contacts(id) ON DELETE CASCADE,
        added_at        timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (list_id, contact_id)
      )
    `);

    await q(`
      CREATE TABLE crm_import_jobs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        entity          text NOT NULL,
        file_name       text,
        status          text NOT NULL DEFAULT 'completed',
        total_rows      int NOT NULL DEFAULT 0,
        success_rows    int NOT NULL DEFAULT 0,
        error_rows      int NOT NULL DEFAULT 0,
        errors          jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`CREATE INDEX crm_contacts_workspace_lifecycle_idx ON crm_contacts (workspace_id, lifecycle_status) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX crm_contacts_tags_gin ON crm_contacts USING gin (tags) WHERE deleted_at IS NULL`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON crm_contact_lists, crm_contact_list_members, crm_import_jobs TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_import_jobs`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_contact_list_members`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_contact_lists`);
  }
}
