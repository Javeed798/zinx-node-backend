import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SheetCollab1740000031700 implements MigrationInterface {
  name = 'SheetCollab1740000031700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE sheet_invites (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        book_id         uuid NOT NULL REFERENCES sheet_books(id) ON DELETE CASCADE,
        email           text NOT NULL,
        user_id         uuid REFERENCES core_users(id) ON DELETE SET NULL,
        role            text NOT NULL DEFAULT 'EDIT',
        status          text NOT NULL DEFAULT 'pending',
        invited_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sheet_invite_role_check CHECK (role IN ('VIEW', 'EDIT')),
        CONSTRAINT sheet_invite_status_check CHECK (status IN ('pending', 'accepted')),
        UNIQUE (book_id, email)
      )
    `);
    await q(`CREATE INDEX sheet_invites_book_idx ON sheet_invites (book_id)`);
    await q(`CREATE INDEX sheet_invites_user_idx ON sheet_invites (user_id)`);

    await q(`
      CREATE TABLE sheet_presence (
        id             uuid PRIMARY KEY,
        book_id        uuid NOT NULL REFERENCES sheet_books(id) ON DELETE CASCADE,
        user_id        uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        color          text NOT NULL DEFAULT '#1a73e8',
        sheet_id       text,
        cell           text,
        editing        boolean NOT NULL DEFAULT false,
        last_seen_at   timestamptz NOT NULL DEFAULT now(),
        UNIQUE (book_id, user_id)
      )
    `);

    await q(`
      CREATE TABLE sheet_sessions (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        book_id        uuid NOT NULL REFERENCES sheet_books(id) ON DELETE CASCADE,
        started_by     uuid NOT NULL REFERENCES core_users(id),
        started_at     timestamptz NOT NULL DEFAULT now(),
        ended_at       timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX sheet_sessions_open_idx ON sheet_sessions (book_id) WHERE ended_at IS NULL`);

    await q(`
      CREATE TABLE sheet_share_links (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        book_id        uuid NOT NULL REFERENCES sheet_books(id) ON DELETE CASCADE,
        token          text NOT NULL UNIQUE,
        role           text NOT NULL DEFAULT 'VIEW',
        created_by     uuid NOT NULL REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        revoked_at     timestamptz,
        CONSTRAINT sheet_share_role_check CHECK (role IN ('VIEW', 'EDIT'))
      )
    `);
    await q(`CREATE INDEX sheet_share_links_book_idx ON sheet_share_links (book_id) WHERE revoked_at IS NULL`);

    await q(`
      CREATE TABLE sheet_video_sessions (
        id             uuid PRIMARY KEY,
        book_id        uuid NOT NULL REFERENCES sheet_books(id) ON DELETE CASCADE,
        room_name      text NOT NULL,
        started_by     uuid NOT NULL REFERENCES core_users(id),
        started_at     timestamptz NOT NULL DEFAULT now(),
        ended_at       timestamptz
      )
    `);

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            sheet_invites, sheet_presence, sheet_sessions, sheet_share_links, sheet_video_sessions
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_video_sessions`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_share_links`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_sessions`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_presence`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_invites`);
  }
}
