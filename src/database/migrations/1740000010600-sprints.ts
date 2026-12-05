import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Sprints1740000010600 implements MigrationInterface {
  name = 'Sprints1740000010600';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE prj_sprints (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        project_id   uuid NOT NULL REFERENCES prj_projects(id),
        name         text NOT NULL,
        goal         text,
        status       text NOT NULL DEFAULT 'planned',
        start_on     date,
        end_on       date,
        position     integer NOT NULL DEFAULT 0,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        started_at   timestamptz,
        completed_at timestamptz,
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        deleted_at   timestamptz,
        CONSTRAINT prj_sprints_status_check
          CHECK (status IN ('planned', 'active', 'completed')),
        CONSTRAINT prj_sprints_dates_check
          CHECK (end_on IS NULL OR start_on IS NULL OR end_on >= start_on)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX prj_sprints_project_idx ON prj_sprints (project_id, status)
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX prj_sprints_one_active_per_project
        ON prj_sprints (project_id)
        WHERE status = 'active' AND deleted_at IS NULL
    `);

    await queryRunner.query(`
      ALTER TABLE prj_tasks
        ADD COLUMN sprint_id uuid REFERENCES prj_sprints(id),
        ADD COLUMN story_points integer,
        ADD CONSTRAINT prj_tasks_story_points_check
          CHECK (story_points IS NULL OR (story_points >= 0 AND story_points <= 100))
    `);
    await queryRunner.query(`
      CREATE INDEX prj_tasks_sprint_idx ON prj_tasks (sprint_id) WHERE deleted_at IS NULL AND sprint_id IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE prj_tasks DROP COLUMN IF EXISTS sprint_id, DROP COLUMN IF EXISTS story_points`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_sprints`);
  }
}
