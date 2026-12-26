import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AutomationEventSubscriptions1740000013500 implements MigrationInterface {
  name = 'AutomationEventSubscriptions1740000013500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE automation_event_subscriptions (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        workflow_id     uuid NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
        event_key       text NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT automation_event_subscriptions_unique UNIQUE (workflow_id, event_key)
      )
    `);
    await q(
      `CREATE INDEX automation_event_subscriptions_lookup_idx ON automation_event_subscriptions (workspace_id, event_key)`,
    );
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON automation_event_subscriptions TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS automation_event_subscriptions`);
  }
}
