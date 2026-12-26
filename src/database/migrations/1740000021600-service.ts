import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Service (`svc`): customer service desk. Tickets raised by CRM accounts (or anonymous
 * requesters), worked through a timeline of replies and internal notes, measured against
 * SLA policies per priority, and answered with knowledge base articles.
 */
export class Service1740000021600 implements MigrationInterface {
  name = 'Service1740000021600';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE svc_sla_policies (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        name             text NOT NULL,
        description      text,
        is_default       boolean NOT NULL DEFAULT false,
        company_ids      uuid[] NOT NULL DEFAULT '{}',
        is_active        boolean NOT NULL DEFAULT true,
        created_by       uuid REFERENCES core_users(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_sla_policies_name_idx ON svc_sla_policies (workspace_id, lower(name)) WHERE deleted_at IS NULL`);
    await q(`CREATE UNIQUE INDEX svc_sla_policies_default_idx ON svc_sla_policies (workspace_id) WHERE is_default AND deleted_at IS NULL`);
    await q(`CREATE INDEX svc_sla_policies_companies_idx ON svc_sla_policies USING gin (company_ids)`);

    await q(`
      CREATE TABLE svc_sla_targets (
        policy_id                uuid NOT NULL REFERENCES svc_sla_policies(id) ON DELETE CASCADE,
        priority                 text NOT NULL,
        first_response_minutes   integer NOT NULL,
        resolution_minutes       integer NOT NULL,
        PRIMARY KEY (policy_id, priority),
        CONSTRAINT svc_sla_targets_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT svc_sla_targets_minutes_check CHECK (first_response_minutes > 0 AND resolution_minutes >= first_response_minutes)
      )
    `);

    await q(`
      CREATE TABLE svc_tickets (
        id                      uuid PRIMARY KEY,
        organization_id         uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id            uuid NOT NULL REFERENCES core_workspaces(id),
        number                  text NOT NULL,
        subject                 text NOT NULL,
        description             text,
        status                  text NOT NULL DEFAULT 'new',
        priority                text NOT NULL DEFAULT 'normal',
        channel                 text NOT NULL DEFAULT 'email',
        category                text,
        tags                    text[] NOT NULL DEFAULT '{}',
        company_id              uuid REFERENCES crm_companies(id),
        contact_id              uuid REFERENCES crm_contacts(id),
        requester_name          text,
        requester_email         text,
        assignee_id             uuid REFERENCES core_users(id),
        sales_order_id          uuid REFERENCES sls_orders(id),
        item_id                 uuid REFERENCES scm_items(id),
        sla_policy_id           uuid REFERENCES svc_sla_policies(id),
        first_response_due_at   timestamptz,
        resolution_due_at       timestamptz,
        first_responded_at      timestamptz,
        paused_at               timestamptz,
        paused_minutes          integer NOT NULL DEFAULT 0,
        resolved_at             timestamptz,
        closed_at               timestamptz,
        satisfaction            smallint,
        satisfaction_comment    text,
        created_by              uuid REFERENCES core_users(id),
        created_at              timestamptz NOT NULL DEFAULT now(),
        updated_at              timestamptz NOT NULL DEFAULT now(),
        deleted_at              timestamptz,
        CONSTRAINT svc_tickets_status_check CHECK (status IN ('new','open','pending','resolved','closed')),
        CONSTRAINT svc_tickets_priority_check CHECK (priority IN ('low','normal','high','urgent')),
        CONSTRAINT svc_tickets_channel_check CHECK (channel IN ('email','phone','portal','chat','walk_in','other')),
        CONSTRAINT svc_tickets_satisfaction_check CHECK (satisfaction IS NULL OR satisfaction BETWEEN 1 AND 5),
        CONSTRAINT svc_tickets_requester_check CHECK (company_id IS NOT NULL OR contact_id IS NOT NULL OR requester_email IS NOT NULL OR requester_name IS NOT NULL)
      )
    `);
    await q(`CREATE UNIQUE INDEX svc_tickets_number_idx ON svc_tickets (workspace_id, number)`);
    await q(`CREATE INDEX svc_tickets_queue_idx ON svc_tickets (workspace_id, status, priority) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX svc_tickets_assignee_idx ON svc_tickets (assignee_id, status) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX svc_tickets_company_idx ON svc_tickets (company_id) WHERE company_id IS NOT NULL`);
    await q(`CREATE INDEX svc_tickets_created_idx ON svc_tickets (workspace_id, created_at)`);

    await q(`
      CREATE TABLE svc_ticket_events (
        id            uuid PRIMARY KEY,
        ticket_id     uuid NOT NULL REFERENCES svc_tickets(id) ON DELETE CASCADE,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        kind          text NOT NULL,
        body          text,
        data          jsonb NOT NULL DEFAULT '{}',
        author_id     uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT svc_ticket_events_kind_check CHECK (kind IN ('reply','note','status','assignment','priority','sla','link','rating'))
      )
    `);
    await q(`CREATE INDEX svc_ticket_events_ticket_idx ON svc_ticket_events (ticket_id, created_at)`);

    await q(`
      CREATE TABLE svc_kb_articles (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        title            text NOT NULL,
        summary          text,
        body             text NOT NULL DEFAULT '',
        category         text,
        tags             text[] NOT NULL DEFAULT '{}',
        visibility       text NOT NULL DEFAULT 'internal',
        status           text NOT NULL DEFAULT 'draft',
        views            integer NOT NULL DEFAULT 0,
        helpful          integer NOT NULL DEFAULT 0,
        not_helpful      integer NOT NULL DEFAULT 0,
        author_id        uuid REFERENCES core_users(id),
        published_at     timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT svc_kb_articles_visibility_check CHECK (visibility IN ('internal','public')),
        CONSTRAINT svc_kb_articles_status_check CHECK (status IN ('draft','published','archived'))
      )
    `);
    await q(`CREATE INDEX svc_kb_articles_list_idx ON svc_kb_articles (workspace_id, status, updated_at DESC) WHERE deleted_at IS NULL`);
    await q(`
      CREATE INDEX svc_kb_articles_search_idx ON svc_kb_articles
        USING gin (to_tsvector('simple', title || ' ' || coalesce(summary, '') || ' ' || body))
    `);

    await q(`
      CREATE TABLE svc_ticket_articles (
        ticket_id   uuid NOT NULL REFERENCES svc_tickets(id) ON DELETE CASCADE,
        article_id  uuid NOT NULL REFERENCES svc_kb_articles(id) ON DELETE CASCADE,
        linked_by   uuid REFERENCES core_users(id),
        created_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (ticket_id, article_id)
      )
    `);
    await q(`CREATE INDEX svc_ticket_articles_article_idx ON svc_ticket_articles (article_id)`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON svc_sla_policies, svc_sla_targets, svc_tickets, svc_ticket_events,
            svc_kb_articles, svc_ticket_articles TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS svc_ticket_articles`);
    await q(`DROP TABLE IF EXISTS svc_kb_articles`);
    await q(`DROP TABLE IF EXISTS svc_ticket_events`);
    await q(`DROP TABLE IF EXISTS svc_tickets`);
    await q(`DROP TABLE IF EXISTS svc_sla_targets`);
    await q(`DROP TABLE IF EXISTS svc_sla_policies`);
  }
}
