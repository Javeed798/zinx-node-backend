import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Projects1740000006000 implements MigrationInterface {
  name = 'Projects1740000006000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE prj_projects (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        code             text NOT NULL,
        description      text,
        status           text NOT NULL DEFAULT 'planned',
        priority         text NOT NULL DEFAULT 'medium',
        health           text NOT NULL DEFAULT 'on_track',
        start_on         date,
        due_on           date,
        color            text,
        department       text,
        budget_amount    numeric(14, 2),
        budget_currency  text NOT NULL DEFAULT 'USD',
        owner_user_id    uuid NOT NULL REFERENCES core_users(id),
        created_by       uuid NOT NULL REFERENCES core_users(id),
        version          integer NOT NULL DEFAULT 1,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT prj_projects_status_check
          CHECK (status IN ('planned', 'active', 'on_hold', 'completed', 'archived')),
        CONSTRAINT prj_projects_priority_check
          CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
        CONSTRAINT prj_projects_health_check
          CHECK (health IN ('on_track', 'at_risk', 'off_track'))
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX prj_projects_workspace_code_alive_idx
        ON prj_projects (workspace_id, code)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE INDEX prj_projects_workspace_idx
        ON prj_projects (workspace_id)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE prj_members (
        project_id  uuid NOT NULL REFERENCES prj_projects(id),
        user_id     uuid NOT NULL REFERENCES core_users(id),
        role        text NOT NULL,
        joined_at   timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, user_id),
        CONSTRAINT prj_members_role_check
          CHECK (role IN ('owner', 'member', 'viewer'))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX prj_members_user_idx ON prj_members (user_id)
    `);

    await queryRunner.query(`
      CREATE TABLE prj_invitations (
        id            uuid PRIMARY KEY,
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        invited_by    uuid NOT NULL REFERENCES core_users(id),
        role          text NOT NULL DEFAULT 'member',
        status        text NOT NULL DEFAULT 'pending',
        token_hash    text NOT NULL,
        expires_at    timestamptz NOT NULL,
        decided_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_invitations_role_check
          CHECK (role IN ('member', 'viewer')),
        CONSTRAINT prj_invitations_status_check
          CHECK (status IN ('pending', 'accepted', 'declined', 'revoked'))
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX prj_invitations_token_idx
        ON prj_invitations (token_hash)
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX prj_invitations_pending_user_idx
        ON prj_invitations (project_id, user_id)
        WHERE status = 'pending'
    `);

    await queryRunner.query(`
      CREATE TABLE prj_notifications (
        id              uuid PRIMARY KEY,
        user_id         uuid NOT NULL REFERENCES core_users(id),
        invitation_id   uuid REFERENCES prj_invitations(id),
        title           text NOT NULL,
        body            text NOT NULL,
        read_at         timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX prj_notifications_user_idx
        ON prj_notifications (user_id, created_at DESC)
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON prj_projects TO zinx_app
    `);
    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON prj_members TO zinx_app
    `);
    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON prj_invitations TO zinx_app
    `);
    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON prj_notifications TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_notifications`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_invitations`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_members`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_projects`);
  }
}
