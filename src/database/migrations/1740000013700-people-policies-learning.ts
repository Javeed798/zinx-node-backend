import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PeoplePoliciesLearning1740000013700 implements MigrationInterface {
  name = 'PeoplePoliciesLearning1740000013700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE peo_policies (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        title           text NOT NULL,
        category        text NOT NULL DEFAULT 'handbook',
        summary         text,
        body            text,
        status          text NOT NULL DEFAULT 'draft',
        effective_date  date,
        owner_id        uuid REFERENCES peo_employees(id),
        requires_ack    boolean NOT NULL DEFAULT true,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_policies_category_check CHECK (
          category IN ('handbook','code_of_conduct','leave','security','it','other')
        ),
        CONSTRAINT peo_policies_status_check CHECK (status IN ('draft','published','archived'))
      )
    `);

    await q(`
      CREATE INDEX peo_policies_workspace_idx
        ON peo_policies (workspace_id)
        WHERE deleted_at IS NULL
    `);

    await q(`
      CREATE TABLE peo_policy_acknowledgements (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        policy_id        uuid NOT NULL REFERENCES peo_policies(id) ON DELETE CASCADE,
        employee_id      uuid NOT NULL REFERENCES peo_employees(id),
        acknowledged_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_policy_acknowledgements_unique UNIQUE (policy_id, employee_id)
      )
    `);

    await q(`
      CREATE INDEX peo_policy_acknowledgements_employee_idx
        ON peo_policy_acknowledgements (workspace_id, employee_id)
    `);

    await q(`
      CREATE TABLE peo_learning_courses (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        title           text NOT NULL,
        category        text NOT NULL DEFAULT 'skills',
        description     text,
        status          text NOT NULL DEFAULT 'draft',
        duration_hours  integer,
        owner_id        uuid REFERENCES peo_employees(id),
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_learning_courses_category_check CHECK (
          category IN ('onboarding','compliance','skills','leadership','other')
        ),
        CONSTRAINT peo_learning_courses_status_check CHECK (status IN ('draft','open','archived'))
      )
    `);

    await q(`
      CREATE INDEX peo_learning_courses_workspace_idx
        ON peo_learning_courses (workspace_id)
        WHERE deleted_at IS NULL
    `);

    await q(`
      CREATE TABLE peo_learning_enrollments (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        course_id     uuid NOT NULL REFERENCES peo_learning_courses(id) ON DELETE CASCADE,
        employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        status        text NOT NULL DEFAULT 'enrolled',
        enrolled_at   timestamptz NOT NULL DEFAULT now(),
        completed_at  timestamptz,
        CONSTRAINT peo_learning_enrollments_unique UNIQUE (course_id, employee_id),
        CONSTRAINT peo_learning_enrollments_status_check CHECK (
          status IN ('enrolled','in_progress','completed')
        )
      )
    `);

    await q(`
      CREATE INDEX peo_learning_enrollments_employee_idx
        ON peo_learning_enrollments (workspace_id, employee_id)
    `);

    await q(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        peo_policies,
        peo_policy_acknowledgements,
        peo_learning_courses,
        peo_learning_enrollments
      TO zinx_app
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS peo_learning_enrollments`);
    await q(`DROP TABLE IF EXISTS peo_learning_courses`);
    await q(`DROP TABLE IF EXISTS peo_policy_acknowledgements`);
    await q(`DROP TABLE IF EXISTS peo_policies`);
  }
}
