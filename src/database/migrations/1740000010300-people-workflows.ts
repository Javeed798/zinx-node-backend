import type { MigrationInterface, QueryRunner } from 'typeorm';

const TASK_TYPES = [
  // onboarding
  'document_upload',
  'form_completion',
  'training',
  'meeting',
  'system_access',
  'policy_acknowledgment',
  'banking_information',
  'tax_forms',
  // offboarding
  'equipment_return',
  'access_revocation',
  'knowledge_transfer',
  'exit_interview',
  'document_signing',
  'final_payment',
  'benefits_termination',
  'data_handover',
  'project_handover',
  'team_notification',
  // both
  'other',
];

const quoted = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');

/**
 * People workflows: one engine for onboarding and offboarding.
 * Templates -> instances (peo_workflows) -> typed tasks with `data jsonb`,
 * plus employee/company documents with versions.
 */
export class PeopleWorkflows1740000010300 implements MigrationInterface {
  name = 'PeopleWorkflows1740000010300';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE peo_workflow_templates (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        kind             text NOT NULL,
        name             text NOT NULL,
        description      text,
        is_default       boolean NOT NULL DEFAULT false,
        is_active        boolean NOT NULL DEFAULT true,
        auto_assign      boolean NOT NULL DEFAULT false,
        due_days         integer NOT NULL DEFAULT 30,
        target_role      text,
        separation_type  text,
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT peo_workflow_templates_kind_check CHECK (kind IN ('onboarding', 'offboarding')),
        CONSTRAINT peo_workflow_templates_due_check CHECK (due_days BETWEEN 1 AND 730),
        CONSTRAINT peo_workflow_templates_sep_check CHECK (
          separation_type IS NULL OR separation_type IN
            ('voluntary', 'involuntary', 'retirement', 'contract_end', 'layoff', 'termination'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_workflow_templates_name_idx
        ON peo_workflow_templates (workspace_id, kind, lower(name))
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX peo_workflow_templates_list_idx
        ON peo_workflow_templates (workspace_id, kind, is_active)
        WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE peo_workflow_template_tasks (
        id                 uuid PRIMARY KEY,
        template_id        uuid NOT NULL REFERENCES peo_workflow_templates(id) ON DELETE CASCADE,
        position           integer NOT NULL,
        name               text NOT NULL,
        description        text,
        task_type          text NOT NULL,
        is_required        boolean NOT NULL DEFAULT true,
        assignee_role      text NOT NULL DEFAULT 'employee',
        due_anchor         text NOT NULL DEFAULT 'start',
        due_offset_days    integer,
        requires_review    boolean NOT NULL DEFAULT true,
        depends_on_position integer,
        estimated_minutes  integer,
        instructions       text,
        external_url       text,
        form_fields        jsonb,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_workflow_template_tasks_type_check CHECK (task_type IN (${quoted(TASK_TYPES)})),
        CONSTRAINT peo_workflow_template_tasks_role_check
          CHECK (assignee_role IN ('employee', 'manager', 'hr', 'it', 'finance')),
        CONSTRAINT peo_workflow_template_tasks_anchor_check
          CHECK (due_anchor IN ('start', 'join_date', 'last_working_day')),
        CONSTRAINT peo_workflow_template_tasks_dep_check
          CHECK (depends_on_position IS NULL OR depends_on_position < position),
        CONSTRAINT peo_workflow_template_tasks_position_key UNIQUE (template_id, position)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE peo_workflows (
        id                 uuid PRIMARY KEY,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id        uuid NOT NULL REFERENCES peo_employees(id),
        template_id        uuid REFERENCES peo_workflow_templates(id),
        template_name      text NOT NULL,
        kind               text NOT NULL,
        status             text NOT NULL DEFAULT 'pending',
        start_date         date NOT NULL,
        due_date           date NOT NULL,
        completed_at       timestamptz,
        separation_type    text,
        separation_reason  text,
        last_working_day   date,
        total_tasks        integer NOT NULL DEFAULT 0,
        done_tasks         integer NOT NULL DEFAULT 0,
        progress           integer NOT NULL DEFAULT 0,
        notes              text,
        started_by         uuid NOT NULL REFERENCES core_users(id),
        completed_by       uuid REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        deleted_at         timestamptz,
        CONSTRAINT peo_workflows_kind_check CHECK (kind IN ('onboarding', 'offboarding')),
        CONSTRAINT peo_workflows_status_check
          CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled', 'overdue')),
        CONSTRAINT peo_workflows_progress_check CHECK (progress BETWEEN 0 AND 100),
        CONSTRAINT peo_workflows_sep_check CHECK (
          separation_type IS NULL OR separation_type IN
            ('voluntary', 'involuntary', 'retirement', 'contract_end', 'layoff', 'termination'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_workflows_active_idx
        ON peo_workflows (employee_id, kind)
        WHERE status IN ('pending', 'in_progress', 'overdue') AND deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX peo_workflows_list_idx
        ON peo_workflows (workspace_id, kind, status, created_at DESC)
        WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`CREATE INDEX peo_workflows_employee_idx ON peo_workflows (employee_id) WHERE deleted_at IS NULL`);

    await queryRunner.query(`
      CREATE TABLE peo_workflow_tasks (
        id                    uuid PRIMARY KEY,
        workflow_id           uuid NOT NULL REFERENCES peo_workflows(id) ON DELETE CASCADE,
        template_task_id      uuid REFERENCES peo_workflow_template_tasks(id) ON DELETE SET NULL,
        position              integer NOT NULL,
        name                  text NOT NULL,
        description           text,
        task_type             text NOT NULL,
        is_required           boolean NOT NULL DEFAULT true,
        assignee_role         text NOT NULL DEFAULT 'employee',
        assignee_employee_id  uuid REFERENCES peo_employees(id),
        requires_review       boolean NOT NULL DEFAULT true,
        status                text NOT NULL DEFAULT 'pending',
        due_date              date,
        estimated_minutes     integer,
        instructions          text,
        external_url          text,
        form_fields           jsonb,
        depends_on_task_id    uuid REFERENCES peo_workflow_tasks(id) ON DELETE SET NULL,
        data                  jsonb,
        submission_notes      text,
        reviewer_notes        text,
        reviewed_by           uuid REFERENCES core_users(id),
        reviewed_at           timestamptz,
        started_at            timestamptz,
        submitted_at          timestamptz,
        completed_at          timestamptz,
        last_reminded_at      timestamptz,
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_workflow_tasks_type_check CHECK (task_type IN (${quoted(TASK_TYPES)})),
        CONSTRAINT peo_workflow_tasks_role_check
          CHECK (assignee_role IN ('employee', 'manager', 'hr', 'it', 'finance')),
        CONSTRAINT peo_workflow_tasks_status_check CHECK (status IN
          ('pending', 'in_progress', 'submitted', 'verified', 'rejected', 'completed', 'skipped')),
        CONSTRAINT peo_workflow_tasks_position_key UNIQUE (workflow_id, position)
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_workflow_tasks_workflow_idx ON peo_workflow_tasks (workflow_id, position)`);
    await queryRunner.query(`CREATE INDEX peo_workflow_tasks_assignee_idx ON peo_workflow_tasks (assignee_employee_id) WHERE assignee_employee_id IS NOT NULL`);
    await queryRunner.query(`CREATE INDEX peo_workflow_tasks_status_idx ON peo_workflow_tasks (status, due_date)`);

    await queryRunner.query(`
      CREATE TABLE peo_workflow_task_comments (
        id          uuid PRIMARY KEY,
        task_id     uuid NOT NULL REFERENCES peo_workflow_tasks(id) ON DELETE CASCADE,
        author_id   uuid NOT NULL REFERENCES core_users(id),
        body        text NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_workflow_task_comments_task_idx ON peo_workflow_task_comments (task_id, created_at)`);

    await queryRunner.query(`
      CREATE TABLE peo_documents (
        id                 uuid PRIMARY KEY,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id        uuid REFERENCES peo_employees(id),
        workflow_id        uuid REFERENCES peo_workflows(id) ON DELETE SET NULL,
        workflow_task_id   uuid REFERENCES peo_workflow_tasks(id) ON DELETE SET NULL,
        name               text NOT NULL,
        category           text NOT NULL DEFAULT 'other',
        description        text,
        is_required        boolean NOT NULL DEFAULT false,
        status             text NOT NULL DEFAULT 'pending',
        current_version    integer NOT NULL DEFAULT 0,
        file_name          text,
        mime_type          text,
        size_bytes         integer,
        storage_key        text,
        expires_at         date,
        uploaded_by        uuid REFERENCES core_users(id),
        uploaded_at        timestamptz,
        verified_by        uuid REFERENCES core_users(id),
        verified_at        timestamptz,
        verification_notes text,
        rejection_reason   text,
        created_by         uuid NOT NULL REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        deleted_at         timestamptz,
        CONSTRAINT peo_documents_category_check CHECK (category IN (
          'identification', 'work_authorization', 'tax', 'banking', 'emergency_contact',
          'medical', 'contract', 'policy', 'offboarding', 'company', 'other')),
        CONSTRAINT peo_documents_status_check
          CHECK (status IN ('pending', 'uploaded', 'verified', 'rejected', 'expired'))
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_documents_employee_idx ON peo_documents (workspace_id, employee_id) WHERE deleted_at IS NULL`);
    await queryRunner.query(`CREATE INDEX peo_documents_workflow_idx ON peo_documents (workflow_id) WHERE deleted_at IS NULL`);
    await queryRunner.query(`CREATE INDEX peo_documents_task_idx ON peo_documents (workflow_task_id) WHERE deleted_at IS NULL`);

    await queryRunner.query(`
      CREATE TABLE peo_document_versions (
        id             uuid PRIMARY KEY,
        document_id    uuid NOT NULL REFERENCES peo_documents(id) ON DELETE CASCADE,
        version_number integer NOT NULL,
        file_name      text NOT NULL,
        mime_type      text NOT NULL,
        size_bytes     integer NOT NULL,
        storage_key    text NOT NULL,
        notes          text,
        uploaded_by    uuid NOT NULL REFERENCES core_users(id),
        uploaded_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_document_versions_key UNIQUE (document_id, version_number)
      )
    `);

    for (const table of [
      'peo_workflow_templates',
      'peo_workflow_template_tasks',
      'peo_workflows',
      'peo_workflow_tasks',
      'peo_workflow_task_comments',
      'peo_documents',
      'peo_document_versions',
    ]) {
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS peo_document_versions`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_documents`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_workflow_task_comments`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_workflow_tasks`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_workflows`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_workflow_template_tasks`);
    await queryRunner.query(`DROP TABLE IF EXISTS peo_workflow_templates`);
  }
}
