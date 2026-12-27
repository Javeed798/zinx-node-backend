import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkPmo1740000025800 implements MigrationInterface {
  name = 'WorkPmo1740000025800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE prj_tasks ADD COLUMN IF NOT EXISTS promise_on date`);

    await q(`
      CREATE TABLE prj_raid_items (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        project_id     uuid NOT NULL REFERENCES prj_projects(id),
        kind           text NOT NULL,
        title          text NOT NULL,
        detail         text,
        status         text NOT NULL DEFAULT 'open',
        severity       text NOT NULL DEFAULT 'medium',
        owner_user_id  uuid REFERENCES core_users(id),
        due_on         date,
        linked_task_id uuid REFERENCES prj_tasks(id),
        linked_deal_id uuid,
        created_by     uuid NOT NULL REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        deleted_at     timestamptz,
        CONSTRAINT prj_raid_kind_check CHECK (kind IN ('risk', 'assumption', 'issue', 'dependency', 'decision')),
        CONSTRAINT prj_raid_status_check CHECK (status IN ('open', 'watching', 'mitigating', 'closed')),
        CONSTRAINT prj_raid_severity_check CHECK (severity IN ('low', 'medium', 'high', 'critical')),
        CONSTRAINT prj_raid_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_raid_project_idx ON prj_raid_items (project_id) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX prj_raid_workspace_idx ON prj_raid_items (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE prj_status_updates (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        project_id      uuid NOT NULL REFERENCES prj_projects(id),
        health          text NOT NULL,
        summary         text NOT NULL,
        accomplishments text,
        blockers        text,
        next_steps      text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_status_health_check CHECK (health IN ('on_track', 'at_risk', 'off_track')),
        CONSTRAINT prj_status_summary_check CHECK (char_length(trim(summary)) BETWEEN 1 AND 4000)
      )
    `);
    await q(`CREATE INDEX prj_status_project_idx ON prj_status_updates (project_id, created_at DESC)`);

    await q(`
      CREATE TABLE prj_work_rules (
        workspace_id     uuid PRIMARY KEY REFERENCES core_workspaces(id),
        overdue_alerts   boolean NOT NULL DEFAULT true,
        sprint_close     boolean NOT NULL DEFAULT true,
        invoice_ready    boolean NOT NULL DEFAULT true,
        health_from_slip boolean NOT NULL DEFAULT true,
        updated_by       uuid REFERENCES core_users(id),
        updated_at       timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE prj_work_alerts (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        kind         text NOT NULL,
        dedupe_key   text NOT NULL,
        title        text NOT NULL,
        body         text,
        project_id   uuid REFERENCES prj_projects(id),
        task_id      uuid REFERENCES prj_tasks(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_work_alerts_kind_check CHECK (kind IN ('overdue', 'sprint_ended', 'invoice_ready', 'health_slip', 'leave_conflict')),
        CONSTRAINT prj_work_alerts_dedupe UNIQUE (workspace_id, dedupe_key)
      )
    `);

    await q(`
      CREATE TABLE prj_guest_invites (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        project_id   uuid NOT NULL REFERENCES prj_projects(id),
        email        text NOT NULL,
        role         text NOT NULL DEFAULT 'viewer',
        token        text NOT NULL,
        status       text NOT NULL DEFAULT 'pending',
        user_id      uuid REFERENCES core_users(id),
        invited_by   uuid NOT NULL REFERENCES core_users(id),
        expires_at   timestamptz NOT NULL,
        accepted_at  timestamptz,
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_guest_role_check CHECK (role IN ('member', 'viewer')),
        CONSTRAINT prj_guest_status_check CHECK (status IN ('pending', 'accepted', 'revoked')),
        CONSTRAINT prj_guest_token_unique UNIQUE (token)
      )
    `);
    await q(`CREATE INDEX prj_guest_project_idx ON prj_guest_invites (project_id, created_at DESC)`);

    for (const table of ['prj_raid_items', 'prj_status_updates', 'prj_work_rules', 'prj_work_alerts', 'prj_guest_invites']) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_guest_invites`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_work_alerts`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_work_rules`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_status_updates`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_raid_items`);
    await queryRunner.query(`ALTER TABLE prj_tasks DROP COLUMN IF EXISTS promise_on`);
  }
}
