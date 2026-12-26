import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Recruiting platform: careers marketplace, ATS, scheduling, live interviews,
 * collaborative coding, assessments, feedback, offers and hire-to-employee.
 * Purely additive — legacy `peo_job_postings` / `peo_candidates` are untouched.
 */
export class RecruitingPlatform1740000013800 implements MigrationInterface {
  name = 'RecruitingPlatform1740000013800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    // --- Company profile (careers site) -------------------------------------
    await q(`
      CREATE TABLE ats_company_profiles (
        workspace_id     uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        slug             text NOT NULL,
        name             text NOT NULL,
        tagline          text,
        about            text,
        logo_url         text,
        cover_url        text,
        website          text,
        industry         text,
        company_size     text,
        headquarters     text,
        brand_color      text,
        benefits         text[] NOT NULL DEFAULT '{}',
        social_links     jsonb NOT NULL DEFAULT '{}'::jsonb,
        careers_enabled  boolean NOT NULL DEFAULT true,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_company_profiles_slug_idx ON ats_company_profiles (lower(slug))`);

    // --- Jobs ----------------------------------------------------------------
    await q(`
      CREATE TABLE ats_jobs (
        id                        uuid PRIMARY KEY,
        workspace_id              uuid NOT NULL REFERENCES core_workspaces(id),
        organization_id           uuid NOT NULL REFERENCES core_organizations(id),
        code                      text,
        title                     text NOT NULL,
        slug                      text NOT NULL,
        department_id             uuid REFERENCES cfg_options(id),
        designation_id            uuid REFERENCES cfg_options(id),
        summary                   text,
        description               text NOT NULL DEFAULT '',
        responsibilities          text,
        required_qualifications   text,
        preferred_qualifications  text,
        required_skills           text[] NOT NULL DEFAULT '{}',
        preferred_skills          text[] NOT NULL DEFAULT '{}',
        experience_min            numeric(4,1),
        experience_max            numeric(4,1),
        experience_level          text NOT NULL DEFAULT 'mid',
        education_level           text,
        salary_min                numeric(14,2),
        salary_max                numeric(14,2),
        currency                  text NOT NULL DEFAULT 'USD',
        salary_period             text NOT NULL DEFAULT 'year',
        salary_visible            boolean NOT NULL DEFAULT true,
        employment_type           text NOT NULL DEFAULT 'full_time',
        work_arrangement          text NOT NULL DEFAULT 'onsite',
        locations                 text[] NOT NULL DEFAULT '{}',
        country                   text,
        category                  text,
        industry                  text,
        tags                      text[] NOT NULL DEFAULT '{}',
        vacancies                 integer NOT NULL DEFAULT 1,
        visibility                text NOT NULL DEFAULT 'public',
        status                    text NOT NULL DEFAULT 'draft',
        publish_at                timestamptz,
        published_at              timestamptz,
        closes_at                 timestamptz,
        is_featured               boolean NOT NULL DEFAULT false,
        questions                 jsonb NOT NULL DEFAULT '[]'::jsonb,
        interview_plan            jsonb NOT NULL DEFAULT '[]'::jsonb,
        scorecard                 jsonb NOT NULL DEFAULT '[]'::jsonb,
        settings                  jsonb NOT NULL DEFAULT '{}'::jsonb,
        views_count               integer NOT NULL DEFAULT 0,
        hiring_manager_id         uuid REFERENCES core_users(id),
        created_by                uuid NOT NULL REFERENCES core_users(id),
        created_at                timestamptz NOT NULL DEFAULT now(),
        updated_at                timestamptz NOT NULL DEFAULT now(),
        archived_at               timestamptz,
        deleted_at                timestamptz,
        CONSTRAINT ats_jobs_status_check CHECK (status IN ('draft','scheduled','published','paused','closed','archived')),
        CONSTRAINT ats_jobs_visibility_check CHECK (visibility IN ('public','internal','private')),
        CONSTRAINT ats_jobs_arrangement_check CHECK (work_arrangement IN ('onsite','remote','hybrid')),
        CONSTRAINT ats_jobs_type_check CHECK (employment_type IN ('full_time','part_time','contract','intern','temporary','freelance')),
        CONSTRAINT ats_jobs_vacancies_check CHECK (vacancies BETWEEN 0 AND 9999)
      )
    `);
    await q(`CREATE INDEX ats_jobs_workspace_status_idx ON ats_jobs (workspace_id, status) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX ats_jobs_public_idx ON ats_jobs (published_at DESC) WHERE deleted_at IS NULL AND status = 'published' AND visibility = 'public'`);
    await q(`CREATE UNIQUE INDEX ats_jobs_slug_idx ON ats_jobs (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX ats_jobs_skills_idx ON ats_jobs USING gin (required_skills)`);

