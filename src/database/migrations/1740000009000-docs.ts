import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Docs1740000009000 implements MigrationInterface {
  name = 'Docs1740000009000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE doc_folders (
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
    await queryRunner.query(`
      CREATE INDEX doc_folders_workspace_idx ON doc_folders (workspace_id) WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE doc_documents (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        folder_id     uuid REFERENCES doc_folders(id),
        name          text NOT NULL,
        summary       text,
        body          text,
        kind          text NOT NULL,
        starred       boolean NOT NULL DEFAULT false,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        updated_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT doc_documents_kind_check CHECK (kind IN ('document', 'note', 'template'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX doc_documents_workspace_idx ON doc_documents (workspace_id, updated_at DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE doc_events (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        document_id   uuid REFERENCES doc_documents(id),
        actor_id      uuid NOT NULL REFERENCES core_users(id),
        action        text NOT NULL,
        subject       text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX doc_events_workspace_idx ON doc_events (workspace_id, created_at DESC)
    `);

    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON doc_folders TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON doc_documents TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON doc_events TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS doc_events`);
    await queryRunner.query(`DROP TABLE IF EXISTS doc_documents`);
    await queryRunner.query(`DROP TABLE IF EXISTS doc_folders`);
  }
}
