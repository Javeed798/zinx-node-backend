import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Moor desks: CRM customer advocates, sales debit notes, service change records,
 * POS no-sales, store gift notes, people allowances, work checkpoints, and insights anomalies.
 */
export class SuiteMoor1740000029600 implements MigrationInterface {
  name = 'SuiteMoor1740000029600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const table = (name: string, first: string, second: string) => `
      CREATE TABLE ${name} (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        ${first} text NOT NULL,
        ${second} text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `;

    await q(table('crm_advocates', 'account', 'advocate'));
    await q(table('sls_debits', 'customer', 'amount'));
    await q(table('svc_changes', 'ticket', 'detail'));
    await q(table('pos_nosales', 'register', 'reason'));
    await q(table('store_notes', 'document', 'note'));
    await q(table('peo_allowances', 'employee', 'amount'));
    await q(table('wrk_checkpoints', 'project', 'note'));
    await q(table('ins_anomalies', 'metric', 'note'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_advocates, sls_debits, svc_changes, pos_nosales,
            store_notes, peo_allowances, wrk_checkpoints, ins_anomalies
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ins_anomalies`);
    await q(`DROP TABLE IF EXISTS wrk_checkpoints`);
    await q(`DROP TABLE IF EXISTS peo_allowances`);
    await q(`DROP TABLE IF EXISTS store_notes`);
    await q(`DROP TABLE IF EXISTS pos_nosales`);
    await q(`DROP TABLE IF EXISTS svc_changes`);
    await q(`DROP TABLE IF EXISTS sls_debits`);
    await q(`DROP TABLE IF EXISTS crm_advocates`);
  }
}