    await q(`
      CREATE TABLE ats_job_team (
        job_id        uuid NOT NULL REFERENCES ats_jobs(id) ON DELETE CASCADE,
        user_id       uuid NOT NULL REFERENCES core_users(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        role          text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (job_id, user_id, role),
        CONSTRAINT ats_job_team_role_check CHECK (role IN ('recruiter','hiring_manager','interviewer','coordinator','evaluator'))
      )
    `);
    await q(`CREATE INDEX ats_job_team_user_idx ON ats_job_team (workspace_id, user_id)`);

    await q(`
      CREATE TABLE ats_pipeline_stages (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        job_id        uuid REFERENCES ats_jobs(id) ON DELETE CASCADE,
        key           text NOT NULL,
        name          text NOT NULL,
        category      text NOT NULL,
        position      integer NOT NULL,
        color         text,
        sla_days      integer,
        is_system     boolean NOT NULL DEFAULT false,
        auto_template text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT ats_stage_category_check CHECK (category IN (
          'applied','screening','review','shortlisted','assessment','interview','final','selected','offer','hired','rejected','withdrawn'))
      )
    `);
    await q(`CREATE INDEX ats_pipeline_stages_scope_idx ON ats_pipeline_stages (workspace_id, job_id, position) WHERE deleted_at IS NULL`);

    // --- Candidate identity (marketplace-wide) -------------------------------
    await q(`
      CREATE TABLE ats_candidate_accounts (
        id                 uuid PRIMARY KEY,
        email              text NOT NULL,
        password_hash      text,
        google_sub         text,
        linkedin_sub       text,
        first_name         text NOT NULL,
        last_name          text NOT NULL DEFAULT '',
        email_verified_at  timestamptz,
        failed_logins      integer NOT NULL DEFAULT 0,
        locked_until       timestamptz,
        last_login_at      timestamptz,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        deleted_at         timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_candidate_accounts_email_idx ON ats_candidate_accounts (lower(email)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX ats_candidate_accounts_google_idx ON ats_candidate_accounts (google_sub) WHERE google_sub IS NOT NULL`);
    await q(`CREATE UNIQUE INDEX ats_candidate_accounts_linkedin_idx ON ats_candidate_accounts (linkedin_sub) WHERE linkedin_sub IS NOT NULL`);

    await q(`
      CREATE TABLE ats_candidate_sessions (
        id                  uuid PRIMARY KEY,
        account_id          uuid NOT NULL REFERENCES ats_candidate_accounts(id),
        refresh_token_hash  text NOT NULL,
        user_agent          text,
        expires_at          timestamptz NOT NULL,
        revoked_at          timestamptz,
        created_at          timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_candidate_sessions_hash_idx ON ats_candidate_sessions (refresh_token_hash)`);

    await q(`
      CREATE TABLE ats_candidate_profiles (
        account_id              uuid PRIMARY KEY REFERENCES ats_candidate_accounts(id),
        headline                text,
        summary                 text,
        phone                   text,
        photo_url               text,
        location                text,
        total_experience_years  numeric(4,1),
        current_company         text,
        current_designation     text,
        employment_history      jsonb NOT NULL DEFAULT '[]'::jsonb,
        education               jsonb NOT NULL DEFAULT '[]'::jsonb,
        skills                  text[] NOT NULL DEFAULT '{}',
        soft_skills             text[] NOT NULL DEFAULT '{}',
        certifications          jsonb NOT NULL DEFAULT '[]'::jsonb,
        projects                jsonb NOT NULL DEFAULT '[]'::jsonb,
        portfolio_url           text,
        linkedin_url            text,
        github_url              text,
        website_url             text,
        preferred_locations     text[] NOT NULL DEFAULT '{}',
        expected_salary         numeric(14,2),
        salary_currency         text NOT NULL DEFAULT 'USD',
        notice_period_days      integer,
        employment_preferences  jsonb NOT NULL DEFAULT '{}'::jsonb,
        notification_prefs      jsonb NOT NULL DEFAULT '{"email":true,"inApp":true,"jobAlerts":true}'::jsonb,
        open_to_work            boolean NOT NULL DEFAULT true,
        updated_at              timestamptz NOT NULL DEFAULT now()
      )
    `);

