import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Buying committee (deal stakeholders) and close-date slip tracking. */
export class CrmSalesInsights1740000020500 implements MigrationInterface {
  name = 'CrmSalesInsights1740000020500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE crm_deals
        ADD COLUMN IF NOT EXISTS close_date_pushes int NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS original_close_date date
    `);
    await q(`UPDATE crm_deals SET original_close_date = expected_close_date WHERE original_close_date IS NULL`);

    await q(`
      CREATE TABLE crm_deal_stakeholders (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        deal_id         uuid NOT NULL REFERENCES crm_deals(id) ON DELETE CASCADE,
        contact_id      uuid NOT NULL REFERENCES crm_contacts(id),
        role            text NOT NULL DEFAULT 'influencer',
        sentiment       text NOT NULL DEFAULT 'neutral',
        notes           text,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_deal_stakeholders_role_check
          CHECK (role IN ('decision_maker','economic_buyer','champion','influencer','user','blocker')),
        CONSTRAINT crm_deal_stakeholders_sentiment_check CHECK (sentiment IN ('positive','neutral','negative')),
        CONSTRAINT crm_deal_stakeholders_unique UNIQUE (deal_id, contact_id)
      )
    `);
    await q(`CREATE INDEX crm_deal_stakeholders_deal_idx ON crm_deal_stakeholders (deal_id)`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON crm_deal_stakeholders TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS crm_deal_stakeholders`);
    await q(`ALTER TABLE crm_deals DROP COLUMN IF EXISTS close_date_pushes`);
    await q(`ALTER TABLE crm_deals DROP COLUMN IF EXISTS original_close_date`);
  }
}
