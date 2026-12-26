import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Finance: accounting periods and the close checklist, bank accounts with statement
 * reconciliation, recurring journal templates, and reporting segments on journal lines.
 *
 * Segments reuse the HRMS tables where they exist (departments are `cfg_options`, locations
 * are `peo_locations`, projects are `prj_projects`); only the free-form "class" segment is new.
 * A journal line can be matched to at most one bank line (`fin_bank_matches.journal_line_id`
 * is unique), so nothing is ever cleared twice.
 */
export class FinanceCloseBanking1740000021200 implements MigrationInterface {
  name = 'FinanceCloseBanking1740000021200';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE fin_classes (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        code          text NOT NULL,
        name          text NOT NULL,
        description   text,
        is_active     boolean NOT NULL DEFAULT true,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_classes_code_idx ON fin_classes (workspace_id, lower(code))`);

    await q(`
      ALTER TABLE fin_journal_lines
        ADD COLUMN department_id uuid REFERENCES cfg_options(id),
        ADD COLUMN location_id   uuid REFERENCES peo_locations(id),
        ADD COLUMN project_id    uuid REFERENCES prj_projects(id),
        ADD COLUMN class_id      uuid REFERENCES fin_classes(id)
    `);
    await q(`CREATE INDEX fin_journal_lines_department_idx ON fin_journal_lines (workspace_id, department_id) WHERE department_id IS NOT NULL`);
    await q(`CREATE INDEX fin_journal_lines_location_idx ON fin_journal_lines (workspace_id, location_id) WHERE location_id IS NOT NULL`);
    await q(`CREATE INDEX fin_journal_lines_project_idx ON fin_journal_lines (workspace_id, project_id) WHERE project_id IS NOT NULL`);
    await q(`CREATE INDEX fin_journal_lines_class_idx ON fin_journal_lines (workspace_id, class_id) WHERE class_id IS NOT NULL`);

    await q(`
      CREATE TABLE fin_periods (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        fiscal_year     integer NOT NULL,
        period_no       integer NOT NULL,
        name            text NOT NULL,
        period_start    date NOT NULL,
        period_end      date NOT NULL,
        status          text NOT NULL DEFAULT 'open',
        closed_by       uuid REFERENCES core_users(id),
        closed_at       timestamptz,
        reopened_by     uuid REFERENCES core_users(id),
        reopened_at     timestamptz,
        notes           text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_periods_status_check CHECK (status IN ('open','closed')),
        CONSTRAINT fin_periods_range_check CHECK (period_end >= period_start),
        CONSTRAINT fin_periods_no_check CHECK (period_no BETWEEN 1 AND 12)
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_periods_start_idx ON fin_periods (workspace_id, period_start)`);
    await q(`CREATE INDEX fin_periods_year_idx ON fin_periods (workspace_id, fiscal_year, period_no)`);

    // period_id NULL = the workspace's standard checklist, copied onto each new period.
    await q(`
      CREATE TABLE fin_close_tasks (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        period_id     uuid REFERENCES fin_periods(id) ON DELETE CASCADE,
        title         text NOT NULL,
        owner_id      uuid REFERENCES core_users(id),
        due_day       integer,
        position      integer NOT NULL DEFAULT 0,
        done_at       timestamptz,
        done_by       uuid REFERENCES core_users(id),
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_close_tasks_due_day_check CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 31)
      )
    `);
    await q(`CREATE INDEX fin_close_tasks_period_idx ON fin_close_tasks (workspace_id, period_id, position)`);

    await q(`
      CREATE TABLE fin_bank_accounts (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        account_id    uuid NOT NULL REFERENCES fin_accounts(id),
        name          text NOT NULL,
        bank_name     text,
        account_mask  text,
        currency      text NOT NULL,
        is_active     boolean NOT NULL DEFAULT true,
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_bank_accounts_gl_idx ON fin_bank_accounts (account_id)`);

    await q(`
      CREATE TABLE fin_bank_statements (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        bank_account_id  uuid NOT NULL REFERENCES fin_bank_accounts(id),
        statement_date   date NOT NULL,
        opening_balance  numeric(18,2) NOT NULL,
        closing_balance  numeric(18,2) NOT NULL,
        status           text NOT NULL DEFAULT 'open',
        file_name        text,
        reconciled_by    uuid REFERENCES core_users(id),
        reconciled_at    timestamptz,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_bank_statements_status_check CHECK (status IN ('open','reconciled'))
      )
    `);
    await q(`CREATE INDEX fin_bank_statements_account_idx ON fin_bank_statements (bank_account_id, statement_date DESC)`);

    await q(`
      CREATE TABLE fin_bank_lines (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        statement_id      uuid NOT NULL REFERENCES fin_bank_statements(id) ON DELETE CASCADE,
        bank_account_id   uuid NOT NULL REFERENCES fin_bank_accounts(id),
        line_no           integer NOT NULL,
        txn_date          date NOT NULL,
        description       text NOT NULL,
        reference         text,
        amount            numeric(18,2) NOT NULL,
        fingerprint       text NOT NULL,
        status            text NOT NULL DEFAULT 'unmatched',
        matched_by        uuid REFERENCES core_users(id),
        matched_at        timestamptz,
        CONSTRAINT fin_bank_lines_amount_check CHECK (amount <> 0),
        CONSTRAINT fin_bank_lines_status_check CHECK (status IN ('unmatched','matched','excluded'))
      )
    `);
    await q(`CREATE INDEX fin_bank_lines_statement_idx ON fin_bank_lines (statement_id, line_no)`);
    await q(`CREATE INDEX fin_bank_lines_open_idx ON fin_bank_lines (bank_account_id, status, txn_date)`);
    await q(`CREATE INDEX fin_bank_lines_fingerprint_idx ON fin_bank_lines (bank_account_id, fingerprint)`);

    await q(`
      CREATE TABLE fin_bank_matches (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        bank_line_id     uuid NOT NULL REFERENCES fin_bank_lines(id) ON DELETE CASCADE,
        journal_line_id  uuid NOT NULL REFERENCES fin_journal_lines(id),
        created_at       timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_bank_matches_journal_line_idx ON fin_bank_matches (journal_line_id)`);
    await q(`CREATE INDEX fin_bank_matches_bank_line_idx ON fin_bank_matches (bank_line_id)`);

    await q(`
      CREATE TABLE fin_bank_rules (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        bank_account_id  uuid REFERENCES fin_bank_accounts(id) ON DELETE CASCADE,
        name             text NOT NULL,
        match_text       text NOT NULL,
        direction        text NOT NULL DEFAULT 'any',
        account_id       uuid NOT NULL REFERENCES fin_accounts(id),
        memo             text,
        priority         integer NOT NULL DEFAULT 100,
        is_active        boolean NOT NULL DEFAULT true,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_bank_rules_direction_check CHECK (direction IN ('any','in','out'))
      )
    `);
    await q(`CREATE INDEX fin_bank_rules_ws_idx ON fin_bank_rules (workspace_id, priority)`);

    await q(`
      CREATE TABLE fin_recurring_journals (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        memo             text,
        frequency        text NOT NULL,
        interval_count   integer NOT NULL DEFAULT 1,
        start_date       date NOT NULL,
        end_date         date,
        next_run_date    date,
        remaining        integer,
        auto_post        boolean NOT NULL DEFAULT true,
        is_active        boolean NOT NULL DEFAULT true,
        lines            jsonb NOT NULL,
        total            numeric(18,2) NOT NULL,
        last_run_at      timestamptz,
        last_error       text,
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fin_recurring_frequency_check CHECK (frequency IN ('weekly','monthly','quarterly','yearly')),
        CONSTRAINT fin_recurring_interval_check CHECK (interval_count BETWEEN 1 AND 24),
        CONSTRAINT fin_recurring_remaining_check CHECK (remaining IS NULL OR remaining >= 0)
      )
    `);
    await q(`CREATE INDEX fin_recurring_due_idx ON fin_recurring_journals (next_run_date) WHERE is_active`);

    await q(`
      CREATE TABLE fin_recurring_runs (
        id            uuid PRIMARY KEY,
        template_id   uuid NOT NULL REFERENCES fin_recurring_journals(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        run_date      date NOT NULL,
        entry_id      uuid REFERENCES fin_journal_entries(id),
        created_at    timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_recurring_runs_date_idx ON fin_recurring_runs (template_id, run_date)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON fin_classes, fin_periods, fin_close_tasks, fin_bank_accounts, fin_bank_statements,
            fin_bank_lines, fin_bank_matches, fin_bank_rules, fin_recurring_journals, fin_recurring_runs TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS fin_recurring_runs`);
    await q(`DROP TABLE IF EXISTS fin_recurring_journals`);
    await q(`DROP TABLE IF EXISTS fin_bank_rules`);
    await q(`DROP TABLE IF EXISTS fin_bank_matches`);
    await q(`DROP TABLE IF EXISTS fin_bank_lines`);
    await q(`DROP TABLE IF EXISTS fin_bank_statements`);
    await q(`DROP TABLE IF EXISTS fin_bank_accounts`);
    await q(`DROP TABLE IF EXISTS fin_close_tasks`);
    await q(`DROP TABLE IF EXISTS fin_periods`);
    await q(`ALTER TABLE fin_journal_lines DROP COLUMN IF EXISTS class_id, DROP COLUMN IF EXISTS project_id,
             DROP COLUMN IF EXISTS location_id, DROP COLUMN IF EXISTS department_id`);
    await q(`DROP TABLE IF EXISTS fin_classes`);
  }
}