    // --- Workspace candidate record ------------------------------------------
    await q(`
      CREATE TABLE ats_candidates (
        id                      uuid PRIMARY KEY,
        workspace_id            uuid NOT NULL REFERENCES core_workspaces(id),
        account_id              uuid REFERENCES ats_candidate_accounts(id),
        first_name              text NOT NULL,
        last_name               text NOT NULL DEFAULT '',
        email                   text NOT NULL,
        phone                   text,
        photo_url               text,
        headline                text,
        current_company         text,
        current_designation     text,
        location                text,
        total_experience_years  numeric(4,1),
        skills                  text[] NOT NULL DEFAULT '{}',
        education               jsonb NOT NULL DEFAULT '[]'::jsonb,
        experience              jsonb NOT NULL DEFAULT '[]'::jsonb,
        certifications          jsonb NOT NULL DEFAULT '[]'::jsonb,
        links                   jsonb NOT NULL DEFAULT '{}'::jsonb,
        source                  text NOT NULL DEFAULT 'careers_site',
        source_detail           text,
        tags                    text[] NOT NULL DEFAULT '{}',
        owner_id                uuid REFERENCES core_users(id),
        merged_into_id          uuid REFERENCES ats_candidates(id),
        consent_at              timestamptz,
        created_by              uuid REFERENCES core_users(id),
        created_at              timestamptz NOT NULL DEFAULT now(),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        deleted_at              timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_candidates_email_idx ON ats_candidates (workspace_id, lower(email)) WHERE deleted_at IS NULL AND merged_into_id IS NULL`);
    await q(`CREATE INDEX ats_candidates_account_idx ON ats_candidates (account_id) WHERE account_id IS NOT NULL`);
    await q(`CREATE INDEX ats_candidates_skills_idx ON ats_candidates USING gin (skills)`);

    await q(`
      CREATE TABLE ats_resumes (
        id            uuid PRIMARY KEY,
        account_id    uuid REFERENCES ats_candidate_accounts(id),
        candidate_id  uuid REFERENCES ats_candidates(id),
        workspace_id  uuid REFERENCES core_workspaces(id),
        label         text NOT NULL DEFAULT 'Resume',
        file_name     text NOT NULL,
        mime_type     text NOT NULL,
        size_bytes    integer NOT NULL,
        storage_key   text NOT NULL,
        is_primary    boolean NOT NULL DEFAULT false,
        version       integer NOT NULL DEFAULT 1,
        parse_status  text NOT NULL DEFAULT 'pending',
        parsed        jsonb,
        parsed_text   text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT ats_resumes_owner_check CHECK (account_id IS NOT NULL OR candidate_id IS NOT NULL),
        CONSTRAINT ats_resumes_parse_check CHECK (parse_status IN ('pending','parsed','failed'))
      )
    `);
    await q(`CREATE INDEX ats_resumes_account_idx ON ats_resumes (account_id) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX ats_resumes_candidate_idx ON ats_resumes (candidate_id) WHERE deleted_at IS NULL`);

    // --- Applications --------------------------------------------------------
    await q(`
      CREATE TABLE ats_rejection_reasons (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        label         text NOT NULL,
        category      text NOT NULL DEFAULT 'company',
        position      integer NOT NULL DEFAULT 0,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_rejection_category_check CHECK (category IN ('company','candidate'))
      )
    `);

    await q(`
      CREATE TABLE ats_applications (
        id                   uuid PRIMARY KEY,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        job_id               uuid NOT NULL REFERENCES ats_jobs(id),
        candidate_id         uuid NOT NULL REFERENCES ats_candidates(id),
        account_id           uuid REFERENCES ats_candidate_accounts(id),
        stage_id             uuid NOT NULL REFERENCES ats_pipeline_stages(id),
        status               text NOT NULL DEFAULT 'active',
        source               text NOT NULL DEFAULT 'careers_site',
        resume_id            uuid REFERENCES ats_resumes(id),
        profile_snapshot     jsonb NOT NULL DEFAULT '{}'::jsonb,
        answers              jsonb NOT NULL DEFAULT '[]'::jsonb,
        cover_letter         text,
        expected_salary      numeric(14,2),
        salary_currency      text,
        notice_period_days   integer,
        documents            jsonb NOT NULL DEFAULT '[]'::jsonb,
        knockout_failed      boolean NOT NULL DEFAULT false,
        match_score          numeric(5,2),
        match_report         jsonb,
        recruiter_id         uuid REFERENCES core_users(id),
        rating               smallint,
        rejection_reason_id  uuid REFERENCES ats_rejection_reasons(id),
        rejection_note       text,
        applied_at           timestamptz NOT NULL DEFAULT now(),
        stage_changed_at     timestamptz NOT NULL DEFAULT now(),
        last_activity_at     timestamptz NOT NULL DEFAULT now(),
        rejected_at          timestamptz,
        withdrawn_at         timestamptz,
        hired_at             timestamptz,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_applications_status_check CHECK (status IN ('active','rejected','withdrawn','hired')),
        CONSTRAINT ats_applications_rating_check CHECK (rating IS NULL OR rating BETWEEN 1 AND 5)
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_applications_unique_idx ON ats_applications (job_id, candidate_id)`);
    await q(`CREATE INDEX ats_applications_ws_stage_idx ON ats_applications (workspace_id, job_id, stage_id, status)`);
    await q(`CREATE INDEX ats_applications_account_idx ON ats_applications (account_id) WHERE account_id IS NOT NULL`);

