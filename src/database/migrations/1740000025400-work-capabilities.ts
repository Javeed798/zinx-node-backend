import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkCapabilities1740000025400 implements MigrationInterface {
  name = 'WorkCapabilities1740000025400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE prj_labels (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        color         text NOT NULL DEFAULT '#64748b',
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT prj_labels_name_check CHECK (char_length(trim(name)) BETWEEN 1 AND 40)
      )
    `);
    await q(`CREATE UNIQUE INDEX prj_labels_name_idx ON prj_labels (workspace_id, lower(name)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE prj_task_assignees (
        task_id     uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        user_id     uuid NOT NULL REFERENCES core_users(id),
        assigned_by uuid REFERENCES core_users(id),
        created_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (task_id, user_id)
      )
    `);

    await q(`
      CREATE TABLE prj_task_labels (
        task_id  uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        label_id uuid NOT NULL REFERENCES prj_labels(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, label_id)
      )
    `);

    await q(`
      CREATE TABLE prj_task_watchers (
        task_id    uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        user_id    uuid NOT NULL REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (task_id, user_id)
      )
    `);

    await q(`
      CREATE TABLE prj_task_links (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        from_task_id uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        to_task_id   uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        kind         text NOT NULL,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_task_links_kind_check CHECK (kind IN ('related', 'blocks', 'blocked_by', 'duplicates')),
        CONSTRAINT prj_task_links_self_check CHECK (from_task_id <> to_task_id),
        CONSTRAINT prj_task_links_unique UNIQUE (from_task_id, to_task_id, kind)
      )
    `);

    await q(`ALTER TABLE prj_task_comments ADD COLUMN IF NOT EXISTS mention_user_ids uuid[] NOT NULL DEFAULT '{}'`);
    await q(`ALTER TABLE prj_task_comments ADD COLUMN IF NOT EXISTS edited_at timestamptz`);
    await q(`ALTER TABLE prj_task_comments ADD COLUMN IF NOT EXISTS deleted_at timestamptz`);

    await q(`
      CREATE TABLE prj_task_templates (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid REFERENCES prj_projects(id),
        name          text NOT NULL,
        description   text,
        task_type_id  uuid REFERENCES cfg_options(id),
        priority_id   uuid REFERENCES cfg_options(id),
        estimate_minutes integer,
        checklist     jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);

    await q(`
      CREATE TABLE prj_task_recurrences (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        source_task_id uuid REFERENCES prj_tasks(id),
        name          text NOT NULL,
        description   text,
        cadence       text NOT NULL,
        interval_n    integer NOT NULL DEFAULT 1,
        next_on       date NOT NULL,
        assignee_id   uuid REFERENCES core_users(id),
        task_type_id  uuid NOT NULL REFERENCES cfg_options(id),
        priority_id   uuid NOT NULL REFERENCES cfg_options(id),
        status_id     uuid NOT NULL REFERENCES cfg_options(id),
        active        boolean NOT NULL DEFAULT true,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_task_recurrences_cadence_check CHECK (cadence IN ('daily', 'weekly', 'monthly')),
        CONSTRAINT prj_task_recurrences_interval_check CHECK (interval_n BETWEEN 1 AND 30)
      )
    `);

    await q(`
      CREATE TABLE prj_releases (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        project_id   uuid REFERENCES prj_projects(id),
        name         text NOT NULL,
        version      text,
        status       text NOT NULL DEFAULT 'planned',
        target_on    date,
        notes        text,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        deleted_at   timestamptz,
        CONSTRAINT prj_releases_status_check CHECK (status IN ('planned', 'in_progress', 'shipped', 'cancelled'))
      )
    `);

    await q(`
      CREATE TABLE prj_release_tasks (
        release_id uuid NOT NULL REFERENCES prj_releases(id) ON DELETE CASCADE,
        task_id    uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (release_id, task_id)
      )
    `);

    await q(`
      CREATE TABLE prj_sprint_snapshots (
        id               uuid PRIMARY KEY,
        sprint_id        uuid NOT NULL REFERENCES prj_sprints(id) ON DELETE CASCADE,
        captured_on      date NOT NULL,
        remaining_points integer NOT NULL DEFAULT 0,
        completed_points integer NOT NULL DEFAULT 0,
        remaining_tasks  integer NOT NULL DEFAULT 0,
        CONSTRAINT prj_sprint_snapshots_unique UNIQUE (sprint_id, captured_on)
      )
    `);

    await q(`
      CREATE TABLE prj_saved_views (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        user_id      uuid NOT NULL REFERENCES core_users(id),
        name         text NOT NULL,
        surface      text NOT NULL,
        filters      jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_saved_views_surface_check CHECK (surface IN ('tasks', 'board', 'backlog'))
      )
    `);

    await q(`
      CREATE TABLE prj_intake_forms (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        project_id   uuid NOT NULL REFERENCES prj_projects(id),
        name         text NOT NULL,
        token        text NOT NULL,
        instructions text,
        task_type_id uuid NOT NULL REFERENCES cfg_options(id),
        priority_id  uuid NOT NULL REFERENCES cfg_options(id),
        status_id    uuid NOT NULL REFERENCES cfg_options(id),
        active       boolean NOT NULL DEFAULT true,
        created_by   uuid NOT NULL REFERENCES core_users(id),
        created_at   timestamptz NOT NULL DEFAULT now(),
        deleted_at   timestamptz,
        CONSTRAINT prj_intake_forms_token_unique UNIQUE (token)
      )
    `);

    await q(`
      CREATE TABLE prj_intake_submissions (
        id           uuid PRIMARY KEY,
        form_id      uuid NOT NULL REFERENCES prj_intake_forms(id) ON DELETE CASCADE,
        task_id      uuid REFERENCES prj_tasks(id),
        submitter_name text,
        submitter_email text,
        title        text NOT NULL,
        body         text,
        created_at   timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE prj_task_git_links (
        id         uuid PRIMARY KEY,
        task_id    uuid NOT NULL REFERENCES prj_tasks(id) ON DELETE CASCADE,
        provider   text NOT NULL,
        url        text NOT NULL,
        title      text,
        status     text,
        created_by uuid NOT NULL REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT prj_task_git_links_provider_check CHECK (provider IN ('github', 'gitlab', 'bitbucket', 'other'))
      )
    `);

    await q(`
      INSERT INTO prj_task_assignees (task_id, user_id, assigned_by)
      SELECT id, assignee_id, assigned_by
        FROM prj_tasks
       WHERE assignee_id IS NOT NULL AND deleted_at IS NULL
      ON CONFLICT DO NOTHING
    `);

    for (const table of [
      'prj_labels',
      'prj_task_assignees',
      'prj_task_labels',
      'prj_task_watchers',
      'prj_task_links',
      'prj_task_templates',
      'prj_task_recurrences',
      'prj_releases',
      'prj_release_tasks',
      'prj_sprint_snapshots',
      'prj_saved_views',
      'prj_intake_forms',
      'prj_intake_submissions',
      'prj_task_git_links',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS prj_task_git_links`);
    await q(`DROP TABLE IF EXISTS prj_intake_submissions`);
    await q(`DROP TABLE IF EXISTS prj_intake_forms`);
    await q(`DROP TABLE IF EXISTS prj_saved_views`);
    await q(`DROP TABLE IF EXISTS prj_sprint_snapshots`);
    await q(`DROP TABLE IF EXISTS prj_release_tasks`);
    await q(`DROP TABLE IF EXISTS prj_releases`);
    await q(`DROP TABLE IF EXISTS prj_task_recurrences`);
    await q(`DROP TABLE IF EXISTS prj_task_templates`);
    await q(`ALTER TABLE prj_task_comments DROP COLUMN IF EXISTS mention_user_ids`);
    await q(`ALTER TABLE prj_task_comments DROP COLUMN IF EXISTS edited_at`);
    await q(`ALTER TABLE prj_task_comments DROP COLUMN IF EXISTS deleted_at`);
    await q(`DROP TABLE IF EXISTS prj_task_links`);
    await q(`DROP TABLE IF EXISTS prj_task_watchers`);
    await q(`DROP TABLE IF EXISTS prj_task_labels`);
    await q(`DROP TABLE IF EXISTS prj_task_assignees`);
    await q(`DROP TABLE IF EXISTS prj_labels`);
  }
}
