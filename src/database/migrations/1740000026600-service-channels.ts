import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ServiceChannels1740000026600 implements MigrationInterface {
  name = 'ServiceChannels1740000026600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE svc_channel_settings (
        workspace_id          uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id       uuid NOT NULL REFERENCES core_organizations(id),
        support_address       text,
        inbound_enabled       boolean NOT NULL DEFAULT false,
        inbound_secret_hash   text,
        ack_enabled           boolean NOT NULL DEFAULT false,
        chat_enabled          boolean NOT NULL DEFAULT false,
        chat_greeting         text NOT NULL DEFAULT 'Hi, how can we help?',
        csat_enabled          boolean NOT NULL DEFAULT true,
        updated_at            timestamptz NOT NULL DEFAULT now(),
        updated_by            uuid REFERENCES core_users(id)
      )
    `);

    await q(`
      CREATE TABLE svc_inbound_emails (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        message_id      text,
        in_reply_to     text,
        from_email      text NOT NULL,
        from_name       text,
        to_address      text,
        subject         text NOT NULL,
        body            text NOT NULL,
        ticket_id       uuid REFERENCES svc_tickets(id),
        status          text NOT NULL,
        error           text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT svc_inbound_emails_status_check CHECK (status IN ('created','replied','duplicate','rejected'))
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_inbound_emails_message_idx ON svc_inbound_emails (workspace_id, message_id) WHERE message_id IS NOT NULL`);
    await q(`CREATE INDEX svc_inbound_emails_list_idx ON svc_inbound_emails (workspace_id, created_at DESC)`);

    await q(`
      CREATE TABLE svc_chat_sessions (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        organization_id   uuid NOT NULL REFERENCES core_organizations(id),
        visitor_name      text NOT NULL,
        visitor_email     text NOT NULL,
        token_hash        text NOT NULL,
        status            text NOT NULL DEFAULT 'waiting',
        assignee_id       uuid REFERENCES core_users(id),
        ticket_id         uuid REFERENCES svc_tickets(id),
        last_message_at   timestamptz NOT NULL DEFAULT now(),
        created_at        timestamptz NOT NULL DEFAULT now(),
        closed_at         timestamptz,
        CONSTRAINT svc_chat_sessions_status_check CHECK (status IN ('waiting','active','closed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_chat_sessions_token_idx ON svc_chat_sessions (token_hash)`);
    await q(`CREATE INDEX svc_chat_sessions_queue_idx ON svc_chat_sessions (workspace_id, status, last_message_at DESC)`);

    await q(`
      CREATE TABLE svc_chat_messages (
        id              uuid PRIMARY KEY,
        session_id      uuid NOT NULL REFERENCES svc_chat_sessions(id) ON DELETE CASCADE,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        author          text NOT NULL,
        author_id       uuid REFERENCES core_users(id),
        body            text NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT svc_chat_messages_author_check CHECK (author IN ('visitor','agent','system'))
      )
    `);
    await q(`CREATE INDEX svc_chat_messages_session_idx ON svc_chat_messages (session_id, created_at)`);

    await q(`
      CREATE TABLE svc_csat_surveys (
        id              uuid PRIMARY KEY,
        workspace_id    uuid NOT NULL REFERENCES core_workspaces(id),
        ticket_id       uuid NOT NULL REFERENCES svc_tickets(id),
        email           text NOT NULL,
        status          text NOT NULL,
        score           integer,
        comment         text,
        error           text,
        sent_at         timestamptz,
        responded_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT svc_csat_surveys_status_check CHECK (status IN ('pending','sent','responded','failed','skipped')),
        CONSTRAINT svc_csat_surveys_score_check CHECK (score IS NULL OR score BETWEEN 1 AND 5),
        CONSTRAINT svc_csat_surveys_ticket_unique UNIQUE (ticket_id)
      )
    `);
    await q(`CREATE INDEX svc_csat_surveys_list_idx ON svc_csat_surveys (workspace_id, created_at DESC)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            svc_channel_settings, svc_inbound_emails, svc_chat_sessions, svc_chat_messages, svc_csat_surveys
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS svc_csat_surveys`);
    await q(`DROP TABLE IF EXISTS svc_chat_messages`);
    await q(`DROP TABLE IF EXISTS svc_chat_sessions`);
    await q(`DROP TABLE IF EXISTS svc_inbound_emails`);
    await q(`DROP TABLE IF EXISTS svc_channel_settings`);
  }
}
