import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Teams1740000009300 implements MigrationInterface {
  name = 'Teams1740000009300';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE wrk_teams (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        description   text,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX wrk_teams_workspace_name_idx
        ON wrk_teams (workspace_id, lower(name))
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE wrk_team_members (
        team_id    uuid NOT NULL REFERENCES wrk_teams(id),
        user_id    uuid NOT NULL REFERENCES core_users(id),
        role       text NOT NULL,
        joined_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (team_id, user_id),
        CONSTRAINT wrk_team_members_role_check CHECK (role IN ('lead', 'manager', 'member'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE wrk_team_projects (
        team_id     uuid NOT NULL REFERENCES wrk_teams(id),
        project_id  uuid NOT NULL REFERENCES prj_projects(id),
        linked_at   timestamptz NOT NULL DEFAULT now(),
        linked_by   uuid NOT NULL REFERENCES core_users(id),
        PRIMARY KEY (team_id, project_id)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE wrk_team_invitations (
        id            uuid PRIMARY KEY,
        team_id       uuid NOT NULL REFERENCES wrk_teams(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        invited_by    uuid NOT NULL REFERENCES core_users(id),
        role          text NOT NULL,
        status        text NOT NULL DEFAULT 'pending',
        token_hash    text NOT NULL,
        expires_at    timestamptz NOT NULL,
        decided_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT wrk_team_invitations_role_check CHECK (role IN ('manager', 'member')),
        CONSTRAINT wrk_team_invitations_status_check
          CHECK (status IN ('pending', 'accepted', 'declined', 'revoked'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX wrk_team_invitations_token_idx ON wrk_team_invitations (token_hash)
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX wrk_team_invitations_pending_idx
        ON wrk_team_invitations (team_id, user_id)
        WHERE status = 'pending'
    `);

    await queryRunner.query(`
      ALTER TABLE prj_notifications
        ADD COLUMN team_invitation_id uuid REFERENCES wrk_team_invitations(id)
    `);

    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON wrk_teams TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON wrk_team_members TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON wrk_team_projects TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON wrk_team_invitations TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE prj_notifications DROP COLUMN IF EXISTS team_invitation_id`);
    await queryRunner.query(`DROP TABLE IF EXISTS wrk_team_invitations`);
    await queryRunner.query(`DROP TABLE IF EXISTS wrk_team_projects`);
    await queryRunner.query(`DROP TABLE IF EXISTS wrk_team_members`);
    await queryRunner.query(`DROP TABLE IF EXISTS wrk_teams`);
  }
}
