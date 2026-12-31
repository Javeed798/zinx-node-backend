import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkSheets1740000031600 implements MigrationInterface {
  name = 'WorkSheets1740000031600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE sheet_folders (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        color         text NOT NULL,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await q(`CREATE INDEX sheet_folders_workspace_idx ON sheet_folders (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sheet_books (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        folder_id     uuid REFERENCES sheet_folders(id),
        name          text NOT NULL,
        starred       boolean NOT NULL DEFAULT false,
        version       integer NOT NULL DEFAULT 1,
        sheet_count   integer NOT NULL DEFAULT 1,
        cell_count    integer NOT NULL DEFAULT 0,
        workbook      jsonb NOT NULL,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        updated_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await q(`CREATE INDEX sheet_books_workspace_idx ON sheet_books (workspace_id, updated_at DESC)`);
    await q(`CREATE INDEX sheet_books_name_idx ON sheet_books (workspace_id, lower(name)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sheet_comments (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        book_id       uuid NOT NULL REFERENCES sheet_books(id),
        sheet_id      text NOT NULL,
        cell          text NOT NULL,
        body          text NOT NULL,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await q(`CREATE INDEX sheet_comments_book_idx ON sheet_comments (book_id, created_at) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE sheet_versions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        book_id       uuid NOT NULL REFERENCES sheet_books(id),
        version       integer NOT NULL,
        name          text NOT NULL,
        workbook      jsonb NOT NULL,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX sheet_versions_book_idx ON sheet_versions (book_id, version DESC)`);

    await q(`
      CREATE TABLE sheet_events (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        book_id       uuid REFERENCES sheet_books(id),
        actor_id      uuid NOT NULL REFERENCES core_users(id),
        action        text NOT NULL,
        subject       text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX sheet_events_workspace_idx ON sheet_events (workspace_id, created_at DESC)`);

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            sheet_folders, sheet_books, sheet_comments, sheet_versions, sheet_events
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_events`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_versions`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_comments`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_books`);
    await queryRunner.query(`DROP TABLE IF EXISTS sheet_folders`);
  }
}
