import type { MigrationInterface, QueryRunner } from 'typeorm';

import { OPTION_DEFAULTS } from '../../catalog/option-catalog.js';

export class Options1740000007000 implements MigrationInterface {
  name = 'Options1740000007000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE cfg_options (
        id               uuid PRIMARY KEY,
        organization_id  uuid REFERENCES core_organizations(id),
        kind             text NOT NULL,
        name             text NOT NULL,
        code             text NOT NULL,
        color            text,
        symbol           text,
        position         integer NOT NULL DEFAULT 0,
        is_locked        boolean NOT NULL DEFAULT false,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT cfg_options_kind_check
          CHECK (kind IN ('status', 'priority', 'health', 'department', 'designation', 'currency'))
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX cfg_options_system_code_idx
        ON cfg_options (kind, code)
        WHERE organization_id IS NULL AND deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX cfg_options_org_code_idx
        ON cfg_options (organization_id, kind, code)
        WHERE organization_id IS NOT NULL AND deleted_at IS NULL
    `);

    for (const item of OPTION_DEFAULTS) {
      if (item.kind === 'task_type') {
        continue;
      }
      await queryRunner.query(
        `INSERT INTO cfg_options (id, kind, name, code, symbol, position, is_locked)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, true)`,
        [item.kind, item.name, item.code, item.symbol ?? null, item.position],
      );
    }

    await queryRunner.query(`
      ALTER TABLE prj_projects
        ADD COLUMN status_id uuid REFERENCES cfg_options(id),
        ADD COLUMN priority_id uuid REFERENCES cfg_options(id),
        ADD COLUMN health_id uuid REFERENCES cfg_options(id),
        ADD COLUMN department_id uuid REFERENCES cfg_options(id),
        ADD COLUMN currency_id uuid REFERENCES cfg_options(id)
    `);

    await queryRunner.query(`
      UPDATE prj_projects p
         SET status_id = o.id
        FROM cfg_options o
       WHERE o.organization_id IS NULL
         AND o.kind = 'status'
         AND o.code = p.status
    `);
    await queryRunner.query(`
      UPDATE prj_projects p
         SET priority_id = o.id
        FROM cfg_options o
       WHERE o.organization_id IS NULL
         AND o.kind = 'priority'
         AND o.code = p.priority
    `);
    await queryRunner.query(`
      UPDATE prj_projects p
         SET health_id = o.id
        FROM cfg_options o
       WHERE o.organization_id IS NULL
         AND o.kind = 'health'
         AND o.code = p.health
    `);
    await queryRunner.query(`
      UPDATE prj_projects p
         SET department_id = o.id
        FROM cfg_options o
       WHERE p.department IS NOT NULL
         AND o.organization_id IS NULL
         AND o.kind = 'department'
         AND lower(o.name) = lower(p.department)
    `);
    await queryRunner.query(`
      UPDATE prj_projects p
         SET currency_id = o.id
        FROM cfg_options o
       WHERE o.organization_id IS NULL
         AND o.kind = 'currency'
         AND upper(o.code) = upper(p.budget_currency)
    `);

    await queryRunner.query(`
      ALTER TABLE prj_projects
        ALTER COLUMN status_id SET NOT NULL,
        ALTER COLUMN priority_id SET NOT NULL,
        ALTER COLUMN health_id SET NOT NULL,
        ALTER COLUMN currency_id SET NOT NULL
    `);

    await queryRunner.query(`ALTER TABLE prj_projects DROP CONSTRAINT prj_projects_status_check`);
    await queryRunner.query(`ALTER TABLE prj_projects DROP CONSTRAINT prj_projects_priority_check`);
    await queryRunner.query(`ALTER TABLE prj_projects DROP CONSTRAINT prj_projects_health_check`);
    await queryRunner.query(`
      ALTER TABLE prj_projects
        DROP COLUMN status,
        DROP COLUMN priority,
        DROP COLUMN health,
        DROP COLUMN department,
        DROP COLUMN budget_currency
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON cfg_options TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS cfg_options`);
  }
}
