import type { MigrationInterface, QueryRunner } from 'typeorm';

export class UserPins1740000019100 implements MigrationInterface {
  name = 'UserPins1740000019100';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`
      CREATE TABLE core_user_pins (
        user_id       uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        href          text NOT NULL,
        label         text NOT NULL,
        hint          text,
        position      integer NOT NULL DEFAULT 0,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, workspace_id, href),
        CONSTRAINT core_user_pins_href_check CHECK (char_length(href) BETWEEN 1 AND 400),
        CONSTRAINT core_user_pins_label_check CHECK (char_length(label) BETWEEN 1 AND 120)
      )
    `);
    await q(`CREATE INDEX core_user_pins_owner_idx ON core_user_pins (user_id, workspace_id, position)`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON core_user_pins TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS core_user_pins`);
  }
}
