import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmCore1740000011300 implements MigrationInterface {
  name = 'CrmCore1740000011300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_companies (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        website         text,
        domain          text,
        industry        text,
        size_band       text,
        annual_revenue  numeric(14,2),
        owner_user_id   uuid REFERENCES core_users(id),
        lifecycle_status text NOT NULL DEFAULT 'prospect',
        parent_id       uuid REFERENCES crm_companies(id),
        tags            text[] NOT NULL DEFAULT '{}',
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        archived_at     timestamptz,
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_contacts (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        company_id      uuid REFERENCES crm_companies(id),
        first_name      text NOT NULL,
        last_name       text NOT NULL,
        email           text,
        phone           text,
        job_title       text,
        department      text,
        owner_user_id   uuid REFERENCES core_users(id),
        lifecycle_status text NOT NULL DEFAULT 'lead',
        lead_source     text,
        tags            text[] NOT NULL DEFAULT '{}',
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        archived_at     timestamptz,
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_leads (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        first_name      text NOT NULL,
        last_name       text NOT NULL,
        email           text,
        phone           text,
        company_name    text,
        company_id      uuid REFERENCES crm_companies(id),
        job_title       text,
        source          text,
        campaign        text,
        owner_user_id   uuid REFERENCES core_users(id),
        status          text NOT NULL DEFAULT 'new',
        score           int NOT NULL DEFAULT 0,
        industry        text,
        estimated_budget numeric(14,2),
        expected_timeframe text,
        notes           text,
        last_contacted_at timestamptz,
        next_follow_up_at timestamptz,
        converted_at    timestamptz,
        converted_contact_id uuid REFERENCES crm_contacts(id),
        converted_company_id uuid REFERENCES crm_companies(id),
        converted_deal_id uuid,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_leads_status_check CHECK (
          status IN ('new','contacted','working','qualified','unqualified','nurture','converted')
        )
      )
    `);

    await q(`
      CREATE TABLE crm_pipelines (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        kind            text NOT NULL DEFAULT 'sales',
        is_default      boolean NOT NULL DEFAULT false,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE crm_pipeline_stages (
        id              uuid PRIMARY KEY,
        pipeline_id     uuid NOT NULL REFERENCES crm_pipelines(id) ON DELETE CASCADE,
        name            text NOT NULL,
        sort_order      int NOT NULL,
        probability     int NOT NULL DEFAULT 0,
        is_won          boolean NOT NULL DEFAULT false,
        is_lost         boolean NOT NULL DEFAULT false,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        UNIQUE (pipeline_id, sort_order)
      )
    `);

    await q(`
      CREATE TABLE crm_deals (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        contact_id      uuid REFERENCES crm_contacts(id),
        company_id      uuid REFERENCES crm_companies(id),
        pipeline_id     uuid NOT NULL REFERENCES crm_pipelines(id),
        stage_id        uuid NOT NULL REFERENCES crm_pipeline_stages(id),
        amount          numeric(14,2) NOT NULL DEFAULT 0,
        currency        text NOT NULL DEFAULT 'USD',
        probability     int NOT NULL DEFAULT 0,
        expected_close_date date,
        owner_user_id   uuid REFERENCES core_users(id),
        source          text,
        priority        text NOT NULL DEFAULT 'normal',
        description     text,
        loss_reason     text,
        status          text NOT NULL DEFAULT 'open',
        closed_at       timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        archived_at     timestamptz,
        deleted_at      timestamptz,
        CONSTRAINT crm_deals_status_check CHECK (status IN ('open','won','lost'))
      )
    `);

    await q(`
      ALTER TABLE crm_leads
        ADD CONSTRAINT crm_leads_deal_fk
        FOREIGN KEY (converted_deal_id) REFERENCES crm_deals(id)
    `);

    await q(`
      CREATE TABLE crm_activities (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        kind            text NOT NULL,
        title           text NOT NULL,
        description     text,
        status          text NOT NULL DEFAULT 'open',
        priority        text NOT NULL DEFAULT 'normal',
        due_at          timestamptz,
        completed_at    timestamptz,
        owner_user_id   uuid REFERENCES core_users(id),
        contact_id      uuid REFERENCES crm_contacts(id),
        company_id      uuid REFERENCES crm_companies(id),
        lead_id         uuid REFERENCES crm_leads(id),
        deal_id         uuid REFERENCES crm_deals(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_activities_kind_check CHECK (kind IN ('task','call','meeting','note'))
      )
    `);

    await q(`CREATE INDEX crm_leads_workspace_status_idx ON crm_leads (workspace_id, status) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX crm_deals_workspace_stage_idx ON crm_deals (workspace_id, stage_id) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX crm_contacts_workspace_email_idx ON crm_contacts (workspace_id, lower(email)) WHERE deleted_at IS NULL`);

    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON crm_companies, crm_contacts, crm_leads, crm_pipelines, crm_pipeline_stages, crm_deals, crm_activities TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_activities`);
    await queryRunner.query(`ALTER TABLE crm_leads DROP CONSTRAINT IF EXISTS crm_leads_deal_fk`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_deals`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_pipeline_stages`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_pipelines`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_leads`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_contacts`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_companies`);
  }
}