    await q(`
      CREATE TABLE ats_application_events (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        application_id  uuid REFERENCES ats_applications(id),
        candidate_id    uuid REFERENCES ats_candidates(id),
        actor_type      text NOT NULL DEFAULT 'user',
        actor_id        uuid,
        actor_name      text,
        type            text NOT NULL,
        from_stage_id   uuid,
        to_stage_id     uuid,
        data            jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_events_actor_check CHECK (actor_type IN ('user','candidate','system'))
      )
    `);
    await q(`CREATE INDEX ats_events_application_idx ON ats_application_events (application_id, created_at DESC)`);
    await q(`CREATE INDEX ats_events_candidate_idx ON ats_application_events (candidate_id, created_at DESC)`);
    await q(`CREATE INDEX ats_events_ws_type_idx ON ats_application_events (workspace_id, type, created_at DESC)`);

    await q(`
      CREATE TABLE ats_notes (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        candidate_id    uuid NOT NULL REFERENCES ats_candidates(id),
        application_id  uuid REFERENCES ats_applications(id),
        author_id       uuid NOT NULL REFERENCES core_users(id),
        kind            text NOT NULL DEFAULT 'note',
        visibility      text NOT NULL DEFAULT 'team',
        body            text NOT NULL,
        mentions        uuid[] NOT NULL DEFAULT '{}',
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT ats_notes_kind_check CHECK (kind IN ('note','comment')),
        CONSTRAINT ats_notes_visibility_check CHECK (visibility IN ('team','private'))
      )
    `);
    await q(`CREATE INDEX ats_notes_candidate_idx ON ats_notes (candidate_id, created_at DESC) WHERE deleted_at IS NULL`);

    // --- Marketplace extras --------------------------------------------------
    await q(`
      CREATE TABLE ats_saved_jobs (
        account_id  uuid NOT NULL REFERENCES ats_candidate_accounts(id),
        job_id      uuid NOT NULL REFERENCES ats_jobs(id),
        created_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, job_id)
      )
    `);
    await q(`
      CREATE TABLE ats_job_alerts (
        id            uuid PRIMARY KEY,
        account_id    uuid NOT NULL REFERENCES ats_candidate_accounts(id),
        name          text NOT NULL,
        criteria      jsonb NOT NULL DEFAULT '{}'::jsonb,
        frequency     text NOT NULL DEFAULT 'daily',
        is_active     boolean NOT NULL DEFAULT true,
        last_sent_at  timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_job_alerts_frequency_check CHECK (frequency IN ('instant','daily','weekly'))
      )
    `);

    // --- Scheduling ----------------------------------------------------------
    await q(`
      CREATE TABLE ats_availability (
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        user_id          uuid NOT NULL REFERENCES core_users(id),
        timezone         text NOT NULL DEFAULT 'UTC',
        weekly           jsonb NOT NULL DEFAULT '[]'::jsonb,
        buffer_minutes   integer NOT NULL DEFAULT 10,
        max_per_day      integer NOT NULL DEFAULT 4,
        updated_at       timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace_id, user_id)
      )
    `);
    await q(`
      CREATE TABLE ats_busy_blocks (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        starts_at     timestamptz NOT NULL,
        ends_at       timestamptz NOT NULL,
        reason        text,
        source        text NOT NULL DEFAULT 'manual',
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_busy_range_check CHECK (ends_at > starts_at)
      )
    `);
    await q(`CREATE INDEX ats_busy_blocks_user_idx ON ats_busy_blocks (user_id, starts_at)`);

