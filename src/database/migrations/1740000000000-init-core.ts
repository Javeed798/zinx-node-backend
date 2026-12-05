import type { MigrationInterface, QueryRunner } from 'typeorm';

export class InitCore1740000000000 implements MigrationInterface {
  name = 'InitCore1740000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS citext`);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          CREATE ROLE zinx_app LOGIN PASSWORD 'zinx_app' NOSUPERUSER NOCREATEDB NOCREATEROLE;
        END IF;
      END
      $$
    `);

    await queryRunner.query(`GRANT CONNECT ON DATABASE zinx TO zinx_app`);
    await queryRunner.query(`GRANT USAGE ON SCHEMA public TO zinx_app`);

    await queryRunner.query(`
      CREATE TABLE core_users (
        id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email                text NOT NULL,
        password_hash        text NOT NULL,
        first_name           text NOT NULL,
        last_name            text NOT NULL,
        phone                text,
        email_verified_at    timestamptz,
        failed_login_count   integer NOT NULL DEFAULT 0,
        locked_until         timestamptz,
        last_login_at        timestamptz,
        password_changed_at  timestamptz NOT NULL,
        timezone             text NOT NULL DEFAULT 'UTC',
        locale               text NOT NULL DEFAULT 'en',
        version              integer NOT NULL DEFAULT 1,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        deleted_at           timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_users_email_alive_idx
        ON core_users (email)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_auth_otps (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id        uuid NOT NULL REFERENCES core_users(id),
        purpose        text NOT NULL,
        code_hash      text NOT NULL,
        expires_at     timestamptz NOT NULL,
        consumed_at    timestamptz,
        attempt_count  integer NOT NULL DEFAULT 0,
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_auth_otps_purpose_check
          CHECK (purpose IN ('email_verify', 'password_reset'))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX core_auth_otps_user_purpose_idx
        ON core_auth_otps (user_id, purpose, created_at DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE core_sessions (
        id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id              uuid NOT NULL REFERENCES core_users(id),
        refresh_token_hash   text NOT NULL,
        user_agent           text,
        ip                   text,
        expires_at           timestamptz NOT NULL,
        revoked_at           timestamptz,
        last_seen_at         timestamptz NOT NULL,
        created_at           timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_sessions_refresh_hash_idx
        ON core_sessions (refresh_token_hash)
    `);

    await queryRunner.query(`
      CREATE INDEX core_sessions_user_idx
        ON core_sessions (user_id)
        WHERE revoked_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_workspaces (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name        text NOT NULL,
        slug        text NOT NULL,
        is_default  boolean NOT NULL DEFAULT false,
        timezone    text NOT NULL DEFAULT 'UTC',
        locale      text NOT NULL DEFAULT 'en',
        version     integer NOT NULL DEFAULT 1,
        created_at  timestamptz NOT NULL DEFAULT now(),
        updated_at  timestamptz NOT NULL DEFAULT now(),
        deleted_at  timestamptz
      )
    `);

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

    await queryRunner.query(`
      CREATE TABLE core_members (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        role          text NOT NULL,
        seat_type     text NOT NULL,
        version       integer NOT NULL DEFAULT 1,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT core_members_role_check CHECK (role IN ('admin', 'member')),
        CONSTRAINT core_members_seat_check
          CHECK (seat_type IN ('full', 'contributor', 'viewer', 'external'))
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_members_workspace_user_alive_idx
        ON core_members (workspace_id, user_id)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_roles (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug         text NOT NULL,
        name         text NOT NULL,
        description  text,
        is_system    boolean NOT NULL DEFAULT false,
        version      integer NOT NULL DEFAULT 1,
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        deleted_at   timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_roles_slug_alive_idx
        ON core_roles (slug)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE core_user_roles (
        user_id     uuid NOT NULL REFERENCES core_users(id),
        role_id     uuid NOT NULL REFERENCES core_roles(id),
        granted_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, role_id)
      )
    `);

    await queryRunner.query(`
      CREATE INDEX core_user_roles_role_idx ON core_user_roles (role_id)
    `);

    await queryRunner.query(`
      CREATE TABLE core_nav_nodes (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        parent_id   uuid REFERENCES core_nav_nodes(id),
        type        text NOT NULL,
        slug        text NOT NULL,
        name        text NOT NULL,
        icon        text,
        href        text,
        position    integer NOT NULL DEFAULT 0,
        is_active   boolean NOT NULL DEFAULT true,
        version     integer NOT NULL DEFAULT 1,
        created_at  timestamptz NOT NULL DEFAULT now(),
        updated_at  timestamptz NOT NULL DEFAULT now(),
        deleted_at  timestamptz,
        CONSTRAINT core_nav_nodes_type_check
          CHECK (type IN ('sidebar', 'subsidebar', 'module')),
        CONSTRAINT core_nav_nodes_parent_check CHECK (
          (type = 'sidebar' AND parent_id IS NULL) OR
          (type IN ('subsidebar', 'module') AND parent_id IS NOT NULL)
        )
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX core_nav_nodes_slug_alive_idx
        ON core_nav_nodes (slug)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE INDEX core_nav_nodes_parent_idx
        ON core_nav_nodes (parent_id, position)
    `);

    await queryRunner.query(`
      CREATE TABLE core_role_nav_grants (
        role_id      uuid NOT NULL REFERENCES core_roles(id),
        nav_node_id  uuid NOT NULL REFERENCES core_nav_nodes(id),
        level        integer NOT NULL,
        granted_at   timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (role_id, nav_node_id),
        CONSTRAINT core_role_nav_grants_level_check
          CHECK (level IN (100, 300, 500, 800, 1000))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX core_role_nav_grants_node_idx
        ON core_role_nav_grants (nav_node_id)
    `);

    await queryRunner.query(`
      CREATE TABLE core_user_nav_grants (
        user_id      uuid NOT NULL REFERENCES core_users(id),
        nav_node_id  uuid NOT NULL REFERENCES core_nav_nodes(id),
        level        integer NOT NULL,
        granted_by   uuid REFERENCES core_users(id),
        granted_at   timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, nav_node_id),
        CONSTRAINT core_user_nav_grants_level_check
          CHECK (level IN (100, 300, 500, 800, 1000))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX core_user_nav_grants_node_idx
        ON core_user_nav_grants (nav_node_id)
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zinx_app
    `);
    await queryRunner.query(`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_user_nav_grants`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_role_nav_grants`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_nav_nodes`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_user_roles`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_roles`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_members`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_workspaces`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_sessions`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_auth_otps`);
    await queryRunner.query(`DROP TABLE IF EXISTS core_users`);
  }
}
