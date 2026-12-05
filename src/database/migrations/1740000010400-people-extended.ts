import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Lifecycle, recruitment, performance, payroll, and ops modules for People nav placeholders. */
export class PeopleExtended1740000010400 implements MigrationInterface {
  name = 'PeopleExtended1740000010400';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE peo_transfers (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        from_department_id uuid REFERENCES cfg_options(id),
        to_department_id   uuid NOT NULL REFERENCES cfg_options(id),
        from_location_id   uuid REFERENCES peo_locations(id),
        to_location_id     uuid REFERENCES peo_locations(id),
        effective_date  date NOT NULL,
        reason          text NOT NULL,
        status          text NOT NULL DEFAULT 'draft',
        requested_by    uuid NOT NULL REFERENCES core_users(id),
        reviewed_by     uuid REFERENCES core_users(id),
        review_note     text,
        reviewed_at     timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_transfers_status_check CHECK (status IN ('draft','pending','approved','rejected','completed','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_promotions (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id           uuid NOT NULL REFERENCES peo_employees(id),
        from_designation_id   uuid REFERENCES cfg_options(id),
        to_designation_id     uuid NOT NULL REFERENCES cfg_options(id),
        effective_date        date NOT NULL,
        pay_change_pct        numeric(6,2),
        justification         text NOT NULL,
        status                text NOT NULL DEFAULT 'draft',
        requested_by          uuid NOT NULL REFERENCES core_users(id),
        reviewed_by           uuid REFERENCES core_users(id),
        review_note           text,
        reviewed_at           timestamptz,
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        deleted_at            timestamptz,
        CONSTRAINT peo_promotions_status_check CHECK (status IN ('draft','pending','approved','rejected','completed','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_probations (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        start_date      date NOT NULL,
        end_date        date NOT NULL,
        review_date     date,
        mentor_id       uuid REFERENCES peo_employees(id),
        status          text NOT NULL DEFAULT 'active',
        outcome         text,
        extension_days  integer NOT NULL DEFAULT 0,
        notes           text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_probations_status_check CHECK (status IN ('active','extended','completed','failed','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_job_postings (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        title           text NOT NULL,
        department_id   uuid REFERENCES cfg_options(id),
        location_text   text,
        employment_type text NOT NULL DEFAULT 'full_time',
        status          text NOT NULL DEFAULT 'draft',
        description     text NOT NULL DEFAULT '',
        requirements    text,
        salary_min      numeric(12,2),
        salary_max      numeric(12,2),
        currency        text NOT NULL DEFAULT 'USD',
        openings        integer NOT NULL DEFAULT 1,
        published_at    timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_jobs_status_check CHECK (status IN ('draft','open','paused','closed')),
        CONSTRAINT peo_jobs_openings_check CHECK (openings BETWEEN 0 AND 999)
      )
    `);

    await q(`
      CREATE TABLE peo_candidates (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        job_id          uuid REFERENCES peo_job_postings(id),
        full_name       text NOT NULL,
        email           text NOT NULL,
        phone           text,
        source          text NOT NULL DEFAULT 'direct',
        stage           text NOT NULL DEFAULT 'applied',
        status          text NOT NULL DEFAULT 'active',
        owner_id        uuid REFERENCES core_users(id),
        resume_summary  text,
        applied_at      timestamptz NOT NULL DEFAULT now(),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_candidates_stage_check CHECK (stage IN ('applied','screening','interview','offer','hired','rejected')),
        CONSTRAINT peo_candidates_status_check CHECK (status IN ('active','archived'))
      )
    `);

    await q(`
      CREATE TABLE peo_interviews (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        candidate_id    uuid NOT NULL REFERENCES peo_candidates(id),
        job_id          uuid REFERENCES peo_job_postings(id),
        scheduled_at    timestamptz NOT NULL,
        duration_minutes integer NOT NULL DEFAULT 60,
        mode            text NOT NULL DEFAULT 'video',
        location_or_link text,
        interviewer_ids uuid[] NOT NULL DEFAULT '{}',
        status          text NOT NULL DEFAULT 'scheduled',
        rating          smallint,
        feedback        text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_interviews_mode_check CHECK (mode IN ('phone','video','in_person')),
        CONSTRAINT peo_interviews_status_check CHECK (status IN ('scheduled','completed','cancelled','no_show')),
        CONSTRAINT peo_interviews_rating_check CHECK (rating IS NULL OR rating BETWEEN 1 AND 5)
      )
    `);

    await q(`
      CREATE TABLE peo_offers (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        candidate_id    uuid NOT NULL REFERENCES peo_candidates(id),
        job_id          uuid REFERENCES peo_job_postings(id),
        salary          numeric(12,2) NOT NULL,
        currency        text NOT NULL DEFAULT 'USD',
        start_date      date NOT NULL,
        expiry_date     date,
        status          text NOT NULL DEFAULT 'draft',
        letter_body     text,
        sent_at         timestamptz,
        responded_at    timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_offers_status_check CHECK (status IN ('draft','sent','accepted','declined','withdrawn','expired'))
      )
    `);

    await q(`
      CREATE TABLE peo_performance_reviews (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        cycle_name      text NOT NULL,
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        reviewer_id     uuid REFERENCES peo_employees(id),
        self_rating     smallint,
        manager_rating  smallint,
        status          text NOT NULL DEFAULT 'draft',
        summary         text,
        strengths       text,
        improvements    text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        submitted_at    timestamptz,
        finalized_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_reviews_status_check CHECK (status IN ('draft','self_review','manager_review','calibration','finalized','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_goals (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        parent_id       uuid REFERENCES peo_goals(id),
        title           text NOT NULL,
        description     text,
        metric          text,
        target_value    numeric(12,2),
        current_value   numeric(12,2) NOT NULL DEFAULT 0,
        due_date        date,
        status          text NOT NULL DEFAULT 'active',
        weight_pct      smallint NOT NULL DEFAULT 100,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_goals_status_check CHECK (status IN ('active','at_risk','completed','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_feedback (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        to_employee_id  uuid NOT NULL REFERENCES peo_employees(id),
        from_employee_id uuid REFERENCES peo_employees(id),
        is_anonymous    boolean NOT NULL DEFAULT false,
        kind            text NOT NULL DEFAULT 'praise',
        body            text NOT NULL,
        visibility      text NOT NULL DEFAULT 'manager',
        created_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_feedback_kind_check CHECK (kind IN ('praise','constructive','request')),
        CONSTRAINT peo_feedback_visibility_check CHECK (visibility IN ('private','manager','hr'))
      )
    `);

    await q(`
      CREATE TABLE peo_compensation_records (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        effective_date  date NOT NULL,
        base_pay        numeric(14,2) NOT NULL,
        currency        text NOT NULL DEFAULT 'USD',
        pay_frequency   text NOT NULL DEFAULT 'monthly',
        bonus_target_pct numeric(6,2),
        equity_notes    text,
        change_reason   text NOT NULL,
        status          text NOT NULL DEFAULT 'draft',
        approved_by     uuid REFERENCES core_users(id),
        approved_at     timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_comp_status_check CHECK (status IN ('draft','pending','approved','rejected','active','superseded'))
      )
    `);

    await q(`
      CREATE TABLE peo_payroll_runs (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        label           text NOT NULL,
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        status          text NOT NULL DEFAULT 'draft',
        total_gross     numeric(14,2) NOT NULL DEFAULT 0,
        total_net       numeric(14,2) NOT NULL DEFAULT 0,
        processed_at    timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_payroll_runs_status_check CHECK (status IN ('draft','processing','posted','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_payroll_lines (
        id              uuid PRIMARY KEY,
        run_id          uuid NOT NULL REFERENCES peo_payroll_runs(id) ON DELETE CASCADE,
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        gross_pay       numeric(14,2) NOT NULL DEFAULT 0,
        deductions      numeric(14,2) NOT NULL DEFAULT 0,
        net_pay         numeric(14,2) NOT NULL DEFAULT 0,
        components      jsonb NOT NULL DEFAULT '{}',
        created_at      timestamptz NOT NULL DEFAULT now(),
        UNIQUE (run_id, employee_id)
      )
    `);

    await q(`
      CREATE TABLE peo_benefit_plans (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        kind            text NOT NULL DEFAULT 'health',
        provider        text,
        description     text,
        is_active       boolean NOT NULL DEFAULT true,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz
      )
    `);

    await q(`
      CREATE TABLE peo_benefit_enrollments (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        plan_id         uuid NOT NULL REFERENCES peo_benefit_plans(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        coverage_level  text NOT NULL DEFAULT 'employee',
        status          text NOT NULL DEFAULT 'pending',
        enrolled_at     timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_benefit_enroll_status_check CHECK (status IN ('pending','active','terminated','declined')),
        UNIQUE (plan_id, employee_id)
      )
    `);

    await q(`
      CREATE TABLE peo_expenses (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        category        text NOT NULL,
        amount          numeric(12,2) NOT NULL,
        currency        text NOT NULL DEFAULT 'USD',
        expense_date    date NOT NULL,
        description     text NOT NULL,
        receipt_ref     text,
        status          text NOT NULL DEFAULT 'draft',
        submitted_at    timestamptz,
        reviewed_by     uuid REFERENCES core_users(id),
        reviewed_at     timestamptz,
        review_note     text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_expenses_status_check CHECK (status IN ('draft','submitted','approved','rejected','reimbursed'))
      )
    `);

    await q(`
      CREATE TABLE peo_contracts (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        contract_type   text NOT NULL DEFAULT 'employment',
        title           text NOT NULL,
        start_date      date NOT NULL,
        end_date        date,
        status          text NOT NULL DEFAULT 'draft',
        terms_summary   text,
        document_id     uuid REFERENCES peo_documents(id),
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_contracts_status_check CHECK (status IN ('draft','active','expired','terminated'))
      )
    `);

    await q(`
      CREATE TABLE peo_assets (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        asset_tag       text NOT NULL,
        name            text NOT NULL,
        category        text NOT NULL DEFAULT 'hardware',
        serial_number   text,
        assigned_to     uuid REFERENCES peo_employees(id),
        status          text NOT NULL DEFAULT 'available',
        purchase_date   date,
        purchase_value  numeric(12,2),
        notes           text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_assets_status_check CHECK (status IN ('available','assigned','repair','retired','lost'))
      )
    `);

    await q(`
      CREATE UNIQUE INDEX peo_assets_workspace_tag_idx
        ON peo_assets (workspace_id, lower(asset_tag)) WHERE deleted_at IS NULL
    `);

    await q(`
      CREATE TABLE peo_engagement_surveys (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        title           text NOT NULL,
        status          text NOT NULL DEFAULT 'draft',
        questions       jsonb NOT NULL DEFAULT '[]',
        opens_at        timestamptz,
        closes_at       timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_engagement_surveys_status_check CHECK (status IN ('draft','open','closed','archived'))
      )
    `);

    await q(`
      CREATE TABLE peo_engagement_responses (
        id              uuid PRIMARY KEY,
        survey_id       uuid NOT NULL REFERENCES peo_engagement_surveys(id) ON DELETE CASCADE,
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        answers         jsonb NOT NULL DEFAULT '{}',
        submitted_at    timestamptz NOT NULL DEFAULT now(),
        UNIQUE (survey_id, employee_id)
      )
    `);

    await q(`
      CREATE TABLE peo_hr_requests (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        kind            text NOT NULL DEFAULT 'general',
        title           text NOT NULL,
        body            text NOT NULL,
        priority        text NOT NULL DEFAULT 'medium',
        status          text NOT NULL DEFAULT 'open',
        assignee_id     uuid REFERENCES core_users(id),
        resolved_at     timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_hr_requests_kind_check CHECK (kind IN ('general','it','access','training','payroll','other')),
        CONSTRAINT peo_hr_requests_priority_check CHECK (priority IN ('low','medium','high','urgent')),
        CONSTRAINT peo_hr_requests_status_check CHECK (status IN ('open','in_progress','waiting','resolved','closed','cancelled'))
      )
    `);

    await q(`
      CREATE TABLE peo_compliance_items (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        title           text NOT NULL,
        category        text NOT NULL DEFAULT 'policy',
        due_date        date,
        status          text NOT NULL DEFAULT 'pending',
        owner_id        uuid REFERENCES peo_employees(id),
        evidence_ref    text,
        recurrence      text,
        notes           text,
        completed_at    timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT peo_compliance_status_check CHECK (status IN ('pending','in_progress','completed','overdue','waived'))
      )
    `);

    for (const table of [
      'peo_transfers',
      'peo_promotions',
      'peo_probations',
      'peo_job_postings',
      'peo_candidates',
      'peo_interviews',
      'peo_offers',
      'peo_performance_reviews',
      'peo_goals',
      'peo_feedback',
      'peo_compensation_records',
      'peo_payroll_runs',
      'peo_payroll_lines',
      'peo_benefit_plans',
      'peo_benefit_enrollments',
      'peo_expenses',
      'peo_contracts',
      'peo_assets',
      'peo_engagement_surveys',
      'peo_engagement_responses',
      'peo_hr_requests',
      'peo_compliance_items',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS peo_compliance_items`);
    await q(`DROP TABLE IF EXISTS peo_hr_requests`);
    await q(`DROP TABLE IF EXISTS peo_engagement_responses`);
    await q(`DROP TABLE IF EXISTS peo_engagement_surveys`);
    await q(`DROP TABLE IF EXISTS peo_assets`);
    await q(`DROP TABLE IF EXISTS peo_contracts`);
    await q(`DROP TABLE IF EXISTS peo_expenses`);
    await q(`DROP TABLE IF EXISTS peo_benefit_enrollments`);
    await q(`DROP TABLE IF EXISTS peo_benefit_plans`);
    await q(`DROP TABLE IF EXISTS peo_payroll_lines`);
    await q(`DROP TABLE IF EXISTS peo_payroll_runs`);
    await q(`DROP TABLE IF EXISTS peo_compensation_records`);
    await q(`DROP TABLE IF EXISTS peo_feedback`);
    await q(`DROP TABLE IF EXISTS peo_goals`);
    await q(`DROP TABLE IF EXISTS peo_performance_reviews`);
    await q(`DROP TABLE IF EXISTS peo_offers`);
    await q(`DROP TABLE IF EXISTS peo_interviews`);
    await q(`DROP TABLE IF EXISTS peo_candidates`);
    await q(`DROP TABLE IF EXISTS peo_job_postings`);
    await q(`DROP TABLE IF EXISTS peo_probations`);
    await q(`DROP TABLE IF EXISTS peo_promotions`);
    await q(`DROP TABLE IF EXISTS peo_transfers`);
  }
}
