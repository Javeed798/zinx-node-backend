import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * People > Leave. One consolidated schema for what `entire` spread over
 * `attendance_leave_requests`, `leave_policies`, `leave_accruals`,
 * `leave_carryforwards`, `leave_encashments` and `leave_expiry_reminders`,
 * plus the pieces its UI implied but never stored (types, per-year balances,
 * approval trail, comp-off credits, ledger).
 *
 * Balance maths (per employee / type / year):
 *   available = allocated - used - pending - encashed - expired - carried_out
 */
export class PeopleLeave1740000010100 implements MigrationInterface {
  name = 'PeopleLeave1740000010100';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE peo_leave_settings (
        workspace_id         uuid PRIMARY KEY REFERENCES core_workspaces(id),
        weekend_days         smallint[] NOT NULL DEFAULT '{0,6}',
        backdate_limit_days  integer NOT NULL DEFAULT 30,
        updated_by           uuid REFERENCES core_users(id),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_settings_backdate_check CHECK (backdate_limit_days BETWEEN 0 AND 3650),
        CONSTRAINT peo_leave_settings_weekend_check CHECK (weekend_days <@ ARRAY[0,1,2,3,4,5,6]::smallint[])
      )
    `);

    await queryRunner.query(`
      CREATE TABLE peo_leave_types (
        id                      uuid PRIMARY KEY,
        workspace_id            uuid NOT NULL REFERENCES core_workspaces(id),
        code                    text NOT NULL,
        name                    text NOT NULL,
        description             text,
        color                   text NOT NULL DEFAULT '#3b82f6',
        is_paid                 boolean NOT NULL DEFAULT true,
        is_active               boolean NOT NULL DEFAULT true,
        is_comp_off             boolean NOT NULL DEFAULT false,
        annual_quota            numeric(6, 2) NOT NULL DEFAULT 0,
        accrual_frequency       text NOT NULL DEFAULT 'none',
        accrual_rate            numeric(6, 2) NOT NULL DEFAULT 0,
        max_balance             numeric(6, 2),
        carryforward_allowed    boolean NOT NULL DEFAULT false,
        carryforward_limit      numeric(6, 2),
        encashment_allowed      boolean NOT NULL DEFAULT false,
        lop_overflow            boolean NOT NULL DEFAULT false,
        allow_half_day          boolean NOT NULL DEFAULT true,
        min_notice_days         integer NOT NULL DEFAULT 0,
        max_consecutive_days    integer,
        requires_reason         boolean NOT NULL DEFAULT false,
        requires_attachment     boolean NOT NULL DEFAULT false,
        count_weekends          boolean NOT NULL DEFAULT false,
        count_holidays          boolean NOT NULL DEFAULT false,
        comp_off_expiry_days    integer NOT NULL DEFAULT 90,
        sort_order              integer NOT NULL DEFAULT 0,
        created_by              uuid NOT NULL REFERENCES core_users(id),
        created_at              timestamptz NOT NULL DEFAULT now(),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        deleted_at              timestamptz,
        CONSTRAINT peo_leave_types_frequency_check
          CHECK (accrual_frequency IN ('none', 'monthly', 'quarterly', 'yearly')),
        CONSTRAINT peo_leave_types_amounts_check
          CHECK (annual_quota >= 0 AND accrual_rate >= 0
             AND (max_balance IS NULL OR max_balance >= 0)
             AND (carryforward_limit IS NULL OR carryforward_limit >= 0)),
        CONSTRAINT peo_leave_types_notice_check
          CHECK (min_notice_days >= 0 AND (max_consecutive_days IS NULL OR max_consecutive_days > 0)
             AND comp_off_expiry_days > 0)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_types_workspace_code_idx
        ON peo_leave_types (workspace_id, lower(code)) WHERE deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_types_workspace_name_idx
        ON peo_leave_types (workspace_id, lower(name)) WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE peo_leave_policies (
        id                         uuid PRIMARY KEY,
        workspace_id               uuid NOT NULL REFERENCES core_workspaces(id),
        name                       text NOT NULL,
        description                text,
        department_id              uuid REFERENCES cfg_options(id),
        applies_to_employment_type text,
        applies_to_location        text,
        accrual_frequency          text,
        accrual_rate               numeric(6, 2),
        max_balance                numeric(6, 2),
        carryforward_allowed       boolean,
        carryforward_limit         numeric(6, 2),
        encashment_allowed         boolean,
        is_active                  boolean NOT NULL DEFAULT true,
        created_by                 uuid NOT NULL REFERENCES core_users(id),
        created_at                 timestamptz NOT NULL DEFAULT now(),
        updated_at                 timestamptz NOT NULL DEFAULT now(),
        deleted_at                 timestamptz,
        CONSTRAINT peo_leave_policies_frequency_check
          CHECK (accrual_frequency IS NULL OR accrual_frequency IN ('none', 'monthly', 'quarterly', 'yearly')),
        CONSTRAINT peo_leave_policies_employment_check
          CHECK (applies_to_employment_type IS NULL
             OR applies_to_employment_type IN ('full_time', 'part_time', 'contract', 'intern'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX peo_leave_policies_workspace_idx
        ON peo_leave_policies (workspace_id, is_active) WHERE deleted_at IS NULL
    `);

    // Per-type overrides inside a policy: the relational form of `leaveTypes` JSON.
    await queryRunner.query(`
      CREATE TABLE peo_leave_policy_entitlements (
        policy_id             uuid NOT NULL REFERENCES peo_leave_policies(id) ON DELETE CASCADE,
        leave_type_id         uuid NOT NULL REFERENCES peo_leave_types(id),
        annual_quota          numeric(6, 2),
        accrual_frequency     text,
        accrual_rate          numeric(6, 2),
        max_balance           numeric(6, 2),
        carryforward_allowed  boolean,
        carryforward_limit    numeric(6, 2),
        encashment_allowed    boolean,
        PRIMARY KEY (policy_id, leave_type_id),
        CONSTRAINT peo_leave_entitlements_frequency_check
          CHECK (accrual_frequency IS NULL OR accrual_frequency IN ('none', 'monthly', 'quarterly', 'yearly'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE peo_leave_balances (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id    uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id  uuid NOT NULL REFERENCES peo_leave_types(id),
        year           integer NOT NULL,
        allocated      numeric(7, 2) NOT NULL DEFAULT 0,
        used           numeric(7, 2) NOT NULL DEFAULT 0,
        pending        numeric(7, 2) NOT NULL DEFAULT 0,
        encashed       numeric(7, 2) NOT NULL DEFAULT 0,
        expired        numeric(7, 2) NOT NULL DEFAULT 0,
        carried_out    numeric(7, 2) NOT NULL DEFAULT 0,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_balances_year_check CHECK (year BETWEEN 2000 AND 2100),
        CONSTRAINT peo_leave_balances_nonneg_check
          CHECK (used >= 0 AND pending >= 0 AND encashed >= 0 AND expired >= 0 AND carried_out >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_balances_unique_idx
        ON peo_leave_balances (employee_id, leave_type_id, year)
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_balances_workspace_year_idx ON peo_leave_balances (workspace_id, year)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_requests (
        id                    uuid PRIMARY KEY,
        workspace_id          uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id           uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id         uuid NOT NULL REFERENCES peo_leave_types(id),
        start_date            date NOT NULL,
        end_date              date NOT NULL,
        day_part              text NOT NULL DEFAULT 'full',
        days                  numeric(5, 1) NOT NULL,
        lop_days              numeric(5, 1) NOT NULL DEFAULT 0,
        is_loss_of_pay        boolean NOT NULL DEFAULT false,
        balance_year          integer NOT NULL,
        reason                text,
        attachments           jsonb NOT NULL DEFAULT '[]',
        status                text NOT NULL DEFAULT 'pending',
        decided_by_employee   uuid REFERENCES peo_employees(id),
        decided_by_user       uuid REFERENCES core_users(id),
        decided_at            timestamptz,
        decision_note         text,
        cancelled_at          timestamptz,
        created_by            uuid NOT NULL REFERENCES core_users(id),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_requests_dates_check CHECK (end_date >= start_date),
        CONSTRAINT peo_leave_requests_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
        CONSTRAINT peo_leave_requests_part_check
          CHECK (day_part IN ('full', 'first_half', 'second_half')
             AND (day_part = 'full' OR start_date = end_date)),
        CONSTRAINT peo_leave_requests_days_check
          CHECK (days > 0 AND lop_days >= 0 AND lop_days <= days)
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_requests_employee_idx ON peo_leave_requests (employee_id, start_date DESC)`);
    await queryRunner.query(`CREATE INDEX peo_leave_requests_workspace_status_idx ON peo_leave_requests (workspace_id, status, created_at DESC)`);
    await queryRunner.query(`CREATE INDEX peo_leave_requests_range_idx ON peo_leave_requests (workspace_id, start_date, end_date) WHERE status IN ('pending', 'approved')`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_approvals (
        id                uuid PRIMARY KEY,
        request_id        uuid NOT NULL REFERENCES peo_leave_requests(id) ON DELETE CASCADE,
        action            text NOT NULL,
        actor_user_id     uuid NOT NULL REFERENCES core_users(id),
        actor_employee_id uuid REFERENCES peo_employees(id),
        comment           text,
        created_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_approvals_action_check
          CHECK (action IN ('submitted', 'approved', 'rejected', 'cancelled'))
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_approvals_request_idx ON peo_leave_approvals (request_id, created_at)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_accrual_runs (
        id                   uuid PRIMARY KEY,
        workspace_id         uuid NOT NULL REFERENCES core_workspaces(id),
        frequency            text NOT NULL,
        period_key           text NOT NULL,
        triggered_by         text NOT NULL DEFAULT 'manual',
        started_by           uuid REFERENCES core_users(id),
        employees_processed  integer NOT NULL DEFAULT 0,
        credits_created      integer NOT NULL DEFAULT 0,
        days_credited        numeric(9, 2) NOT NULL DEFAULT 0,
        created_at           timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_accrual_runs_frequency_check
          CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
        CONSTRAINT peo_leave_accrual_runs_trigger_check
          CHECK (triggered_by IN ('manual', 'scheduler'))
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_accrual_runs_workspace_idx ON peo_leave_accrual_runs (workspace_id, created_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_accruals (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        run_id         uuid REFERENCES peo_leave_accrual_runs(id),
        employee_id    uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id  uuid NOT NULL REFERENCES peo_leave_types(id),
        policy_id      uuid REFERENCES peo_leave_policies(id),
        days           numeric(6, 2) NOT NULL,
        accrual_date   date NOT NULL,
        period_key     text,
        description    text,
        created_by     uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_accruals_days_check CHECK (days <> 0)
      )
    `);
    // A scheduled period is credited once per employee+type; manual grants are free-form.
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_accruals_period_idx
        ON peo_leave_accruals (employee_id, leave_type_id, period_key)
        WHERE run_id IS NOT NULL
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_accruals_employee_idx ON peo_leave_accruals (employee_id, accrual_date DESC)`);
    await queryRunner.query(`CREATE INDEX peo_leave_accruals_workspace_idx ON peo_leave_accruals (workspace_id, accrual_date DESC)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_carryforwards (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id   uuid NOT NULL REFERENCES peo_leave_types(id),
        from_year       integer NOT NULL,
        to_year         integer NOT NULL,
        requested_days  numeric(6, 2) NOT NULL,
        days            numeric(6, 2) NOT NULL,
        status          text NOT NULL DEFAULT 'pending',
        is_automatic    boolean NOT NULL DEFAULT false,
        note            text,
        requested_by    uuid NOT NULL REFERENCES core_users(id),
        decided_by      uuid REFERENCES core_users(id),
        decided_at      timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_carryforwards_years_check CHECK (to_year = from_year + 1),
        CONSTRAINT peo_leave_carryforwards_days_check CHECK (requested_days > 0 AND days >= 0),
        CONSTRAINT peo_leave_carryforwards_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_carryforwards_open_idx
        ON peo_leave_carryforwards (employee_id, leave_type_id, from_year)
        WHERE status IN ('pending', 'approved')
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_carryforwards_workspace_idx ON peo_leave_carryforwards (workspace_id, status, created_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_encashments (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id     uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id   uuid NOT NULL REFERENCES peo_leave_types(id),
        year            integer NOT NULL,
        days            numeric(6, 2) NOT NULL,
        amount          numeric(14, 2),
        currency        text NOT NULL DEFAULT 'USD',
        status          text NOT NULL DEFAULT 'pending',
        note            text,
        decided_by      uuid REFERENCES core_users(id),
        decided_at      timestamptz,
        paid_at         timestamptz,
        payment_ref     text,
        created_by      uuid NOT NULL REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_encashments_days_check CHECK (days > 0),
        CONSTRAINT peo_leave_encashments_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'paid', 'cancelled'))
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_encashments_workspace_idx ON peo_leave_encashments (workspace_id, status, created_at DESC)`);
    await queryRunner.query(`CREATE INDEX peo_leave_encashments_employee_idx ON peo_leave_encashments (employee_id, created_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_comp_offs (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id      uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id    uuid NOT NULL REFERENCES peo_leave_types(id),
        worked_date      date NOT NULL,
        requested_days   numeric(4, 1) NOT NULL DEFAULT 1,
        days_credited    numeric(4, 1) NOT NULL DEFAULT 0,
        reason           text,
        status           text NOT NULL DEFAULT 'pending',
        expires_on       date,
        expired_days     numeric(4, 1) NOT NULL DEFAULT 0,
        decided_by       uuid REFERENCES core_users(id),
        decided_at       timestamptz,
        decision_note    text,
        created_by       uuid NOT NULL REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_comp_offs_days_check
          CHECK (requested_days > 0 AND requested_days <= 5 AND days_credited >= 0 AND expired_days >= 0),
        CONSTRAINT peo_leave_comp_offs_status_check
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_comp_offs_worked_idx
        ON peo_leave_comp_offs (employee_id, worked_date)
        WHERE status IN ('pending', 'approved')
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_comp_offs_workspace_idx ON peo_leave_comp_offs (workspace_id, status, created_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE peo_leave_expiry_reminders (
        id                  uuid PRIMARY KEY,
        workspace_id        uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id         uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id       uuid NOT NULL REFERENCES peo_leave_types(id),
        expiry_date         date NOT NULL,
        days_at_risk        numeric(6, 2) NOT NULL,
        days_until_expiry   integer NOT NULL,
        source              text NOT NULL DEFAULT 'year_end',
        notified            boolean NOT NULL DEFAULT false,
        reminded_at         timestamptz NOT NULL DEFAULT now(),
        created_by          uuid REFERENCES core_users(id),
        CONSTRAINT peo_leave_expiry_source_check CHECK (source IN ('year_end', 'comp_off', 'manual'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX peo_leave_expiry_reminders_unique_idx
        ON peo_leave_expiry_reminders (employee_id, leave_type_id, expiry_date, source)
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_expiry_reminders_workspace_idx ON peo_leave_expiry_reminders (workspace_id, expiry_date)`);

    // Every balance movement writes one ledger row (audit trail + statement).
    await queryRunner.query(`
      CREATE TABLE peo_leave_ledger (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        employee_id    uuid NOT NULL REFERENCES peo_employees(id),
        leave_type_id  uuid NOT NULL REFERENCES peo_leave_types(id),
        year           integer NOT NULL,
        entry_type     text NOT NULL,
        delta          numeric(7, 2) NOT NULL,
        balance_after  numeric(7, 2) NOT NULL,
        reference_type text,
        reference_id   uuid,
        note           text,
        actor_user_id  uuid REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT peo_leave_ledger_entry_check CHECK (entry_type IN (
          'allocation', 'accrual', 'adjustment', 'carry_in', 'carry_out', 'comp_off',
          'request_reserved', 'request_released', 'request_used', 'request_restored',
          'encashment_reserved', 'encashment_released', 'encashment_paid', 'expiry'))
      )
    `);
    await queryRunner.query(`CREATE INDEX peo_leave_ledger_employee_idx ON peo_leave_ledger (employee_id, leave_type_id, year, created_at DESC)`);
    await queryRunner.query(`CREATE INDEX peo_leave_ledger_workspace_idx ON peo_leave_ledger (workspace_id, created_at DESC)`);

    for (const table of TABLES) {
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [...TABLES].reverse()) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${table}`);
    }
  }
}

/** Creation order (parents first); `down` drops in reverse. */
const TABLES = [
  'peo_leave_settings',
  'peo_leave_types',
  'peo_leave_policies',
  'peo_leave_policy_entitlements',
  'peo_leave_balances',
  'peo_leave_requests',
  'peo_leave_approvals',
  'peo_leave_accrual_runs',
  'peo_leave_accruals',
  'peo_leave_carryforwards',
  'peo_leave_encashments',
  'peo_leave_comp_offs',
  'peo_leave_expiry_reminders',
  'peo_leave_ledger',
];
