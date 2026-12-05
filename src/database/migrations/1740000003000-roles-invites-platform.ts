import type { MigrationInterface, QueryRunner } from 'typeorm';

export class RolesInvitesPlatform1740000003000 implements MigrationInterface {
  name = 'RolesInvitesPlatform1740000003000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE core_users
        ADD COLUMN is_platform_owner boolean NOT NULL DEFAULT false,
        ADD COLUMN must_change_password boolean NOT NULL DEFAULT false
    `);

    await queryRunner.query(`
      ALTER TABLE core_roles
        ADD COLUMN organization_id uuid REFERENCES core_organizations(id)
    `);

    await queryRunner.query(`DROP INDEX IF EXISTS core_roles_slug_alive_idx`);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_roles_system_slug_alive_idx
        ON core_roles (slug)
        WHERE deleted_at IS NULL AND is_system = true
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_roles_org_slug_alive_idx
        ON core_roles (organization_id, slug)
        WHERE deleted_at IS NULL AND organization_id IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_invitations (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email           text NOT NULL,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        role_id         uuid NOT NULL REFERENCES core_roles(id),
        invited_by      uuid NOT NULL REFERENCES core_users(id),
        created_user_id uuid REFERENCES core_users(id),
        token_hash      text NOT NULL,
        password_hash   text NOT NULL,
        expires_at      timestamptz NOT NULL,
        accepted_at     timestamptz,
        revoked_at      timestamptz,
        version         integer NOT NULL DEFAULT 1,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_invitations_token_hash_idx
        ON core_invitations (token_hash)
    `);

    await queryRunner.query(`
      CREATE INDEX core_invitations_org_alive_idx
        ON core_invitations (organization_id)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_invitation_workspaces (
        invitation_id uuid NOT NULL REFERENCES core_invitations(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        PRIMARY KEY (invitation_id, workspace_id)
      )
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_invitations TO zinx_app
    `);
    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE core_invitation_workspaces TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_invitation_workspaces`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_invitations`);
    await queryRunner.query(`DROP INDEX IF EXISTS core_roles_org_slug_alive_idx`);
    await queryRunner.query(`DROP INDEX IF EXISTS core_roles_system_slug_alive_idx`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX core_roles_slug_alive_idx
        ON core_roles (slug)
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`ALTER TABLE core_roles DROP COLUMN IF EXISTS organization_id`);
    await queryRunner.query(`
      ALTER TABLE core_users
        DROP COLUMN IF EXISTS is_platform_owner,
        DROP COLUMN IF EXISTS must_change_password
    `);
  }
}
