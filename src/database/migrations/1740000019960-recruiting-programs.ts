import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Recruiting programs: the hiring plan, sourcing channels, candidate experience and compliance.
 *  - Requisitions + sequential approvals; jobs open against an approved requisition.
 *  - Employee referrals (form or personal link) with bonus tracking.
 *  - Talent pools and nurture sequences (marketing mail with one-click unsubscribe).
 *  - SLA policies and the breaches the SLA job opens, escalates and resolves.
 *  - Candidate experience surveys (NPS) sent after pipeline moments.
 *  - Voluntary diversity self-identification, stored apart from the candidate record.
 *  - Background checks (consent, adjudication, adverse action) and reference checks.
 *  - Blind review: per-job mode and audited reveals.
 *  - Tracking: application attribution (UTM, referrer), source spend, careers-site daily
 *    counters (no personal data), email opens and clicks on the long-lived communication row.
 *  - `ats_candidates.contact_blocked`: one switch every outbound path honours (demo data, bounces).
 */
export class RecruitingPrograms1740000019960 implements MigrationInterface {
  name = 'RecruitingPrograms1740000019960';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // --- Contact rules ----------------------------------------------------------------------
    await q(`ALTER TABLE ats_candidates ADD COLUMN IF NOT EXISTS contact_blocked text`);
    await q(`ALTER TABLE ats_candidates ADD COLUMN IF NOT EXISTS marketing_opt_out_at timestamptz`);
    await q(`ALTER TABLE ats_candidates DROP CONSTRAINT IF EXISTS ats_candidates_contact_blocked_check`);
    await q(`ALTER TABLE ats_candidates ADD CONSTRAINT ats_candidates_contact_blocked_check CHECK (contact_blocked IS NULL OR contact_blocked IN ('demo','bounced','requested'))`);
    await q(`ALTER TABLE ats_workspace_settings ADD COLUMN IF NOT EXISTS programs jsonb NOT NULL DEFAULT '{}'::jsonb`);

