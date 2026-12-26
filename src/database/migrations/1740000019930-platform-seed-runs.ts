import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Registry of demo-data seeds. One row per (workspace, seed): what was created and how much,
 * so a seed refuses to run twice and `--reset` removes exactly the rows it created — never
 * data people entered themselves.
 */
export class PlatformSeedRuns1740000019930 implements MigrationInterface {
  name = 'PlatformSeedRuns1740000019930';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS platform_seed_runs (
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        seed          text NOT NULL,
        version       integer NOT NULL,
        options       jsonb NOT NULL DEFAULT '{}'::jsonb,
        roots         jsonb NOT NULL DEFAULT '{}'::jsonb,
        counts        jsonb NOT NULL DEFAULT '{}'::jsonb,
        started_at    timestamptz NOT NULL DEFAULT now(),
        finished_at   timestamptz,
        PRIMARY KEY (workspace_id, seed)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS platform_seed_runs`);
  }
}
