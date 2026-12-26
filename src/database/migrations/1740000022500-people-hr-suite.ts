import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * HR suite: core HR (custom fields, personal details, profile change requests, bulk updates,
 * audit trail), lifecycle (welcome packs, buddies, exit interviews, final settlements, workflow
 * task links), growth (1:1s, recognition, skills, succession, auto-assignment), employee relations
 * (cases, letters), pay (loans, pay grades, travel) and planning (headcount budgets).
 * Additive only: new tables, and nullable / defaulted columns on existing ones.
 */
export class PeopleHrSuite1740000022500 implements MigrationInterface {
  name = 'PeopleHrSuite1740000022500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const audit = `
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now()`;

    // --- Core HR -------------------------------------------------------------------------------
    await q(`
      ALTER TABLE peo_employees
        ADD COLUMN IF NOT EXISTS custom_fields  jsonb NOT NULL DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS date_of_birth  date,
        ADD COLUMN IF NOT EXISTS gender         text,
        ADD COLUMN IF NOT EXISTS marital_status text,
        ADD COLUMN IF NOT EXISTS nationality    text,
        ADD COLUMN IF NOT EXISTS personal_email text
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_custom_field_defs (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        field_key    text NOT NULL,
        label        text NOT NULL,
        field_type   text NOT NULL,
        options      jsonb NOT NULL DEFAULT '[]',
        is_required  boolean NOT NULL DEFAULT false,
        help_text    text,
        position     integer NOT NULL DEFAULT 0,
        is_active    boolean NOT NULL DEFAULT true,
        created_by   uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_custom_field_defs_type_check CHECK (field_type IN ('text','textarea','number','date','select','boolean','url')),
        CONSTRAINT peo_custom_field_defs_key_uq UNIQUE (workspace_id, field_key)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_profile_change_requests (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id  uuid NOT NULL REFERENCES peo_employees(id),
        changes      jsonb NOT NULL,
        reason       text,
        status       text NOT NULL DEFAULT 'pending',
        requested_by uuid NOT NULL REFERENCES core_users(id),
        reviewed_by  uuid REFERENCES core_users(id),
        reviewed_at  timestamptz,
        review_note  text,${audit},
        CONSTRAINT peo_profile_change_status_check CHECK (status IN ('pending','approved','rejected','cancelled'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS peo_profile_change_ws_idx ON peo_profile_change_requests (workspace_id, status, created_at DESC)`);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_audit_events (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id   uuid REFERENCES peo_employees(id) ON DELETE SET NULL,
        actor_user_id uuid REFERENCES core_users(id),
        action        text NOT NULL,
        entity        text NOT NULL,
        entity_id     uuid,
        summary       text,
        changes       jsonb NOT NULL DEFAULT '{}',
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS peo_audit_events_emp_idx ON peo_audit_events (employee_id, created_at DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS peo_audit_events_ws_idx ON peo_audit_events (workspace_id, created_at DESC)`);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_bulk_actions (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        actor_user_id  uuid NOT NULL REFERENCES core_users(id),
        changes        jsonb NOT NULL,
        employee_ids   uuid[] NOT NULL,
        applied_count  integer NOT NULL DEFAULT 0,
        note           text,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);

    // --- Lifecycle -------------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS peo_welcome_packs (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id         uuid NOT NULL REFERENCES peo_employees(id),
        first_day_at        timestamptz,
        first_day_location  text,
        message             text,
        contact_employee_id uuid REFERENCES peo_employees(id),
        checklist           jsonb NOT NULL DEFAULT '[]',
        is_published        boolean NOT NULL DEFAULT false,
        created_by          uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_welcome_packs_employee_uq UNIQUE (employee_id)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_buddy_assignments (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id       uuid NOT NULL REFERENCES peo_employees(id),
        buddy_employee_id uuid NOT NULL REFERENCES peo_employees(id),
        starts_on         date NOT NULL,
        ends_on           date,
        status            text NOT NULL DEFAULT 'active',
        goals             text,
        created_by        uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_buddy_status_check CHECK (status IN ('active','completed','cancelled')),
        CONSTRAINT peo_buddy_distinct_check CHECK (employee_id <> buddy_employee_id)
      )
    `);
    await q(`
      CREATE UNIQUE INDEX IF NOT EXISTS peo_buddy_active_uq ON peo_buddy_assignments (employee_id) WHERE status = 'active'
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_buddy_checkins (
        id                 uuid PRIMARY KEY,
        assignment_id      uuid NOT NULL REFERENCES peo_buddy_assignments(id) ON DELETE CASCADE,
        author_employee_id uuid REFERENCES peo_employees(id),
        mood               smallint,
        notes              text NOT NULL,
        created_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_buddy_checkins_mood_check CHECK (mood IS NULL OR mood BETWEEN 1 AND 5)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_exit_interviews (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        workflow_id     uuid REFERENCES peo_workflows(id) ON DELETE SET NULL,
        status          text NOT NULL DEFAULT 'scheduled',
        scheduled_at    timestamptz,
        interviewer_id  uuid REFERENCES core_users(id),
        exit_type       text,
        primary_reason  text,
        reason_detail   text,
        would_rehire    boolean,
        would_recommend smallint,
        ratings         jsonb NOT NULL DEFAULT '{}',
        feedback        text,
        completed_at    timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_exit_interviews_status_check CHECK (status IN ('scheduled','completed','declined','cancelled')),
        CONSTRAINT peo_exit_interviews_type_check CHECK (exit_type IS NULL OR exit_type IN ('voluntary','involuntary','retirement','contract_end','other')),
        CONSTRAINT peo_exit_interviews_nps_check CHECK (would_recommend IS NULL OR would_recommend BETWEEN 0 AND 10)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS peo_exit_interviews_ws_idx ON peo_exit_interviews (workspace_id, status, created_at DESC)`);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_settlements (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id      uuid NOT NULL REFERENCES peo_employees(id),
        workflow_id      uuid REFERENCES peo_workflows(id) ON DELETE SET NULL,
        last_working_day date,
        status           text NOT NULL DEFAULT 'draft',
        currency         text NOT NULL DEFAULT 'USD',
        total_earnings   numeric(14,2) NOT NULL DEFAULT 0,
        total_deductions numeric(14,2) NOT NULL DEFAULT 0,
        net_amount       numeric(14,2) NOT NULL DEFAULT 0,
        notes            text,
        prepared_by      uuid NOT NULL REFERENCES core_users(id),
        submitted_at     timestamptz,
        approved_by      uuid REFERENCES core_users(id),
        approved_at      timestamptz,
        paid_at          timestamptz,
        review_note      text,${audit},
        CONSTRAINT peo_settlements_status_check CHECK (status IN ('draft','submitted','approved','paid','rejected','cancelled'))
      )
    `);
    await q(`
      CREATE UNIQUE INDEX IF NOT EXISTS peo_settlements_open_uq ON peo_settlements (employee_id)
        WHERE status NOT IN ('rejected','cancelled')
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_settlement_lines (
        id            uuid PRIMARY KEY,
        settlement_id uuid NOT NULL REFERENCES peo_settlements(id) ON DELETE CASCADE,
        kind          text NOT NULL,
        category      text NOT NULL,
        label         text NOT NULL,
        amount        numeric(14,2) NOT NULL,
        source        text NOT NULL DEFAULT 'manual',
        ref_id        uuid,
        position      integer NOT NULL DEFAULT 0,
        CONSTRAINT peo_settlement_lines_kind_check CHECK (kind IN ('earning','deduction')),
        CONSTRAINT peo_settlement_lines_amount_check CHECK (amount >= 0)
      )
    `);
    for (const table of ['peo_workflow_template_tasks', 'peo_workflow_tasks']) {
      await q(`
        ALTER TABLE ${table}
          ADD COLUMN IF NOT EXISTS link_kind text,
          ADD COLUMN IF NOT EXISTS link_id   uuid
      `);
    }

    // --- Growth ----------------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS peo_one_on_ones (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        manager_employee_id uuid NOT NULL REFERENCES peo_employees(id),
        employee_id         uuid NOT NULL REFERENCES peo_employees(id),
        scheduled_for       timestamptz NOT NULL,
        status              text NOT NULL DEFAULT 'scheduled',
        agenda              text,
        shared_notes        text,
        manager_notes       text,
        action_items        jsonb NOT NULL DEFAULT '[]',
        mood                smallint,
        completed_at        timestamptz,
        created_by          uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_one_on_ones_status_check CHECK (status IN ('scheduled','completed','cancelled')),
        CONSTRAINT peo_one_on_ones_mood_check CHECK (mood IS NULL OR mood BETWEEN 1 AND 5)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS peo_one_on_ones_pair_idx ON peo_one_on_ones (manager_employee_id, employee_id, scheduled_for DESC)`);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_recognitions (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        from_employee_id uuid NOT NULL REFERENCES peo_employees(id),
        to_employee_id   uuid NOT NULL REFERENCES peo_employees(id),
        badge            text NOT NULL,
        message          text NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT peo_recognitions_self_check CHECK (from_employee_id <> to_employee_id)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS peo_recognitions_ws_idx ON peo_recognitions (workspace_id, created_at DESC) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_recognition_cheers (
        recognition_id uuid NOT NULL REFERENCES peo_recognitions(id) ON DELETE CASCADE,
        employee_id    uuid NOT NULL REFERENCES peo_employees(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (recognition_id, employee_id)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_skills (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name         text NOT NULL,
        category     text,
        description  text,${audit}
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS peo_skills_name_uq ON peo_skills (workspace_id, lower(name))`);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_employee_skills (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id  uuid NOT NULL REFERENCES peo_employees(id),
        skill_id     uuid NOT NULL REFERENCES peo_skills(id) ON DELETE CASCADE,
        level        smallint NOT NULL,
        verified_by  uuid REFERENCES core_users(id),
        verified_at  timestamptz,${audit},
        CONSTRAINT peo_employee_skills_level_check CHECK (level BETWEEN 1 AND 5),
        CONSTRAINT peo_employee_skills_uq UNIQUE (employee_id, skill_id)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_skill_requirements (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        designation_id uuid NOT NULL REFERENCES cfg_options(id),
        skill_id       uuid NOT NULL REFERENCES peo_skills(id) ON DELETE CASCADE,
        required_level smallint NOT NULL,
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_skill_requirements_level_check CHECK (required_level BETWEEN 1 AND 5),
        CONSTRAINT peo_skill_requirements_uq UNIQUE (workspace_id, designation_id, skill_id)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_succession_plans (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        title                 text NOT NULL,
        designation_id        uuid REFERENCES cfg_options(id),
        incumbent_employee_id uuid REFERENCES peo_employees(id),
        criticality           text NOT NULL DEFAULT 'medium',
        vacancy_risk          text NOT NULL DEFAULT 'medium',
        notes                 text,
        status                text NOT NULL DEFAULT 'active',
        created_by            uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_succession_crit_check CHECK (criticality IN ('low','medium','high','critical')),
        CONSTRAINT peo_succession_risk_check CHECK (vacancy_risk IN ('low','medium','high')),
        CONSTRAINT peo_succession_status_check CHECK (status IN ('active','archived'))
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_succession_candidates (
        id          uuid PRIMARY KEY,
        plan_id     uuid NOT NULL REFERENCES peo_succession_plans(id) ON DELETE CASCADE,
        employee_id uuid NOT NULL REFERENCES peo_employees(id),
        readiness   text NOT NULL,
        notes       text,
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_succession_readiness_check CHECK (readiness IN ('ready_now','one_to_two_years','three_plus_years')),
        CONSTRAINT peo_succession_candidates_uq UNIQUE (plan_id, employee_id)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_assignment_rules (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        name           text NOT NULL,
        target_kind    text NOT NULL,
        target_id      uuid NOT NULL,
        audience       text NOT NULL DEFAULT 'all',
        audience_value text,
        due_days       integer NOT NULL DEFAULT 14,
        on_hire        boolean NOT NULL DEFAULT true,
        is_active      boolean NOT NULL DEFAULT true,
        last_run_at    timestamptz,
        created_by     uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_assignment_rules_kind_check CHECK (target_kind IN ('policy','course')),
        CONSTRAINT peo_assignment_rules_audience_check CHECK (audience IN ('all','department','designation','employment_type'))
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_policy_assignments (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        policy_id    uuid NOT NULL REFERENCES peo_policies(id) ON DELETE CASCADE,
        employee_id  uuid NOT NULL REFERENCES peo_employees(id),
        rule_id      uuid REFERENCES peo_assignment_rules(id) ON DELETE SET NULL,
        due_date     date,
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_policy_assignments_uq UNIQUE (policy_id, employee_id)
      )
    `);
    await q(`
      ALTER TABLE peo_learning_enrollments
        ADD COLUMN IF NOT EXISTS due_date date,
        ADD COLUMN IF NOT EXISTS rule_id  uuid REFERENCES peo_assignment_rules(id) ON DELETE SET NULL
    `);

    // --- Employee relations ------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS peo_cases (
        id                      uuid PRIMARY KEY,
        workspace_id            uuid NOT NULL REFERENCES core_workspaces(id),
        case_number             text NOT NULL,
        kind                    text NOT NULL,
        subject_employee_id     uuid REFERENCES peo_employees(id),
        reported_by_employee_id uuid REFERENCES peo_employees(id),
        title                   text NOT NULL,
        description             text NOT NULL,
        severity                text NOT NULL DEFAULT 'medium',
        status                  text NOT NULL DEFAULT 'open',
        is_anonymous            boolean NOT NULL DEFAULT false,
        assigned_to             uuid REFERENCES core_users(id),
        outcome                 text,
        action_taken            text,
        resolved_at             timestamptz,
        created_by              uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_cases_kind_check CHECK (kind IN ('grievance','disciplinary','investigation','performance_improvement')),
        CONSTRAINT peo_cases_severity_check CHECK (severity IN ('low','medium','high','critical')),
        CONSTRAINT peo_cases_status_check CHECK (status IN ('open','investigating','action_pending','resolved','closed')),
        CONSTRAINT peo_cases_action_check CHECK (action_taken IS NULL OR action_taken IN
          ('no_action','counselling','verbal_warning','written_warning','final_warning','suspension','termination','other')),
        CONSTRAINT peo_cases_number_uq UNIQUE (workspace_id, case_number)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_case_notes (
        id             uuid PRIMARY KEY,
        case_id        uuid NOT NULL REFERENCES peo_cases(id) ON DELETE CASCADE,
        author_user_id uuid NOT NULL REFERENCES core_users(id),
        body           text NOT NULL,
        is_internal    boolean NOT NULL DEFAULT true,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_letter_templates (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name         text NOT NULL,
        kind         text NOT NULL DEFAULT 'other',
        body         text NOT NULL,
        is_active    boolean NOT NULL DEFAULT true,
        created_by   uuid NOT NULL REFERENCES core_users(id),${audit}
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_letters (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id  uuid NOT NULL REFERENCES peo_employees(id),
        template_id  uuid REFERENCES peo_letter_templates(id) ON DELETE SET NULL,
        title        text NOT NULL,
        body         text NOT NULL,
        issued_by    uuid NOT NULL REFERENCES core_users(id),
        issued_at    timestamptz NOT NULL DEFAULT now(),
        revoked_at   timestamptz
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS peo_letters_emp_idx ON peo_letters (employee_id, issued_at DESC)`);
    await q(`ALTER TABLE peo_compliance_items ADD COLUMN IF NOT EXISTS source_document_id uuid REFERENCES peo_documents(id) ON DELETE SET NULL`);
    await q(`
      CREATE UNIQUE INDEX IF NOT EXISTS peo_compliance_source_doc_uq ON peo_compliance_items (source_document_id)
        WHERE source_document_id IS NOT NULL AND deleted_at IS NULL
    `);

    // --- Pay -----------------------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS peo_loans (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id       uuid NOT NULL REFERENCES peo_employees(id),
        kind              text NOT NULL DEFAULT 'loan',
        principal         numeric(14,2) NOT NULL,
        currency          text NOT NULL DEFAULT 'USD',
        interest_rate_pct numeric(6,3) NOT NULL DEFAULT 0,
        installments      integer NOT NULL,
        start_month       date NOT NULL,
        purpose           text NOT NULL,
        status            text NOT NULL DEFAULT 'pending',
        reviewed_by       uuid REFERENCES core_users(id),
        reviewed_at       timestamptz,
        review_note       text,
        closed_at         timestamptz,${audit},
        CONSTRAINT peo_loans_kind_check CHECK (kind IN ('loan','advance')),
        CONSTRAINT peo_loans_status_check CHECK (status IN ('pending','active','closed','rejected','cancelled')),
        CONSTRAINT peo_loans_amount_check CHECK (principal > 0 AND installments BETWEEN 1 AND 120 AND interest_rate_pct >= 0)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_loan_installments (
        id             uuid PRIMARY KEY,
        loan_id        uuid NOT NULL REFERENCES peo_loans(id) ON DELETE CASCADE,
        seq            integer NOT NULL,
        due_month      date NOT NULL,
        principal      numeric(14,2) NOT NULL,
        interest       numeric(14,2) NOT NULL,
        amount         numeric(14,2) NOT NULL,
        status         text NOT NULL DEFAULT 'due',
        paid_at        timestamptz,
        payroll_run_id uuid REFERENCES peo_payroll_runs(id) ON DELETE SET NULL,
        CONSTRAINT peo_loan_installments_status_check CHECK (status IN ('due','paid','waived')),
        CONSTRAINT peo_loan_installments_uq UNIQUE (loan_id, seq)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_pay_grades (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        code         text NOT NULL,
        name         text NOT NULL,
        currency     text NOT NULL DEFAULT 'USD',
        min_pay      numeric(14,2) NOT NULL,
        mid_pay      numeric(14,2) NOT NULL,
        max_pay      numeric(14,2) NOT NULL,
        notes        text,
        created_by   uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_pay_grades_range_check CHECK (min_pay <= mid_pay AND mid_pay <= max_pay AND min_pay >= 0),
        CONSTRAINT peo_pay_grades_code_uq UNIQUE (workspace_id, code)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_designation_grades (
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        designation_id uuid NOT NULL REFERENCES cfg_options(id),
        pay_grade_id   uuid NOT NULL REFERENCES peo_pay_grades(id) ON DELETE CASCADE,
        PRIMARY KEY (workspace_id, designation_id)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS peo_travel_requests (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id       uuid NOT NULL REFERENCES peo_employees(id),
        purpose           text NOT NULL,
        origin            text NOT NULL,
        destination       text NOT NULL,
        depart_on         date NOT NULL,
        return_on         date NOT NULL,
        travel_mode       text NOT NULL DEFAULT 'flight',
        estimated_cost    numeric(14,2) NOT NULL DEFAULT 0,
        advance_requested numeric(14,2) NOT NULL DEFAULT 0,
        currency          text NOT NULL DEFAULT 'USD',
        status            text NOT NULL DEFAULT 'pending',
        reviewed_by       uuid REFERENCES core_users(id),
        reviewed_at       timestamptz,
        review_note       text,
        expense_id        uuid REFERENCES peo_expenses(id) ON DELETE SET NULL,${audit},
        CONSTRAINT peo_travel_status_check CHECK (status IN ('pending','approved','rejected','cancelled','completed')),
        CONSTRAINT peo_travel_mode_check CHECK (travel_mode IN ('flight','train','bus','car','other')),
        CONSTRAINT peo_travel_dates_check CHECK (return_on >= depart_on)
      )
    `);

    // --- Planning --------------------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS peo_headcount_budgets (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        department_id    uuid REFERENCES cfg_options(id),
        fiscal_year      integer NOT NULL,
        budget_headcount integer NOT NULL,
        budget_cost      numeric(16,2) NOT NULL DEFAULT 0,
        currency         text NOT NULL DEFAULT 'USD',
        notes            text,
        created_by       uuid NOT NULL REFERENCES core_users(id),${audit},
        CONSTRAINT peo_headcount_budgets_check CHECK (budget_headcount >= 0 AND budget_cost >= 0)
      )
    `);
    await q(`
      CREATE UNIQUE INDEX IF NOT EXISTS peo_headcount_budgets_uq
        ON peo_headcount_budgets (workspace_id, coalesce(department_id, '00000000-0000-0000-0000-000000000000'::uuid), fiscal_year)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'peo_headcount_budgets',
      'peo_travel_requests',
      'peo_designation_grades',
      'peo_pay_grades',
      'peo_loan_installments',
      'peo_loans',
      'peo_letters',
      'peo_letter_templates',
      'peo_case_notes',
      'peo_cases',
      'peo_policy_assignments',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
    await q(`DROP INDEX IF EXISTS peo_compliance_source_doc_uq`);
    await q(`ALTER TABLE peo_compliance_items DROP COLUMN IF EXISTS source_document_id`);
    await q(`ALTER TABLE peo_learning_enrollments DROP COLUMN IF EXISTS rule_id, DROP COLUMN IF EXISTS due_date`);
    for (const table of [
      'peo_assignment_rules',
      'peo_succession_candidates',
      'peo_succession_plans',
      'peo_skill_requirements',
      'peo_employee_skills',
      'peo_skills',
      'peo_recognition_cheers',
      'peo_recognitions',
      'peo_one_on_ones',
      'peo_settlement_lines',
      'peo_settlements',
      'peo_exit_interviews',
      'peo_buddy_checkins',
      'peo_buddy_assignments',
      'peo_welcome_packs',
      'peo_bulk_actions',
      'peo_audit_events',
      'peo_profile_change_requests',
      'peo_custom_field_defs',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
    for (const table of ['peo_workflow_tasks', 'peo_workflow_template_tasks']) {
      await q(`ALTER TABLE ${table} DROP COLUMN IF EXISTS link_id, DROP COLUMN IF EXISTS link_kind`);
    }
    await q(`
      ALTER TABLE peo_employees
        DROP COLUMN IF EXISTS personal_email,
        DROP COLUMN IF EXISTS nationality,
        DROP COLUMN IF EXISTS marital_status,
        DROP COLUMN IF EXISTS gender,
        DROP COLUMN IF EXISTS date_of_birth,
        DROP COLUMN IF EXISTS custom_fields
    `);
  }
}
