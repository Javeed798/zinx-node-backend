import type { MigrationInterface, QueryRunner } from 'typeorm';

import { OPTION_DEFAULTS } from '../../catalog/option-catalog.js';

export class Tasks1740000008000 implements MigrationInterface {
  name = 'Tasks1740000008000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE cfg_options DROP CONSTRAINT cfg_options_kind_check`);
    await queryRunner.query(`
      ALTER TABLE cfg_options
        ADD CONSTRAINT cfg_options_kind_check
        CHECK (kind IN ('status', 'priority', 'health', 'department', 'designation', 'currency', 'task_type'))
    `);

    for (const item of OPTION_DEFAULTS) {
      if (item.kind === 'task_type') {
        await queryRunner.query(
          `INSERT INTO cfg_options (id, kind, name, code, color, position, is_locked)
           SELECT gen_random_uuid(), $1, $2, $3, $4, $5, true
            WHERE NOT EXISTS (
              SELECT 1 FROM cfg_options
               WHERE organization_id IS NULL AND kind = $1 AND code = $3 AND deleted_at IS NULL
            )`,
          [item.kind, item.name, item.code, item.color ?? null, item.position],
        );
      }
      if (item.color) {
        await queryRunner.query(
          `UPDATE cfg_options
              SET color = $3
            WHERE organization_id IS NULL
              AND kind = $1
              AND code = $2
              AND deleted_at IS NULL
              AND color IS NULL`,
          [item.kind, item.code, item.color],
        );
      }
    }

    await queryRunner.query(`
      CREATE TABLE prj_tasks (
        id                 uuid PRIMARY KEY,
        project_id         uuid NOT NULL REFERENCES prj_projects(id),
        parent_id          uuid REFERENCES prj_tasks(id),
        name               text NOT NULL,
        description        text,
        task_type_id       uuid NOT NULL REFERENCES cfg_options(id),
        status_id          uuid NOT NULL REFERENCES cfg_options(id),
        priority_id        uuid NOT NULL REFERENCES cfg_options(id),
        assignee_id        uuid REFERENCES core_users(id),
        assigned_by        uuid REFERENCES core_users(id),
        start_on           date,
        due_on             date,
        started_at         timestamptz,
        completed_at       timestamptz,
        estimate_minutes   integer,
        blocked_reason     text,
        position           integer NOT NULL DEFAULT 0,
        created_by         uuid NOT NULL REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        deleted_at         timestamptz,
        CONSTRAINT prj_tasks_estimate_check
          CHECK (estimate_minutes IS NULL OR estimate_minutes >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX prj_tasks_project_idx ON prj_tasks (project_id) WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX prj_tasks_parent_idx ON prj_tasks (parent_id) WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE prj_task_checks (
        id          uuid PRIMARY KEY,
        task_id     uuid NOT NULL REFERENCES prj_tasks(id),
        label       text NOT NULL,
        done        boolean NOT NULL DEFAULT false,
        position    integer NOT NULL DEFAULT 0,
        created_at  timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX prj_task_checks_task_idx ON prj_task_checks (task_id, position)
    `);

    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON prj_tasks TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON prj_task_checks TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_task_checks`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_tasks`);
  }
}
