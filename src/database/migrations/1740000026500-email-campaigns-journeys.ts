import type { MigrationInterface, QueryRunner } from 'typeorm';

export class EmailCampaignsJourneys1740000026500 implements MigrationInterface {
  name = 'EmailCampaignsJourneys1740000026500';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_email_campaigns (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        subject         text NOT NULL,
        body            text NOT NULL,
        from_name       text,
        list_id         uuid NOT NULL REFERENCES crm_contact_lists(id),
        status          text NOT NULL DEFAULT 'draft',
        scheduled_at    timestamptz,
        sent_at         timestamptz,
        queued_count    int NOT NULL DEFAULT 0,
        sent_count      int NOT NULL DEFAULT 0,
        skipped_count   int NOT NULL DEFAULT 0,
        failed_count    int NOT NULL DEFAULT 0,
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_email_campaigns_status_check
          CHECK (status IN ('draft','scheduled','sending','sent','paused','cancelled'))
      )
    `);
    await q(`CREATE INDEX crm_email_campaigns_workspace_idx ON crm_email_campaigns (workspace_id, updated_at DESC) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX crm_email_campaigns_due_idx ON crm_email_campaigns (status, scheduled_at) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_email_campaign_recipients (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        campaign_id     uuid NOT NULL REFERENCES crm_email_campaigns(id) ON DELETE CASCADE,
        contact_id      uuid NOT NULL REFERENCES crm_contacts(id),
        email           text NOT NULL DEFAULT '',
        status          text NOT NULL DEFAULT 'queued',
        skip_reason     text,
        error           text,
        attempts        int NOT NULL DEFAULT 0,
        sent_at         timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_email_campaign_recipients_status_check
          CHECK (status IN ('queued','sending','sent','failed','skipped','unsubscribed')),
        CONSTRAINT crm_email_campaign_recipients_unique UNIQUE (campaign_id, contact_id)
      )
    `);
    await q(`CREATE INDEX crm_email_campaign_recipients_queue_idx ON crm_email_campaign_recipients (status, campaign_id) WHERE status IN ('queued','sending')`);

    await q(`
      CREATE TABLE crm_journeys (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        name            text NOT NULL,
        status          text NOT NULL DEFAULT 'draft',
        created_by      uuid REFERENCES core_users(id),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        deleted_at      timestamptz,
        CONSTRAINT crm_journeys_status_check CHECK (status IN ('draft','active','paused','archived'))
      )
    `);
    await q(`CREATE INDEX crm_journeys_workspace_idx ON crm_journeys (workspace_id, updated_at DESC) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_journey_steps (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        journey_id      uuid NOT NULL REFERENCES crm_journeys(id) ON DELETE CASCADE,
        position        int NOT NULL,
        delay_days      int NOT NULL DEFAULT 0,
        subject         text NOT NULL,
        body            text NOT NULL,
        from_name       text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_journey_steps_delay_check CHECK (delay_days >= 0 AND delay_days <= 365),
        CONSTRAINT crm_journey_steps_position_unique UNIQUE (journey_id, position)
      )
    `);

    await q(`
      CREATE TABLE crm_journey_enrollments (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        journey_id      uuid NOT NULL REFERENCES crm_journeys(id) ON DELETE CASCADE,
        contact_id      uuid NOT NULL REFERENCES crm_contacts(id),
        status          text NOT NULL DEFAULT 'active',
        step_index      int NOT NULL DEFAULT 0,
        next_send_at    timestamptz,
        enrolled_at     timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_journey_enrollments_status_check
          CHECK (status IN ('active','completed','exited','unsubscribed')),
        CONSTRAINT crm_journey_enrollments_unique UNIQUE (journey_id, contact_id)
      )
    `);
    await q(`CREATE INDEX crm_journey_enrollments_due_idx ON crm_journey_enrollments (status, next_send_at) WHERE status = 'active'`);

    await q(`
      CREATE TABLE crm_journey_sends (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        enrollment_id   uuid NOT NULL REFERENCES crm_journey_enrollments(id) ON DELETE CASCADE,
        step_id         uuid NOT NULL REFERENCES crm_journey_steps(id),
        contact_id      uuid NOT NULL REFERENCES crm_contacts(id),
        email           text NOT NULL DEFAULT '',
        status          text NOT NULL,
        error           text,
        sent_at         timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_journey_sends_status_check CHECK (status IN ('sent','failed','skipped','unsubscribed')),
        CONSTRAINT crm_journey_sends_unique UNIQUE (enrollment_id, step_id)
      )
    `);

    await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON
      crm_email_campaigns, crm_email_campaign_recipients, crm_journeys, crm_journey_steps,
      crm_journey_enrollments, crm_journey_sends TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS crm_journey_sends`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_journey_enrollments`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_journey_steps`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_journeys`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_email_campaign_recipients`);
    await queryRunner.query(`DROP TABLE IF EXISTS crm_email_campaigns`);
  }
}
