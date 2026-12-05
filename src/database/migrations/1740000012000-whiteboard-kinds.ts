import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WhiteboardKinds1740000012000 implements MigrationInterface {
  name = 'WhiteboardKinds1740000012000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE whiteboards
        ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'diagram'
    `);
    await queryRunner.query(`
      ALTER TABLE whiteboards
        DROP CONSTRAINT IF EXISTS whiteboards_kind_check
    `);
    await queryRunner.query(`
      ALTER TABLE whiteboards
        ADD CONSTRAINT whiteboards_kind_check CHECK (
          kind IN ('diagram', 'mindmap', 'concept', 'flowchart', 'brainstorm', 'workshop', 'floor')
        )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS whiteboards_kind_idx ON whiteboards (workspace_id, kind, updated_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS whiteboard_invites (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id   uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        email           text NOT NULL,
        user_id         uuid REFERENCES core_users(id) ON DELETE SET NULL,
        role            text NOT NULL DEFAULT 'EDIT',
        status          text NOT NULL DEFAULT 'pending',
        invited_by_id   uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT whiteboard_invite_role_check CHECK (role IN ('VIEW', 'EDIT', 'PRESENT')),
        CONSTRAINT whiteboard_invite_status_check CHECK (status IN ('pending', 'accepted')),
        UNIQUE (whiteboard_id, email)
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS whiteboard_invites_board_idx ON whiteboard_invites (whiteboard_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS whiteboard_invites_user_idx ON whiteboard_invites (user_id)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_invites`);
    await queryRunner.query(`ALTER TABLE whiteboards DROP CONSTRAINT IF EXISTS whiteboards_kind_check`);
    await queryRunner.query(`ALTER TABLE whiteboards DROP COLUMN IF EXISTS kind`);
  }
}
