import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkWhiteboards1740000011700 implements MigrationInterface {
  name = 'WorkWhiteboards1740000011700';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE work_whiteboards (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        title         text NOT NULL,
        kind          text NOT NULL DEFAULT 'blank',
        scene         jsonb NOT NULL DEFAULT '{"elements":[],"appState":{},"files":{}}'::jsonb,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        updated_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT work_whiteboards_kind_check CHECK (
          kind IN (
            'blank',
            'mind_map',
            'diagram',
            'workshop',
            'concept_map',
            'flowchart',
            'ui_ux',
            'brainstorm'
          )
        )
      )
    `);
    await queryRunner.query(`
      CREATE INDEX work_whiteboards_workspace_active_idx
        ON work_whiteboards (workspace_id, updated_at DESC)
        WHERE deleted_at IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS work_whiteboards`);
  }
}