    await q(`
      CREATE TABLE ats_interviews (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        application_id        uuid NOT NULL REFERENCES ats_applications(id),
        candidate_id          uuid NOT NULL REFERENCES ats_candidates(id),
        job_id                uuid NOT NULL REFERENCES ats_jobs(id),
        round_key             text,
        title                 text NOT NULL,
        type                  text NOT NULL DEFAULT 'technical',
        format                text NOT NULL DEFAULT 'video',
        status                text NOT NULL DEFAULT 'scheduled',
        starts_at             timestamptz,
        ends_at               timestamptz,
        timezone              text NOT NULL DEFAULT 'UTC',
        duration_minutes      integer NOT NULL DEFAULT 60,
        buffer_minutes        integer NOT NULL DEFAULT 0,
        location              text,
        instructions          text,
        candidate_response    text NOT NULL DEFAULT 'pending',
        allow_reschedule      boolean NOT NULL DEFAULT true,
        recording_enabled     boolean NOT NULL DEFAULT false,
        coding_enabled        boolean NOT NULL DEFAULT false,
        coding_question_ids   uuid[] NOT NULL DEFAULT '{}',
        scorecard             jsonb NOT NULL DEFAULT '[]'::jsonb,
        join_token_hash       text,
        room_status           text NOT NULL DEFAULT 'idle',
        room_started_at       timestamptz,
        room_ended_at         timestamptz,
        organizer_id          uuid NOT NULL REFERENCES core_users(id),
        cancel_reason         text,
        reminders_sent        jsonb NOT NULL DEFAULT '{}'::jsonb,
        external_events       jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_interviews_status_check CHECK (status IN ('pending_schedule','scheduled','in_progress','completed','cancelled','no_show')),
        CONSTRAINT ats_interviews_format_check CHECK (format IN ('video','phone','onsite')),
        CONSTRAINT ats_interviews_response_check CHECK (candidate_response IN ('pending','accepted','declined','reschedule_requested')),
        CONSTRAINT ats_interviews_room_check CHECK (room_status IN ('idle','waiting','live','ended'))
      )
    `);
    await q(`CREATE INDEX ats_interviews_ws_time_idx ON ats_interviews (workspace_id, starts_at)`);
    await q(`CREATE INDEX ats_interviews_application_idx ON ats_interviews (application_id)`);

    await q(`
      CREATE TABLE ats_interview_participants (
        interview_id           uuid NOT NULL REFERENCES ats_interviews(id) ON DELETE CASCADE,
        user_id                uuid NOT NULL REFERENCES core_users(id),
        role                   text NOT NULL DEFAULT 'interviewer',
        response               text NOT NULL DEFAULT 'pending',
        PRIMARY KEY (interview_id, user_id),
        CONSTRAINT ats_participant_role_check CHECK (role IN ('lead','interviewer','shadow','observer'))
      )
    `);
    await q(`CREATE INDEX ats_participants_user_idx ON ats_interview_participants (user_id)`);

    await q(`
      CREATE TABLE ats_scheduling_links (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        application_id    uuid NOT NULL REFERENCES ats_applications(id),
        token_hash        text NOT NULL,
        title             text NOT NULL,
        type              text NOT NULL DEFAULT 'technical',
        format            text NOT NULL DEFAULT 'video',
        duration_minutes  integer NOT NULL DEFAULT 60,
        interviewer_ids   uuid[] NOT NULL DEFAULT '{}',
        slots             jsonb NOT NULL DEFAULT '[]'::jsonb,
        timezone          text NOT NULL DEFAULT 'UTC',
        instructions      text,
        coding_enabled    boolean NOT NULL DEFAULT false,
        expires_at        timestamptz NOT NULL,
        used_at           timestamptz,
        interview_id      uuid REFERENCES ats_interviews(id),
        created_by        uuid NOT NULL REFERENCES core_users(id),
        created_at        timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_scheduling_links_token_idx ON ats_scheduling_links (token_hash)`);

    // --- Interview room ------------------------------------------------------
    await q(`
      CREATE TABLE ats_room_messages (
        id            uuid PRIMARY KEY,
        interview_id  uuid NOT NULL REFERENCES ats_interviews(id) ON DELETE CASCADE,
        sender_type   text NOT NULL,
        sender_id     uuid,
        sender_name   text NOT NULL,
        kind          text NOT NULL DEFAULT 'chat',
        body          text NOT NULL DEFAULT '',
        file          jsonb,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX ats_room_messages_idx ON ats_room_messages (interview_id, created_at)`);

    await q(`
      CREATE TABLE ats_interview_notes (
        interview_id  uuid NOT NULL REFERENCES ats_interviews(id) ON DELETE CASCADE,
        author_id     uuid NOT NULL REFERENCES core_users(id),
        body          text NOT NULL DEFAULT '',
        updated_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (interview_id, author_id)
      )
    `);

