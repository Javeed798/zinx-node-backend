import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceProducts1740000013100 implements MigrationInterface {
  name = 'WorkspaceProducts1740000013100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE core_workspace_products (
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        product_key     text NOT NULL,
        tier            text NOT NULL DEFAULT 'standard',
        enabled_at      timestamptz NOT NULL DEFAULT now(),
        limits          jsonb NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (workspace_id, product_key),
        CONSTRAINT core_workspace_products_key_check
          CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins'))
      )
    `);
    await q(`CREATE INDEX core_workspace_products_key_idx ON core_workspace_products (product_key)`);
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, p.key, 'standard'
        FROM core_workspaces w
        CROSS JOIN (
          VALUES ('aut'), ('wrk'), ('crm'), ('peo'), ('svc'), ('fin'), ('ins')
        ) AS p(key)
      ON CONFLICT DO NOTHING
    `);
    await q(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON core_workspace_products TO zinx_app`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_workspace_products`);
  }
}
