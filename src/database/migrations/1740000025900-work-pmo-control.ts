import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkPmoControl1740000025900 implements MigrationInterface {
  name = 'WorkPmoControl1740000025900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE prj_tasks ADD COLUMN IF NOT EXISTS milestone boolean NOT NULL DEFAULT false`);

    await q(`ALTER TABLE prj_work_rules ADD COLUMN IF NOT EXISTS stale_updates boolean NOT NULL DEFAULT true`);
    await q(`ALTER TABLE prj_work_rules ADD COLUMN IF NOT EXISTS escalate_raid boolean NOT NULL DEFAULT true`);
    await q(`ALTER TABLE prj_work_rules ADD COLUMN IF NOT EXISTS stale_days integer NOT NULL DEFAULT 7`);

    await q(`ALTER TABLE prj_work_alerts DROP CONSTRAINT IF EXISTS prj_work_alerts_kind_check`);
    await q(`
      ALTER TABLE prj_work_alerts
      ADD CONSTRAINT prj_work_alerts_kind_check
      CHECK (kind IN (
        'overdue', 'sprint_ended', 'invoice_ready', 'health_slip', 'leave_conflict',
        'stale_update', 'raid_escalate', 'baseline_slip', 'change_pending', 'gate_failed'
      ))
    `);

    await q(`
      CREATE TABLE prj_baselines (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        name          text NOT NULL,
        is_current    boolean NOT NULL DEFAULT true,
        captured_by   uuid NOT NULL REFERENCES core_users(id),
        captured_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_baseline_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 120)
      )
    `);
    await q(`CREATE INDEX prj_baselines_project_idx ON prj_baselines (project_id, captured_at DESC)`);

    await q(`
      CREATE TABLE prj_baseline_tasks (
        id                uuid PRIMARY KEY,
        baseline_id       uuid NOT NULL REFERENCES prj_baselines(id) ON DELETE CASCADE,
        task_id           uuid NOT NULL REFERENCES prj_tasks(id),
        name              text NOT NULL,
        start_on          date,
        due_on            date,
        estimate_minutes  integer,
        progress          integer NOT NULL DEFAULT 0,
        CONSTRAINT prj_baseline_task_unique UNIQUE (baseline_id, task_id)
      )
    `);

    await q(`
      CREATE TABLE prj_change_requests (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        project_id        uuid NOT NULL REFERENCES prj_projects(id),
        kind              text NOT NULL,
        title             text NOT NULL,
        reason            text,
        proposed_start_on date,
        proposed_due_on   date,
        proposed_budget   numeric(14,2),
        status            text NOT NULL DEFAULT 'pending',
        requested_by      uuid NOT NULL REFERENCES core_users(id),
        decided_by        uuid REFERENCES core_users(id),
        decided_at        timestamptz,
        decision_note     text,
        applied_at        timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_change_kind_check CHECK (kind IN ('schedule', 'scope', 'budget', 'resource')),
        CONSTRAINT prj_change_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'applied')),
        CONSTRAINT prj_change_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_change_project_idx ON prj_change_requests (project_id, created_at DESC)`);

    await q(`
      CREATE TABLE prj_charters (
        project_id       uuid PRIMARY KEY REFERENCES prj_projects(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        purpose          text,
        in_scope         text,
        out_of_scope     text,
        success          text,
        sponsor_user_id  uuid REFERENCES core_users(id),
        updated_by       uuid REFERENCES core_users(id),
        updated_at       timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE prj_raci (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        workstream    text NOT NULL,
        user_id       uuid NOT NULL REFERENCES core_users(id),
        role          text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_raci_role_check CHECK (role IN ('R', 'A', 'C', 'I')),
        CONSTRAINT prj_raci_workstream_check CHECK (char_length(trim(workstream)) BETWEEN 1 AND 80),
        CONSTRAINT prj_raci_unique UNIQUE (project_id, workstream, user_id)
      )
    `);

    await q(`
      CREATE TABLE prj_stakeholders (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        name          text NOT NULL,
        user_id       uuid REFERENCES core_users(id),
        influence     text NOT NULL DEFAULT 'medium',
        interest      text NOT NULL DEFAULT 'medium',
        notes         text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_stakeholder_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
        CONSTRAINT prj_stakeholder_influence_check CHECK (influence IN ('low', 'medium', 'high')),
        CONSTRAINT prj_stakeholder_interest_check CHECK (interest IN ('low', 'medium', 'high'))
      )
    `);
    await q(`CREATE INDEX prj_stakeholders_project_idx ON prj_stakeholders (project_id)`);

    await q(`
      CREATE TABLE prj_meetings (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        title         text NOT NULL,
        held_on       date NOT NULL,
        notes         text,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_meeting_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);
    await q(`CREATE INDEX prj_meetings_project_idx ON prj_meetings (project_id, held_on DESC)`);

    await q(`
      CREATE TABLE prj_meeting_actions (
        id             uuid PRIMARY KEY,
        meeting_id     uuid NOT NULL REFERENCES prj_meetings(id) ON DELETE CASCADE,
        title          text NOT NULL,
        owner_user_id  uuid REFERENCES core_users(id),
        due_on         date,
        task_id        uuid REFERENCES prj_tasks(id),
        status         text NOT NULL DEFAULT 'open',
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_meeting_action_status_check CHECK (status IN ('open', 'done')),
        CONSTRAINT prj_meeting_action_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);

    await q(`
      CREATE TABLE prj_lessons (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        kind          text NOT NULL,
        title         text NOT NULL,
        detail        text,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_lesson_kind_check CHECK (kind IN ('worked', 'improve', 'avoid')),
        CONSTRAINT prj_lesson_title_check CHECK (char_length(trim(title)) BETWEEN 1 AND 180)
      )
    `);

    await q(`
      CREATE TABLE prj_stage_gates (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        name          text NOT NULL,
        status        text NOT NULL DEFAULT 'open',
        due_on        date,
        evidence      text,
        decided_by    uuid REFERENCES core_users(id),
        decided_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_gate_status_check CHECK (status IN ('open', 'passed', 'failed')),
        CONSTRAINT prj_gate_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 180)
      )
    `);

    for (const table of [
      'prj_baselines',
      'prj_baseline_tasks',
      'prj_change_requests',
      'prj_charters',
      'prj_raci',
      'prj_stakeholders',
      'prj_meetings',
      'prj_meeting_actions',
      'prj_lessons',
      'prj_stage_gates',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS prj_stage_gates`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_lessons`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_meeting_actions`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_meetings`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_stakeholders`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_raci`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_charters`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_change_requests`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_baseline_tasks`);
    await queryRunner.query(`DROP TABLE IF EXISTS prj_baselines`);
    await queryRunner.query(`ALTER TABLE prj_work_rules DROP COLUMN IF EXISTS stale_days`);
    await queryRunner.query(`ALTER TABLE prj_work_rules DROP COLUMN IF EXISTS escalate_raid`);
    await queryRunner.query(`ALTER TABLE prj_work_rules DROP COLUMN IF EXISTS stale_updates`);
    await queryRunner.query(`ALTER TABLE prj_tasks DROP COLUMN IF EXISTS milestone`);
  }
}
