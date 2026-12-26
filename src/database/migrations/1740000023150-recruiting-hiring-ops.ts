import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hiring operations on top of the recruiting platform (all additive):
 * - `ats_room_guest_links`: named, expiring, revocable links for external panelists / stakeholders.
 * - `ats_interview_kits` (+ `ats_interviews.kit_id`, `kit_progress`): structured interview guides.
 * - `ats_debriefs`, `ats_debrief_votes`: the panel's decision on an application.
 * - `ats_automation_rules`, `ats_automation_runs`, `ats_automation_cursor`: stage-entry automations.
 * - `ats_recruit_tasks`: recruiter follow-ups.
 * - `ats_job_templates`: reusable job definitions.
 */
export class RecruitingHiringOps1740000023150 implements MigrationInterface {
  name = 'RecruitingHiringOps1740000023150';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_room_guest_links (
        id                     uuid PRIMARY KEY,
        workspace_id           uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        interview_id           uuid NOT NULL REFERENCES ats_interviews(id) ON DELETE CASCADE,
        name                   text NOT NULL,
        email                  text,
        role                   text NOT NULL DEFAULT 'interviewer',
        token_hash             text NOT NULL,
        expires_at             timestamptz NOT NULL,
        revoked_at             timestamptz,
        created_by             uuid NOT NULL REFERENCES core_users(id),
        created_at             timestamptz NOT NULL DEFAULT now(),
        last_joined_at         timestamptz,
        join_count             integer NOT NULL DEFAULT 0,
        feedback               jsonb,
        recommendation         text,
        feedback_submitted_at  timestamptz,
        CONSTRAINT ats_room_guest_role_check CHECK (role IN ('interviewer','observer')),
        CONSTRAINT ats_room_guest_rec_check CHECK (recommendation IS NULL OR recommendation IN ('strong_hire','hire','hold','reject'))
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_room_guest_token_idx ON ats_room_guest_links (token_hash)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_room_guest_interview_idx ON ats_room_guest_links (interview_id, created_at DESC)`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_interview_kits (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        name              text NOT NULL,
        description       text,
        interview_type    text NOT NULL DEFAULT 'technical',
        duration_minutes  integer NOT NULL DEFAULT 60,
        questions         jsonb NOT NULL DEFAULT '[]'::jsonb,
        criteria          jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_active         boolean NOT NULL DEFAULT true,
        created_by        uuid NOT NULL REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT ats_interview_kits_duration_check CHECK (duration_minutes BETWEEN 5 AND 480)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_interview_kits_ws_idx ON ats_interview_kits (workspace_id) WHERE deleted_at IS NULL`);
    await q(`
      ALTER TABLE ats_interviews
        ADD COLUMN IF NOT EXISTS kit_id       uuid REFERENCES ats_interview_kits(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS kit_progress jsonb NOT NULL DEFAULT '{}'::jsonb
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_debriefs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        application_id  uuid NOT NULL REFERENCES ats_applications(id) ON DELETE CASCADE,
        status          text NOT NULL DEFAULT 'open',
        scheduled_at    timestamptz,
        agenda          text,
        decision        text,
        decision_note   text,
        decided_by      uuid REFERENCES core_users(id),
        decided_at      timestamptz,
        opened_by       uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_debriefs_status_check CHECK (status IN ('open','decided')),
        CONSTRAINT ats_debriefs_decision_check CHECK (decision IS NULL OR decision IN ('advance','hire','hold','reject'))
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_debriefs_application_idx ON ats_debriefs (application_id)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_debrief_votes (
        debrief_id  uuid NOT NULL REFERENCES ats_debriefs(id) ON DELETE CASCADE,
        user_id     uuid NOT NULL REFERENCES core_users(id),
        vote        text NOT NULL,
        note        text,
        updated_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (debrief_id, user_id),
        CONSTRAINT ats_debrief_votes_vote_check CHECK (vote IN ('strong_yes','yes','no','strong_no'))
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_automation_rules (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        name              text NOT NULL,
        is_active         boolean NOT NULL DEFAULT true,
        job_id            uuid REFERENCES ats_jobs(id) ON DELETE CASCADE,
        stage_category    text,
        stage_key         text,
        action            text NOT NULL,
        config            jsonb NOT NULL DEFAULT '{}'::jsonb,
        delay_minutes     integer NOT NULL DEFAULT 0,
        only_if_in_stage  boolean NOT NULL DEFAULT true,
        run_count         integer NOT NULL DEFAULT 0,
        last_run_at       timestamptz,
        created_by        uuid NOT NULL REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        deleted_at        timestamptz,
        CONSTRAINT ats_automation_rules_action_check CHECK (action IN
          ('send_assessment','send_scheduling_link','add_to_pool','create_task','notify_team','tag_candidate')),
        CONSTRAINT ats_automation_rules_trigger_check CHECK (stage_category IS NOT NULL OR stage_key IS NOT NULL),
        CONSTRAINT ats_automation_rules_delay_check CHECK (delay_minutes BETWEEN 0 AND 43200)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_automation_rules_ws_idx ON ats_automation_rules (workspace_id) WHERE deleted_at IS NULL AND is_active`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_automation_runs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        rule_id         uuid NOT NULL REFERENCES ats_automation_rules(id) ON DELETE CASCADE,
        event_id        uuid NOT NULL,
        application_id  uuid NOT NULL REFERENCES ats_applications(id) ON DELETE CASCADE,
        stage_id        uuid NOT NULL,
        due_at          timestamptz NOT NULL,
        status          text NOT NULL DEFAULT 'pending',
        attempts        integer NOT NULL DEFAULT 0,
        result          jsonb,
        error           text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        finished_at     timestamptz,
        CONSTRAINT ats_automation_runs_status_check CHECK (status IN ('pending','running','done','skipped','failed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_automation_runs_once_idx ON ats_automation_runs (rule_id, event_id)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_automation_runs_due_idx ON ats_automation_runs (due_at) WHERE status = 'pending'`);
    await q(`CREATE INDEX IF NOT EXISTS ats_automation_runs_rule_idx ON ats_automation_runs (rule_id, created_at DESC)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_automation_cursor (
        name             text PRIMARY KEY,
        last_created_at  timestamptz NOT NULL
      )
    `);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_recruit_tasks (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        application_id  uuid REFERENCES ats_applications(id) ON DELETE CASCADE,
        candidate_id    uuid REFERENCES ats_candidates(id) ON DELETE CASCADE,
        title           text NOT NULL,
        notes           text,
        due_at          timestamptz,
        priority        text NOT NULL DEFAULT 'normal',
        assignee_id     uuid NOT NULL REFERENCES core_users(id),
        status          text NOT NULL DEFAULT 'open',
        source          text NOT NULL DEFAULT 'manual',
        rule_id         uuid REFERENCES ats_automation_rules(id) ON DELETE SET NULL,
        created_by      uuid REFERENCES core_users(id),
        completed_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_recruit_tasks_status_check CHECK (status IN ('open','done','cancelled')),
        CONSTRAINT ats_recruit_tasks_priority_check CHECK (priority IN ('low','normal','high')),
        CONSTRAINT ats_recruit_tasks_source_check CHECK (source IN ('manual','automation'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_recruit_tasks_assignee_idx ON ats_recruit_tasks (workspace_id, assignee_id, status, due_at)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_recruit_tasks_application_idx ON ats_recruit_tasks (application_id) WHERE application_id IS NOT NULL`);

    await q(`
      CREATE TABLE IF NOT EXISTS ats_job_templates (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        name          text NOT NULL,
        description   text,
        payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
        use_count     integer NOT NULL DEFAULT 0,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_job_templates_ws_idx ON ats_job_templates (workspace_id) WHERE deleted_at IS NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS ats_job_templates`);
    await q(`DROP TABLE IF EXISTS ats_recruit_tasks`);
    await q(`DROP TABLE IF EXISTS ats_automation_cursor`);
    await q(`DROP TABLE IF EXISTS ats_automation_runs`);
    await q(`DROP TABLE IF EXISTS ats_automation_rules`);
    await q(`DROP TABLE IF EXISTS ats_debrief_votes`);
    await q(`DROP TABLE IF EXISTS ats_debriefs`);
    await q(`ALTER TABLE ats_interviews DROP COLUMN IF EXISTS kit_progress, DROP COLUMN IF EXISTS kit_id`);
    await q(`DROP TABLE IF EXISTS ats_interview_kits`);
    await q(`DROP TABLE IF EXISTS ats_room_guest_links`);
  }
}
