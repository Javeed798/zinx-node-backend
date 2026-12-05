import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PlatformOutbox1740000005000 implements MigrationInterface {
  name = 'PlatformOutbox1740000005000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE platform_outbox (
        id            uuid PRIMARY KEY,
        topic         text NOT NULL,
        payload       jsonb NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        published_at  timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE INDEX platform_outbox_unpublished_idx
        ON platform_outbox (created_at)
        WHERE published_at IS NULL
    `);

    await queryRunner.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON platform_outbox TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS platform_outbox`);
  }
}