    await q(`
      CREATE TABLE ats_recordings (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        interview_id     uuid NOT NULL REFERENCES ats_interviews(id),
        storage_key      text,
        mime_type        text,
        size_bytes       bigint,
        duration_seconds integer,
        consents         jsonb NOT NULL DEFAULT '[]'::jsonb,
        status           text NOT NULL DEFAULT 'pending_consent',
        retention_until  date,
        started_by       uuid NOT NULL REFERENCES core_users(id),
        started_at       timestamptz,
        ended_at         timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT ats_recordings_status_check CHECK (status IN ('pending_consent','declined','recording','uploaded','failed','deleted'))
      )
    `);
    await q(`
      CREATE TABLE ats_recording_access_log (
        id            uuid PRIMARY KEY,
        recording_id  uuid NOT NULL REFERENCES ats_recordings(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        action        text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);

    // --- Questions & assessments ---------------------------------------------
    await q(`
      CREATE TABLE ats_questions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        type          text NOT NULL,
        title         text NOT NULL,
        prompt        text NOT NULL DEFAULT '',
        difficulty    text NOT NULL DEFAULT 'medium',
        category      text,
        skills        text[] NOT NULL DEFAULT '{}',
        tags          text[] NOT NULL DEFAULT '{}',
        points        integer NOT NULL DEFAULT 10,
        options       jsonb NOT NULL DEFAULT '[]'::jsonb,
        expected_answer text,
        coding        jsonb,
        sql_config    jsonb,
        time_limit_seconds integer,
        is_active     boolean NOT NULL DEFAULT true,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz,
        CONSTRAINT ats_questions_type_check CHECK (type IN ('mcq','multi','coding','sql','text','file','logical','aptitude')),
        CONSTRAINT ats_questions_difficulty_check CHECK (difficulty IN ('easy','medium','hard','expert'))
      )
    `);
    await q(`CREATE INDEX ats_questions_ws_idx ON ats_questions (workspace_id, type, difficulty) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE ats_assessments (
        id                 uuid PRIMARY KEY,
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id),
        name               text NOT NULL,
        description        text,
        kind               text NOT NULL DEFAULT 'mixed',
        duration_minutes   integer NOT NULL DEFAULT 60,
        randomize          boolean NOT NULL DEFAULT false,
        pick_count         integer,
        pass_score_pct     integer NOT NULL DEFAULT 60,
        items              jsonb NOT NULL DEFAULT '[]'::jsonb,
        allowed_languages  text[] NOT NULL DEFAULT '{}',
        settings           jsonb NOT NULL DEFAULT '{}'::jsonb,
        status             text NOT NULL DEFAULT 'active',
        created_by         uuid NOT NULL REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        deleted_at         timestamptz,
        CONSTRAINT ats_assessments_status_check CHECK (status IN ('draft','active','archived'))
      )
    `);

    await q(`
      CREATE TABLE ats_assessment_invites (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        assessment_id   uuid NOT NULL REFERENCES ats_assessments(id),
        application_id  uuid REFERENCES ats_applications(id),
        candidate_id    uuid NOT NULL REFERENCES ats_candidates(id),
        token_hash      text NOT NULL,
        status          text NOT NULL DEFAULT 'invited',
        expires_at      timestamptz NOT NULL,
        started_at      timestamptz,
        deadline_at     timestamptz,
        submitted_at    timestamptz,
        question_order  uuid[] NOT NULL DEFAULT '{}',
        answers         jsonb NOT NULL DEFAULT '{}'::jsonb,
        auto_score      numeric(8,2),
        manual_score    numeric(8,2),
        max_score       numeric(8,2),
        final_score     numeric(8,2),
        score_pct       numeric(5,2),
        breakdown       jsonb NOT NULL DEFAULT '[]'::jsonb,
        integrity       jsonb NOT NULL DEFAULT '{"tabSwitches":0,"pastes":0}'::jsonb,
        reviewer_notes  text,
        graded_by       uuid REFERENCES core_users(id),
        graded_at       timestamptz,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_invites_status_check CHECK (status IN ('invited','started','submitted','graded','expired','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_assessment_invites_token_idx ON ats_assessment_invites (token_hash)`);
    await q(`CREATE INDEX ats_assessment_invites_candidate_idx ON ats_assessment_invites (candidate_id)`);

    // --- Collaborative coding ------------------------------------------------
    await q(`
      CREATE TABLE ats_code_sessions (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        interview_id    uuid REFERENCES ats_interviews(id) ON DELETE CASCADE,
        invite_id       uuid REFERENCES ats_assessment_invites(id) ON DELETE CASCADE,
        question_id     uuid REFERENCES ats_questions(id),
        language        text NOT NULL DEFAULT 'javascript',
        ydoc            bytea,
        files           jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_code_sessions_interview_idx ON ats_code_sessions (interview_id) WHERE interview_id IS NOT NULL`);
    await q(`
      CREATE TABLE ats_code_snapshots (
        id          uuid PRIMARY KEY,
        session_id  uuid NOT NULL REFERENCES ats_code_sessions(id) ON DELETE CASCADE,
        label       text NOT NULL,
        files       jsonb NOT NULL,
        created_by  text,
        created_at  timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX ats_code_snapshots_idx ON ats_code_snapshots (session_id, created_at DESC)`);
    await q(`
      CREATE TABLE ats_code_executions (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        session_id    uuid REFERENCES ats_code_sessions(id) ON DELETE SET NULL,
        interview_id  uuid REFERENCES ats_interviews(id) ON DELETE SET NULL,
        invite_id     uuid REFERENCES ats_assessment_invites(id) ON DELETE SET NULL,
        question_id   uuid REFERENCES ats_questions(id),
        actor_type    text NOT NULL,
        actor_id      uuid,
        language      text NOT NULL,
        mode          text NOT NULL DEFAULT 'run',
        status        text NOT NULL,
        exit_code     integer,
        stdout        text,
        stderr        text,
        time_ms       integer,
        memory_kb     integer,
        passed        integer,
        total         integer,
        test_results  jsonb NOT NULL DEFAULT '[]'::jsonb,
        code_hash     text,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX ats_code_executions_idx ON ats_code_executions (workspace_id, created_at DESC)`);

    // --- Feedback ------------------------------------------------------------
    await q(`
      CREATE TABLE ats_feedback (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        interview_id     uuid REFERENCES ats_interviews(id),
        application_id   uuid NOT NULL REFERENCES ats_applications(id),
        author_id        uuid NOT NULL REFERENCES core_users(id),
        ratings          jsonb NOT NULL DEFAULT '[]'::jsonb,
        overall_score    numeric(3,2),
        strengths        text,
        improvements     text,
        summary          text,
        recommendation   text,
        status           text NOT NULL DEFAULT 'draft',
        submitted_at     timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_feedback_rec_check CHECK (recommendation IS NULL OR recommendation IN ('strong_hire','hire','hold','reject')),
        CONSTRAINT ats_feedback_status_check CHECK (status IN ('draft','submitted'))
      )
    `);
    await q(`CREATE UNIQUE INDEX ats_feedback_unique_idx ON ats_feedback (application_id, COALESCE(interview_id, '00000000-0000-0000-0000-000000000000'::uuid), author_id)`);

    // --- Offers & hires ------------------------------------------------------
    await q(`
      CREATE TABLE ats_offers (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        application_id        uuid NOT NULL REFERENCES ats_applications(id),
        candidate_id          uuid NOT NULL REFERENCES ats_candidates(id),
        job_id                uuid NOT NULL REFERENCES ats_jobs(id),
        version               integer NOT NULL DEFAULT 1,
        parent_offer_id       uuid REFERENCES ats_offers(id),
        status                text NOT NULL DEFAULT 'draft',
        job_title             text NOT NULL,
        designation_id        uuid REFERENCES cfg_options(id),
        department_id         uuid REFERENCES cfg_options(id),
        reporting_manager_id  uuid REFERENCES peo_employees(id),
        employment_type       text NOT NULL DEFAULT 'full_time',
        work_location         text,
        joining_date          date NOT NULL,
        base_salary           numeric(14,2) NOT NULL,
        currency              text NOT NULL DEFAULT 'USD',
        pay_frequency         text NOT NULL DEFAULT 'year',
        bonus                 numeric(14,2),
        equity                text,
        benefits              text,
        components            jsonb NOT NULL DEFAULT '[]'::jsonb,
        letter_html           text,
        attachments           jsonb NOT NULL DEFAULT '[]'::jsonb,
        expires_at            date,
        response_token_hash   text,
        sent_at               timestamptz,
        responded_at          timestamptz,
        decline_reason        text,
        created_by            uuid NOT NULL REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_offers_status_check CHECK (status IN ('draft','pending_approval','approved','rejected','sent','accepted','declined','expired','withdrawn','superseded'))
      )
    `);
    await q(`CREATE INDEX ats_offers_ws_status_idx ON ats_offers (workspace_id, status)`);
    await q(`
      CREATE TABLE ats_offer_approvals (
        id            uuid PRIMARY KEY,
        offer_id      uuid NOT NULL REFERENCES ats_offers(id) ON DELETE CASCADE,
        approver_id   uuid NOT NULL REFERENCES core_users(id),
        step          integer NOT NULL DEFAULT 1,
        status        text NOT NULL DEFAULT 'pending',
        comment       text,
        decided_at    timestamptz,
        CONSTRAINT ats_offer_approvals_status_check CHECK (status IN ('pending','approved','rejected','skipped'))
      )
    `);
    await q(`
      CREATE TABLE ats_hires (
        application_id   uuid PRIMARY KEY REFERENCES ats_applications(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id      uuid NOT NULL REFERENCES peo_employees(id),
        offer_id         uuid REFERENCES ats_offers(id),
        linked_existing  boolean NOT NULL DEFAULT false,
        transfer_report  jsonb NOT NULL DEFAULT '{}'::jsonb,
        hired_by         uuid NOT NULL REFERENCES core_users(id),
        hired_at         timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE ats_employee_backgrounds (
        employee_id         uuid PRIMARY KEY REFERENCES peo_employees(id),
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        education           jsonb NOT NULL DEFAULT '[]'::jsonb,
        employment_history  jsonb NOT NULL DEFAULT '[]'::jsonb,
        certifications      jsonb NOT NULL DEFAULT '[]'::jsonb,
        links               jsonb NOT NULL DEFAULT '{}'::jsonb,
        source_application_id uuid REFERENCES ats_applications(id),
        created_at          timestamptz NOT NULL DEFAULT now()
      )
    `);

    // --- Communication -------------------------------------------------------
    await q(`
      CREATE TABLE ats_email_templates (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        category      text NOT NULL,
        name          text NOT NULL,
        subject       text NOT NULL,
        body          text NOT NULL,
        is_default    boolean NOT NULL DEFAULT false,
        is_active     boolean NOT NULL DEFAULT true,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await q(`CREATE INDEX ats_email_templates_idx ON ats_email_templates (workspace_id, category) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE ats_communications (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        candidate_id    uuid REFERENCES ats_candidates(id),
        application_id  uuid REFERENCES ats_applications(id),
        channel         text NOT NULL DEFAULT 'email',
        category        text,
        template_id     uuid REFERENCES ats_email_templates(id),
        to_address      text,
        subject         text NOT NULL DEFAULT '',
        body            text NOT NULL DEFAULT '',
        status          text NOT NULL DEFAULT 'queued',
        error           text,
        sent_by         uuid REFERENCES core_users(id),
        sent_at         timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ats_comms_channel_check CHECK (channel IN ('email','in_app','sms','whatsapp')),
        CONSTRAINT ats_comms_status_check CHECK (status IN ('queued','sent','failed','skipped'))
      )
    `);
    await q(`CREATE INDEX ats_communications_candidate_idx ON ats_communications (candidate_id, created_at DESC)`);
    await q(`
      CREATE TABLE ats_candidate_notifications (
        id            uuid PRIMARY KEY,
        account_id    uuid NOT NULL REFERENCES ats_candidate_accounts(id),
        workspace_id  uuid REFERENCES core_workspaces(id),
        kind          text NOT NULL DEFAULT 'info',
        title         text NOT NULL,
        body          text NOT NULL DEFAULT '',
        action_url    text,
        read_at       timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX ats_candidate_notifications_idx ON ats_candidate_notifications (account_id, created_at DESC)`);

    await q(`
      CREATE TABLE ats_audit_log (
        id            uuid PRIMARY KEY,
        workspace_id  uuid REFERENCES core_workspaces(id),
        actor_type    text NOT NULL,
        actor_id      uuid,
        entity        text NOT NULL,
        entity_id     uuid,
        action        text NOT NULL,
        data          jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX ats_audit_log_idx ON ats_audit_log (workspace_id, entity, created_at DESC)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const tables = [
      'ats_audit_log',
      'ats_candidate_notifications',
      'ats_communications',
      'ats_email_templates',
      'ats_employee_backgrounds',
      'ats_hires',
      'ats_offer_approvals',
      'ats_offers',
      'ats_feedback',
      'ats_code_executions',
      'ats_code_snapshots',
      'ats_code_sessions',
      'ats_assessment_invites',
      'ats_assessments',
      'ats_questions',
      'ats_recording_access_log',
      'ats_recordings',
      'ats_interview_notes',
      'ats_room_messages',
      'ats_scheduling_links',
      'ats_interview_participants',
      'ats_interviews',
      'ats_busy_blocks',
      'ats_availability',
      'ats_job_alerts',
      'ats_saved_jobs',
      'ats_notes',
      'ats_application_events',
      'ats_applications',
      'ats_rejection_reasons',
      'ats_resumes',
      'ats_candidates',
      'ats_candidate_profiles',
      'ats_candidate_sessions',
      'ats_candidate_accounts',
      'ats_pipeline_stages',
      'ats_job_team',
      'ats_jobs',
      'ats_company_profiles',
    ];
    for (const table of tables) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${table}`);
    }
  }
}
