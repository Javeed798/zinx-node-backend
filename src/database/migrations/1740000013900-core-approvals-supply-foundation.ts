import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Generic approval engine (core_approval_*) shared by every module, plus the
 * Supply Chain foundation: product entitlement, settings, document numbering,
 * immutable audit log, attachments and automation rules.
 */
export class CoreApprovalsSupplyFoundation1740000013900 implements MigrationInterface {
  name = 'CoreApprovalsSupplyFoundation1740000013900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE OR REPLACE FUNCTION zinx_forbid_mutation() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION '% is append-only; % is not allowed', TG_TABLE_NAME, TG_OP
          USING ERRCODE = 'restrict_violation';
      END;
      $$ LANGUAGE plpgsql
    `);

    // --- Product entitlement ------------------------------------------------
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins','scm'))
    `);
    // A workspace with no product rows sees every product; adding one row would hide the rest.
    await q(`
      INSERT INTO core_workspace_products (workspace_id, product_key, tier)
      SELECT w.id, 'scm', 'standard' FROM core_workspaces w
       WHERE EXISTS (SELECT 1 FROM core_workspace_products p WHERE p.workspace_id = w.id)
      ON CONFLICT DO NOTHING
    `);

    // --- Approval engine ----------------------------------------------------
    await q(`
      CREATE TABLE core_approval_policies (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        entity_type      text NOT NULL,
        name             text NOT NULL,
        description      text,
        priority         integer NOT NULL DEFAULT 100,
        conditions       jsonb NOT NULL DEFAULT '[]'::jsonb,
        steps            jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_active        boolean NOT NULL DEFAULT true,
        is_default       boolean NOT NULL DEFAULT false,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz
      )
    `);
    await q(`CREATE INDEX core_approval_policies_lookup_idx ON core_approval_policies (workspace_id, entity_type, priority) WHERE deleted_at IS NULL AND is_active`);

    await q(`
      CREATE TABLE core_approval_requests (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        entity_type      text NOT NULL,
        entity_id        uuid NOT NULL,
        entity_ref       text,
        title            text NOT NULL,
        amount           numeric(18,2),
        currency         text,
        context          jsonb NOT NULL DEFAULT '{}'::jsonb,
        policy_id        uuid REFERENCES core_approval_policies(id),
        policy_name      text,
        status           text NOT NULL DEFAULT 'pending',
        current_step     integer NOT NULL DEFAULT 0,
        revision         integer NOT NULL DEFAULT 1,
        action_url       text,
        requested_by     uuid NOT NULL REFERENCES core_users(id),
        requested_at     timestamptz NOT NULL DEFAULT now(),
        decided_at       timestamptz,
        decided_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_approval_requests_status_check
          CHECK (status IN ('pending','approved','rejected','returned','cancelled'))
      )
    `);
    await q(`CREATE UNIQUE INDEX core_approval_requests_open_idx ON core_approval_requests (entity_type, entity_id) WHERE status = 'pending'`);
    await q(`CREATE INDEX core_approval_requests_entity_idx ON core_approval_requests (entity_type, entity_id, created_at DESC)`);
    await q(`CREATE INDEX core_approval_requests_ws_idx ON core_approval_requests (workspace_id, status, requested_at DESC)`);

    await q(`
      CREATE TABLE core_approval_steps (
        id             uuid PRIMARY KEY,
        request_id     uuid NOT NULL REFERENCES core_approval_requests(id) ON DELETE CASCADE,
        position       integer NOT NULL,
        name           text NOT NULL,
        mode           text NOT NULL DEFAULT 'any',
        status         text NOT NULL DEFAULT 'waiting',
        sla_hours      integer,
        due_at         timestamptz,
        escalate_to    jsonb,
        escalated_at   timestamptz,
        activated_at   timestamptz,
        completed_at   timestamptz,
        CONSTRAINT core_approval_steps_mode_check CHECK (mode IN ('any','all')),
        CONSTRAINT core_approval_steps_status_check
          CHECK (status IN ('waiting','pending','approved','rejected','skipped','cancelled')),
        CONSTRAINT core_approval_steps_position_key UNIQUE (request_id, position)
      )
    `);
    await q(`CREATE INDEX core_approval_steps_due_idx ON core_approval_steps (due_at) WHERE status = 'pending' AND escalated_at IS NULL`);

    await q(`
      CREATE TABLE core_approval_step_approvers (
        id              uuid PRIMARY KEY,
        step_id         uuid NOT NULL REFERENCES core_approval_steps(id) ON DELETE CASCADE,
        request_id      uuid NOT NULL REFERENCES core_approval_requests(id) ON DELETE CASCADE,
        user_id         uuid NOT NULL REFERENCES core_users(id),
        status          text NOT NULL DEFAULT 'pending',
        delegated_from  uuid REFERENCES core_users(id),
        source          text NOT NULL DEFAULT 'policy',
        decided_at      timestamptz,
        comment         text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_approval_step_approvers_status_check
          CHECK (status IN ('pending','approved','rejected','delegated','superseded')),
        CONSTRAINT core_approval_step_approvers_key UNIQUE (step_id, user_id)
      )
    `);
    await q(`CREATE INDEX core_approval_step_approvers_inbox_idx ON core_approval_step_approvers (user_id, status)`);

    await q(`
      CREATE TABLE core_approval_actions (
        id          uuid PRIMARY KEY,
        request_id  uuid NOT NULL REFERENCES core_approval_requests(id) ON DELETE CASCADE,
        step_id     uuid REFERENCES core_approval_steps(id) ON DELETE CASCADE,
        actor_id    uuid REFERENCES core_users(id),
        action      text NOT NULL,
        comment     text,
        data        jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_approval_actions_action_check CHECK (action IN
          ('submitted','resubmitted','approved','rejected','returned','delegated','escalated','cancelled','commented','auto_approved','step_activated'))
      )
    `);
    await q(`CREATE INDEX core_approval_actions_request_idx ON core_approval_actions (request_id, created_at)`);
    await q(`CREATE TRIGGER core_approval_actions_immutable BEFORE UPDATE ON core_approval_actions FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE core_approval_delegations (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        delegator_id  uuid NOT NULL REFERENCES core_users(id),
        delegate_id   uuid NOT NULL REFERENCES core_users(id),
        entity_type   text,
        starts_on     date NOT NULL,
        ends_on       date NOT NULL,
        reason        text,
        is_active     boolean NOT NULL DEFAULT true,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT core_approval_delegations_self_check CHECK (delegator_id <> delegate_id),
        CONSTRAINT core_approval_delegations_range_check CHECK (ends_on >= starts_on)
      )
    `);
    await q(`CREATE INDEX core_approval_delegations_lookup_idx ON core_approval_delegations (workspace_id, delegator_id) WHERE is_active`);

    // --- Supply foundation --------------------------------------------------
    await q(`
      CREATE TABLE scm_settings (
        workspace_id            uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id         uuid NOT NULL REFERENCES core_organizations(id),
        base_currency           text NOT NULL DEFAULT 'USD',
        valuation_method        text NOT NULL DEFAULT 'weighted_average',
        allow_negative_stock    boolean NOT NULL DEFAULT false,
        require_inspection      boolean NOT NULL DEFAULT true,
        qty_tolerance_pct       numeric(6,2) NOT NULL DEFAULT 0,
        price_tolerance_pct     numeric(6,2) NOT NULL DEFAULT 2,
        reservation_ttl_days    integer NOT NULL DEFAULT 14,
        budget_control          text NOT NULL DEFAULT 'warn',
        vendor_registration_key text NOT NULL,
        vendor_registration_open boolean NOT NULL DEFAULT true,
        prefixes                jsonb NOT NULL DEFAULT '{}'::jsonb,
        extra                   jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_by              uuid REFERENCES core_users(id),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_settings_valuation_check CHECK (valuation_method IN ('fifo','weighted_average','standard')),
        CONSTRAINT scm_settings_budget_check CHECK (budget_control IN ('none','warn','block'))
      )
    `);
    await q(`CREATE UNIQUE INDEX scm_settings_registration_key_idx ON scm_settings (vendor_registration_key)`);

    await q(`
      CREATE TABLE scm_sequences (
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        doc_type         text NOT NULL,
        next_value       bigint NOT NULL DEFAULT 1,
        updated_at       timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (organization_id, doc_type)
      )
    `);

    await q(`
      CREATE TABLE scm_audit_log (
        id            uuid PRIMARY KEY,
        organization_id uuid REFERENCES core_organizations(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        actor_type    text NOT NULL DEFAULT 'user',
        actor_id      uuid,
        entity        text NOT NULL,
        entity_id     uuid,
        entity_ref    text,
        action        text NOT NULL,
        data          jsonb NOT NULL DEFAULT '{}'::jsonb,
        ip            text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_audit_log_actor_check CHECK (actor_type IN ('user','vendor','system'))
      )
    `);
    await q(`CREATE INDEX scm_audit_log_entity_idx ON scm_audit_log (workspace_id, entity, entity_id, created_at DESC)`);
    await q(`CREATE INDEX scm_audit_log_ws_idx ON scm_audit_log (workspace_id, created_at DESC)`);
    await q(`CREATE TRIGGER scm_audit_log_immutable BEFORE UPDATE OR DELETE ON scm_audit_log FOR EACH ROW EXECUTE FUNCTION zinx_forbid_mutation()`);

    await q(`
      CREATE TABLE scm_attachments (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        entity           text NOT NULL,
        entity_id        uuid NOT NULL,
        kind             text NOT NULL DEFAULT 'document',
        file_name        text NOT NULL,
        mime_type        text NOT NULL,
        size_bytes       bigint NOT NULL,
        storage_key      text NOT NULL,
        uploaded_by      uuid REFERENCES core_users(id),
        uploaded_by_kind text NOT NULL DEFAULT 'user',
        created_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT scm_attachments_kind_check CHECK (kind IN
          ('document','photo','specification','delivery_note','invoice','quotation','contract','certificate','acknowledgement','other'))
      )
    `);
    await q(`CREATE INDEX scm_attachments_entity_idx ON scm_attachments (workspace_id, entity, entity_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE scm_automation_rules (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        rule_key      text NOT NULL,
        name          text NOT NULL,
        description   text,
        is_enabled    boolean NOT NULL DEFAULT true,
        config        jsonb NOT NULL DEFAULT '{}'::jsonb,
        last_run_at   timestamptz,
        last_result   jsonb,
        updated_by    uuid REFERENCES core_users(id),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_automation_rules_key UNIQUE (workspace_id, rule_key)
      )
    `);

    await q(`
      CREATE TABLE scm_reminder_log (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        rule_key      text NOT NULL,
        entity_id     uuid NOT NULL,
        bucket        text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT scm_reminder_log_key UNIQUE (rule_key, entity_id, bucket)
      )
    `);

    for (const table of [
      'core_approval_policies',
      'core_approval_requests',
      'core_approval_steps',
      'core_approval_step_approvers',
      'core_approval_delegations',
      'scm_settings',
      'scm_sequences',
      'scm_attachments',
      'scm_automation_rules',
      'scm_reminder_log',
    ]) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO zinx_app`);
    }
    await q(`GRANT SELECT, INSERT ON core_approval_actions TO zinx_app`);
    await q(`GRANT SELECT, INSERT ON scm_audit_log TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    for (const table of [
      'scm_reminder_log',
      'scm_automation_rules',
      'scm_attachments',
      'scm_audit_log',
      'scm_sequences',
      'scm_settings',
      'core_approval_delegations',
      'core_approval_actions',
      'core_approval_step_approvers',
      'core_approval_steps',
      'core_approval_requests',
      'core_approval_policies',
    ]) {
      await q(`DROP TABLE IF EXISTS ${table}`);
    }
    await q(`DELETE FROM core_workspace_products WHERE product_key = 'scm'`);
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN ('aut','wrk','crm','peo','svc','fin','ins'))
    `);
    await q(`DROP FUNCTION IF EXISTS zinx_forbid_mutation()`);
  }
}
