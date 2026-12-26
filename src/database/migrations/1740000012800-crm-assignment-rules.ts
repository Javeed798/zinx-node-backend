import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CrmAssignmentRules1740000012800 implements MigrationInterface {
  name = 'CrmAssignmentRules1740000012800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_lead_assignment_rules (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        name                text NOT NULL,
        enabled             boolean NOT NULL DEFAULT true,
        sort_order          int NOT NULL DEFAULT 0,
        lead_source_id      uuid REFERENCES crm_lead_sources(id),
        match_source        text,
        strategy            text NOT NULL DEFAULT 'round_robin',
        assign_user_ids     uuid[] NOT NULL DEFAULT '{}',
        round_robin_cursor  int NOT NULL DEFAULT 0,
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        deleted_at          timestamptz,
        CONSTRAINT crm_lead_assignment_rules_strategy_check CHECK (strategy IN ('fixed','round_robin'))
      )
    `);

    await q(
      `CREATE INDEX crm_lead_assignment_rules_workspace_idx ON crm_lead_assignment_rules (workspace_id, sort_order) WHERE deleted_at IS NULL AND enabled = true`,
    );
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON crm_lead_assignment_rules TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_lead_assignment_rules`);
  }
}
