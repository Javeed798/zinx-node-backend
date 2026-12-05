import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmCampaigns1740000012700 implements MigrationInterface {
  name = 'CrmCampaigns1740000012700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_campaigns (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        channel         text NOT NULL DEFAULT 'email',
        status          text NOT NULL DEFAULT 'draft',
        starts_on       date,
        ends_on         date,
        budget          numeric(14,2),
        currency        text NOT NULL DEFAULT 'USD',
        notes           text,
        owner_user_id   uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_campaigns_channel_check CHECK (channel IN ('email','event','ads','other')),
        CONSTRAINT crm_campaigns_status_check CHECK (status IN ('draft','active','paused','completed'))
      )
    `);

    await q(`CREATE INDEX crm_campaigns_workspace_status_idx ON crm_campaigns (workspace_id, status) WHERE deleted_at IS NULL`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON crm_campaigns TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_campaigns`);
  }
}
