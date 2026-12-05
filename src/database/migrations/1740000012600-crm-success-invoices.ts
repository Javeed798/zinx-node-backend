import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmSuccessInvoices1740000012600 implements MigrationInterface {
  name = 'CrmSuccessInvoices1740000012600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      ALTER TABLE crm_deals
        ADD COLUMN IF NOT EXISTS onboarding_project_id uuid REFERENCES prj_projects(id)
    `);

    await q(`
      CREATE TABLE crm_invoices (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        deal_id         uuid REFERENCES crm_deals(id),
        company_id      uuid REFERENCES crm_companies(id),
        contact_id      uuid REFERENCES crm_contacts(id),
        invoice_number  text NOT NULL,
        amount          numeric(14,2) NOT NULL DEFAULT 0,
        currency        text NOT NULL DEFAULT 'USD',
        status          text NOT NULL DEFAULT 'draft',
        due_on          date,
        notes           text,
        owner_user_id   uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_invoices_status_check CHECK (status IN ('draft','sent','paid','void'))
      )
    `);

    await q(`CREATE INDEX crm_invoices_workspace_status_idx ON crm_invoices (workspace_id, status) WHERE deleted_at IS NULL`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON crm_invoices TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_invoices`);
    await queryRunner.query(`ALTER TABLE crm_deals DROP COLUMN IF EXISTS onboarding_project_id`);
  }
}
