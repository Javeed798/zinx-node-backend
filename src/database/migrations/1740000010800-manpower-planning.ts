import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ManpowerPlanning1740000010800 implements MigrationInterface {
  name = 'ManpowerPlanning1740000010800';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE peo_manpower_plans (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        title            text NOT NULL,
        department_id    uuid REFERENCES cfg_options(id),
        designation_id   uuid REFERENCES cfg_options(id),
        fiscal_year      integer,
        period_label     text,
        target_headcount integer NOT NULL CHECK (target_headcount >= 0),
        status           text NOT NULL DEFAULT 'draft'
          CHECK (status IN ('draft', 'active', 'closed')),
        notes            text,
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz
      )
    `);
    await queryRunner.query(`
      CREATE INDEX peo_manpower_plans_workspace_idx
        ON peo_manpower_plans (workspace_id)
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON peo_manpower_plans TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS peo_manpower_plans`);
  }
}