    // --- Requisitions -----------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_requisitions (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        code               text NOT NULL,
        title              text NOT NULL,
        department         text,
        location           text,
        employment_type    text NOT NULL DEFAULT 'full_time',
        headcount          integer NOT NULL DEFAULT 1,
        reason             text NOT NULL DEFAULT 'new',
        backfill_for       text,
        budget_min         numeric(14,2),
        budget_max         numeric(14,2),
        currency           text,
        target_start_date  date,
        hiring_manager_id  uuid REFERENCES core_users(id),
        recruiter_id       uuid REFERENCES core_users(id),
        justification      text,
        status             text NOT NULL DEFAULT 'draft',
        created_by         uuid REFERENCES core_users(id),
        submitted_at       timestamptz,
        approved_at        timestamptz,
        closed_at          timestamptz,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_requisitions_code_key UNIQUE (workspace_id, code),
        CONSTRAINT ats_requisitions_headcount_check CHECK (headcount BETWEEN 1 AND 500),
        CONSTRAINT ats_requisitions_reason_check CHECK (reason IN ('new','backfill','conversion')),
        CONSTRAINT ats_requisitions_budget_check CHECK (budget_min IS NULL OR budget_max IS NULL OR budget_min <= budget_max),
        CONSTRAINT ats_requisitions_status_check CHECK (status IN ('draft','pending_approval','approved','rejected','on_hold','filled','cancelled'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_requisitions_ws_status_idx ON ats_requisitions (workspace_id, status, created_at DESC)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_requisition_approvals (
        id              uuid PRIMARY KEY,
        requisition_id  uuid NOT NULL REFERENCES ats_requisitions(id) ON DELETE CASCADE,
        step            integer NOT NULL,
        approver_id     uuid NOT NULL REFERENCES core_users(id),
        status          text NOT NULL DEFAULT 'waiting',
        comment         text,
        decided_at      timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_requisition_approvals_step_key UNIQUE (requisition_id, step),
        CONSTRAINT ats_requisition_approvals_status_check CHECK (status IN ('waiting','pending','approved','rejected','skipped'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_requisition_approvals_pending_idx ON ats_requisition_approvals (approver_id) WHERE status = 'pending'`);
    await q(`ALTER TABLE ats_jobs ADD COLUMN IF NOT EXISTS requisition_id uuid REFERENCES ats_requisitions(id)`);
    await q(`CREATE INDEX IF NOT EXISTS ats_jobs_requisition_idx ON ats_jobs (requisition_id) WHERE requisition_id IS NOT NULL`);

    // --- Referrals --------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_referral_links (
        code          text PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        referrer_id   uuid NOT NULL REFERENCES core_users(id),
        job_id        uuid REFERENCES ats_jobs(id) ON DELETE CASCADE,
        clicks        integer NOT NULL DEFAULT 0,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_referral_links_owner_idx ON ats_referral_links (workspace_id, referrer_id, COALESCE(job_id, '00000000-0000-0000-0000-000000000000'::uuid))`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_referrals (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        referrer_id       uuid NOT NULL REFERENCES core_users(id),
        job_id            uuid NOT NULL REFERENCES ats_jobs(id),
        candidate_id      uuid REFERENCES ats_candidates(id) ON DELETE SET NULL,
        application_id    uuid REFERENCES ats_applications(id) ON DELETE SET NULL,
        candidate_name    text NOT NULL,
        candidate_email   text NOT NULL,
        candidate_phone   text,
        linkedin_url      text,
        relationship      text,
        note              text,
        via               text NOT NULL DEFAULT 'form',
        status            text NOT NULL DEFAULT 'submitted',
        bonus_amount      numeric(14,2),
        bonus_currency    text,
        bonus_status      text NOT NULL DEFAULT 'none',
        bonus_eligible_at timestamptz,
        bonus_decided_by  uuid REFERENCES core_users(id),
        bonus_paid_at     timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_referrals_via_check CHECK (via IN ('form','link')),
        CONSTRAINT ats_referrals_status_check CHECK (status IN ('submitted','duplicate')),
        CONSTRAINT ats_referrals_bonus_check CHECK (bonus_status IN ('none','pending','eligible','approved','paid','forfeited'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_referrals_referrer_idx ON ats_referrals (workspace_id, referrer_id, created_at DESC)`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS ats_referrals_application_idx ON ats_referrals (application_id) WHERE status = 'submitted' AND application_id IS NOT NULL`);

    // --- Talent pools & nurture -------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_talent_pools (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        name           text NOT NULL,
        description    text,
        owner_id       uuid REFERENCES core_users(id),
        smart_criteria jsonb,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        deleted_at     timestamptz
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_talent_pool_members (
        pool_id       uuid NOT NULL REFERENCES ats_talent_pools(id) ON DELETE CASCADE,
        candidate_id  uuid NOT NULL REFERENCES ats_candidates(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        source        text NOT NULL DEFAULT 'manual',
        note          text,
        added_by      uuid REFERENCES core_users(id),
        added_at      timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (pool_id, candidate_id),
        CONSTRAINT ats_talent_pool_members_source_check CHECK (source IN ('manual','smart','silver_medalist','referral'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_talent_pool_members_candidate_idx ON ats_talent_pool_members (candidate_id)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_nurture_sequences (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        pool_id       uuid REFERENCES ats_talent_pools(id) ON DELETE SET NULL,
        name          text NOT NULL,
        status        text NOT NULL DEFAULT 'draft',
        steps         jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_nurture_sequences_status_check CHECK (status IN ('draft','active','paused','archived'))
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_nurture_enrollments (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        sequence_id     uuid NOT NULL REFERENCES ats_nurture_sequences(id) ON DELETE CASCADE,
        candidate_id    uuid NOT NULL REFERENCES ats_candidates(id) ON DELETE CASCADE,
        step_index      integer NOT NULL DEFAULT 0,
        status          text NOT NULL DEFAULT 'active',
        next_send_at    timestamptz,
        last_sent_at    timestamptz,
        stopped_reason  text,
        enrolled_by     uuid REFERENCES core_users(id),
        enrolled_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_nurture_enrollments_key UNIQUE (sequence_id, candidate_id),
        CONSTRAINT ats_nurture_enrollments_status_check CHECK (status IN ('active','completed','stopped','unsubscribed'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_nurture_enrollments_due_idx ON ats_nurture_enrollments (next_send_at) WHERE status = 'active'`);

    // --- SLAs ---------------------------------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_sla_policies (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        name                  text NOT NULL,
        metric                text NOT NULL,
        stage_category        text,
        job_id                uuid REFERENCES ats_jobs(id) ON DELETE CASCADE,
        threshold_hours       integer NOT NULL,
        escalate_after_hours  integer,
        is_active             boolean NOT NULL DEFAULT true,
        created_by            uuid REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_sla_policies_metric_check CHECK (metric IN ('new_application_review','stage_idle','feedback_overdue','offer_approval','requisition_approval')),
        CONSTRAINT ats_sla_policies_threshold_check CHECK (threshold_hours BETWEEN 1 AND 8760 AND (escalate_after_hours IS NULL OR escalate_after_hours BETWEEN 1 AND 8760))
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_sla_breaches (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        policy_id       uuid NOT NULL REFERENCES ats_sla_policies(id) ON DELETE CASCADE,
        entity_type     text NOT NULL,
        entity_id       uuid NOT NULL,
        application_id  uuid REFERENCES ats_applications(id) ON DELETE CASCADE,
        job_id          uuid REFERENCES ats_jobs(id) ON DELETE CASCADE,
        owner_id        uuid REFERENCES core_users(id),
        started_at      timestamptz NOT NULL,
        due_at          timestamptz NOT NULL,
        breached_at     timestamptz NOT NULL DEFAULT now(),
        escalated_at    timestamptz,
        resolved_at     timestamptz,
        CONSTRAINT ats_sla_breaches_key UNIQUE (policy_id, entity_type, entity_id, started_at)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_sla_breaches_open_idx ON ats_sla_breaches (workspace_id, policy_id) WHERE resolved_at IS NULL`);
    await q(`CREATE INDEX IF NOT EXISTS ats_sla_breaches_owner_idx ON ats_sla_breaches (workspace_id, owner_id, breached_at DESC)`);

    // --- Candidate experience surveys -----------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_surveys (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        name          text NOT NULL,
        trigger       text NOT NULL,
        delay_hours   integer NOT NULL DEFAULT 24,
        intro         text,
        questions     jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_surveys_trigger_check CHECK (trigger IN ('application_submitted','interview_completed','rejected','offer_decided','hired')),
        CONSTRAINT ats_surveys_delay_check CHECK (delay_hours BETWEEN 0 AND 720)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_survey_invites (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        survey_id       uuid NOT NULL REFERENCES ats_surveys(id) ON DELETE CASCADE,
        candidate_id    uuid NOT NULL REFERENCES ats_candidates(id) ON DELETE CASCADE,
        application_id  uuid NOT NULL REFERENCES ats_applications(id) ON DELETE CASCADE,
        subject_id      uuid NOT NULL,
        job_id          uuid REFERENCES ats_jobs(id) ON DELETE SET NULL,
        stage_category  text,
        recruiter_id    uuid REFERENCES core_users(id),
        token_hash      text NOT NULL UNIQUE,
        sent_at         timestamptz NOT NULL DEFAULT now(),
        expires_at      timestamptz NOT NULL,
        responded_at    timestamptz,
        nps             smallint,
        answers         jsonb,
        comment         text,
        CONSTRAINT ats_survey_invites_key UNIQUE (survey_id, subject_id),
        CONSTRAINT ats_survey_invites_nps_check CHECK (nps IS NULL OR nps BETWEEN 0 AND 10)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_survey_invites_ws_idx ON ats_survey_invites (workspace_id, survey_id, responded_at)`);

    // --- Voluntary self-identification (never joined to the candidate record) -------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_diversity_responses (
        application_id  uuid PRIMARY KEY REFERENCES ats_applications(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        job_id          uuid NOT NULL REFERENCES ats_jobs(id) ON DELETE CASCADE,
        gender          text,
        ethnicity       text,
        veteran         text,
        disability      text,
        age_band        text,
        consented_at    timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_diversity_responses_ws_idx ON ats_diversity_responses (workspace_id, job_id)`);

    // --- Background and reference checks ----------------------------------------------------------
    await q(`
      CREATE TABLE IF NOT EXISTS ats_background_checks (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        application_id      uuid NOT NULL REFERENCES ats_applications(id) ON DELETE CASCADE,
        candidate_id        uuid NOT NULL REFERENCES ats_candidates(id) ON DELETE CASCADE,
        provider            text NOT NULL DEFAULT 'manual',
        package             text NOT NULL DEFAULT 'standard',
        checks              jsonb NOT NULL DEFAULT '[]'::jsonb,
        status              text NOT NULL DEFAULT 'consent_pending',
        consent_token_hash  text UNIQUE,
        consent_name        text,
        consented_at        timestamptz,
        consent_expires_at  timestamptz,
        result_summary      text,
        adjudication        text NOT NULL DEFAULT 'none',
        pre_adverse_at      timestamptz,
        adverse_at          timestamptz,
        adjudicated_by      uuid REFERENCES core_users(id),
        external_ref        text,
        requested_by        uuid REFERENCES core_users(id),
        requested_at        timestamptz NOT NULL DEFAULT now(),
        completed_at        timestamptz,
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_background_checks_status_check CHECK (status IN ('consent_pending','in_progress','clear','consider','cancelled','expired')),
        CONSTRAINT ats_background_checks_adjudication_check CHECK (adjudication IN ('none','proceed','pre_adverse','adverse'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_background_checks_app_idx ON ats_background_checks (application_id)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_reference_checks (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        application_id  uuid NOT NULL REFERENCES ats_applications(id) ON DELETE CASCADE,
        candidate_id    uuid NOT NULL REFERENCES ats_candidates(id) ON DELETE CASCADE,
        referee_name    text NOT NULL,
        referee_email   text NOT NULL,
        relationship    text,
        company         text,
        token_hash      text NOT NULL UNIQUE,
        status          text NOT NULL DEFAULT 'requested',
        answers         jsonb,
        rating          smallint,
        would_rehire    text,
        requested_by    uuid REFERENCES core_users(id),
        requested_at    timestamptz NOT NULL DEFAULT now(),
        expires_at      timestamptz NOT NULL,
        completed_at    timestamptz,
        CONSTRAINT ats_reference_checks_status_check CHECK (status IN ('requested','completed','declined','expired','cancelled')),
        CONSTRAINT ats_reference_checks_rating_check CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
        CONSTRAINT ats_reference_checks_rehire_check CHECK (would_rehire IS NULL OR would_rehire IN ('yes','no','maybe'))
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_reference_checks_app_idx ON ats_reference_checks (application_id)`);

    // --- Blind review ----------------------------------------------------------------------------
    await q(`ALTER TABLE ats_jobs ADD COLUMN IF NOT EXISTS blind_review text NOT NULL DEFAULT 'inherit'`);
    await q(`ALTER TABLE ats_jobs DROP CONSTRAINT IF EXISTS ats_jobs_blind_review_check`);
    await q(`ALTER TABLE ats_jobs ADD CONSTRAINT ats_jobs_blind_review_check CHECK (blind_review IN ('inherit','on','off'))`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_blind_reveals (
        application_id  uuid NOT NULL REFERENCES ats_applications(id) ON DELETE CASCADE,
        user_id         uuid NOT NULL REFERENCES core_users(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        reason          text NOT NULL,
        revealed_at     timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (application_id, user_id)
      )
    `);

    // --- Tracking ----------------------------------------------------------------------------------
    await q(`ALTER TABLE ats_applications ADD COLUMN IF NOT EXISTS attribution jsonb`);
    await q(`CREATE INDEX IF NOT EXISTS ats_applications_source_idx ON ats_applications (workspace_id, source, applied_at)`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_source_costs (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        source        text NOT NULL,
        month         date NOT NULL,
        amount        numeric(14,2) NOT NULL,
        currency      text NOT NULL,
        note          text,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_source_costs_key UNIQUE (workspace_id, source, month),
        CONSTRAINT ats_source_costs_amount_check CHECK (amount >= 0),
        CONSTRAINT ats_source_costs_month_check CHECK (extract(day FROM month) = 1)
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_careers_daily (
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        day           date NOT NULL,
        job_id        uuid NOT NULL,
        source        text NOT NULL,
        kind          text NOT NULL,
        count         integer NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, day, job_id, source, kind),
        CONSTRAINT ats_careers_daily_kind_check CHECK (kind IN ('site_view','job_view','apply_start','apply_submit'))
      )
    `);
    await q(`ALTER TABLE ats_communications ADD COLUMN IF NOT EXISTS opened_at timestamptz`);
    await q(`ALTER TABLE ats_communications ADD COLUMN IF NOT EXISTS open_count integer NOT NULL DEFAULT 0`);
    await q(`ALTER TABLE ats_communications ADD COLUMN IF NOT EXISTS clicked_at timestamptz`);
    await q(`ALTER TABLE ats_communications ADD COLUMN IF NOT EXISTS click_count integer NOT NULL DEFAULT 0`);
    await q(`
      CREATE TABLE IF NOT EXISTS ats_communication_clicks (
        communication_id  uuid NOT NULL REFERENCES ats_communications(id) ON DELETE CASCADE,
        url               text NOT NULL,
        count             integer NOT NULL DEFAULT 0,
        first_at          timestamptz NOT NULL DEFAULT now(),
        last_at           timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (communication_id, url)
      )
    `);
    await q(`CREATE INDEX IF NOT EXISTS ats_communications_engagement_idx ON ats_communications (workspace_id, category, created_at) WHERE channel = 'email'`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            ats_requisitions, ats_requisition_approvals, ats_referral_links, ats_referrals, ats_talent_pools, ats_talent_pool_members,
            ats_nurture_sequences, ats_nurture_enrollments, ats_sla_policies, ats_sla_breaches, ats_surveys, ats_survey_invites,
            ats_diversity_responses, ats_background_checks, ats_reference_checks, ats_blind_reveals, ats_source_costs, ats_careers_daily,
            ats_communication_clicks
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'ats_communication_clicks',
      'ats_careers_daily',
      'ats_source_costs',
      'ats_blind_reveals',
      'ats_reference_checks',
      'ats_background_checks',
      'ats_diversity_responses',
      'ats_survey_invites',
      'ats_surveys',
      'ats_sla_breaches',
      'ats_sla_policies',
      'ats_nurture_enrollments',
      'ats_nurture_sequences',
      'ats_talent_pool_members',
      'ats_talent_pools',
      'ats_referrals',
      'ats_referral_links',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
    await q(`ALTER TABLE ats_communications DROP COLUMN IF EXISTS click_count, DROP COLUMN IF EXISTS clicked_at, DROP COLUMN IF EXISTS open_count, DROP COLUMN IF EXISTS opened_at`);
    await q(`DROP INDEX IF EXISTS ats_communications_engagement_idx`);
    await q(`DROP INDEX IF EXISTS ats_applications_source_idx`);
    await q(`ALTER TABLE ats_applications DROP COLUMN IF EXISTS attribution`);
    await q(`ALTER TABLE ats_jobs DROP CONSTRAINT IF EXISTS ats_jobs_blind_review_check`);
    await q(`ALTER TABLE ats_jobs DROP COLUMN IF EXISTS blind_review`);
    await q(`ALTER TABLE ats_jobs DROP COLUMN IF EXISTS requisition_id`);
    await q(`DROP TABLE IF EXISTS ats_requisition_approvals`);
    await q(`DROP TABLE IF EXISTS ats_requisitions`);
    await q(`ALTER TABLE ats_workspace_settings DROP COLUMN IF EXISTS programs`);
    await q(`ALTER TABLE ats_candidates DROP CONSTRAINT IF EXISTS ats_candidates_contact_blocked_check`);
    await q(`ALTER TABLE ats_candidates DROP COLUMN IF EXISTS marketing_opt_out_at, DROP COLUMN IF EXISTS contact_blocked`);
  }
}
