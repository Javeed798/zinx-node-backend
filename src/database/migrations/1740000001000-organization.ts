import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Organization1740000001000 implements MigrationInterface {
  name = 'Organization1740000001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE core_organizations (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name            text NOT NULL,
        type            text NOT NULL,
        member_count    integer NOT NULL,
        owner_user_id   uuid NOT NULL REFERENCES core_users(id),
        timezone        text NOT NULL DEFAULT 'UTC',
        version         integer NOT NULL DEFAULT 1,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT core_organizations_type_check
          CHECK (type IN ('company', 'agency', 'nonprofit', 'freelance', 'other')),
        CONSTRAINT core_organizations_member_count_check
          CHECK (member_count >= 1 AND member_count <= 10000)
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_organizations_owner_alive_idx
        ON core_organizations (owner_user_id)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_organizations_one_alive_idx
        ON core_organizations ((true))
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      ALTER TABLE core_users
        ADD COLUMN organization_id uuid REFERENCES core_organizations(id)
    `);

    await queryRunner.query(`
      ALTER TABLE core_workspaces
        ADD COLUMN organization_id uuid REFERENCES core_organizations(id)
    `);

    await queryRunner.query(`DROP INDEX IF EXISTS core_workspaces_slug_alive_idx`);
    await queryRunner.query(`DROP INDEX IF EXISTS core_workspaces_default_alive_idx`);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_workspaces_org_slug_alive_idx
        ON core_workspaces (organization_id, slug)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_organizations TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS core_workspaces_org_slug_alive_idx`);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_workspaces_slug_alive_idx
        ON core_workspaces (slug)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_workspaces_default_alive_idx
        ON core_workspaces ((true))
        WHERE is_default = true AND deleted_at IS NULL
    `);

    await queryRunner.query(`ALTER TABLE core_workspaces DROP COLUMN IF EXISTS organization_id`);
    await queryRunner.query(`ALTER TABLE core_users DROP COLUMN IF EXISTS organization_id`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_organizations`);
  }
}
