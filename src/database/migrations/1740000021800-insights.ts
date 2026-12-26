import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Insights: saved dashboards over the cross-module metric catalog, and KPI goals measured
 * against those metrics with periodic check-ins. Metric values are computed live from the
 * module tables; nothing here duplicates them.
 */
export class Insights1740000021800 implements MigrationInterface {
  name = 'Insights1740000021800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE ins_dashboards (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        description      text,
        tiles            jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_shared        boolean NOT NULL DEFAULT false,
        owner_id         uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT ins_dashboards_tiles_check CHECK (jsonb_typeof(tiles) = 'array')
      )
    `);
    await q(`CREATE INDEX ins_dashboards_ws_idx ON ins_dashboards (workspace_id, owner_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE ins_goals (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        metric_key       text NOT NULL,
        name             text NOT NULL,
        description      text,
        target           numeric(18,4) NOT NULL,
        baseline         numeric(18,4),
        start_date       date NOT NULL,
        end_date         date NOT NULL,
        owner_id         uuid REFERENCES core_users(id),
        status           text NOT NULL DEFAULT 'active',
        final_value      numeric(18,4),
        closed_at        timestamptz,
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT ins_goals_dates_check CHECK (end_date >= start_date),
        CONSTRAINT ins_goals_status_check CHECK (status IN ('active','closed'))
      )
    `);
    await q(`CREATE INDEX ins_goals_ws_idx ON ins_goals (workspace_id, status, end_date) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE ins_goal_checkins (
        id          uuid PRIMARY KEY,
        goal_id     uuid NOT NULL REFERENCES ins_goals(id) ON DELETE CASCADE,
        author_id   uuid NOT NULL REFERENCES core_users(id),
        confidence  text NOT NULL,
        value       numeric(18,4),
        note        text,
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ins_goal_checkins_confidence_check CHECK (confidence IN ('on_track','at_risk','off_track'))
      )
    `);
    await q(`CREATE INDEX ins_goal_checkins_goal_idx ON ins_goal_checkins (goal_id, created_at DESC)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON ins_dashboards, ins_goals, ins_goal_checkins TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ins_goal_checkins`);
    await queryRunner.query(`DROP TABLE IF EXISTS ins_goals`);
    await queryRunner.query(`DROP TABLE IF EXISTS ins_dashboards`);
  }
}
