import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Service desk ↔ Work: tickets escalated into project tasks, and time logged against tickets
 * that can be billed to the customer. A time entry counts as billed while its invoice is not
 * void, so voiding the invoice in Sales puts the hours back in the billing queue.
 */
export class ServiceEscalationTime1740000022000 implements MigrationInterface {
  name = 'ServiceEscalationTime1740000022000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE svc_ticket_tasks (
        ticket_id     uuid NOT NULL REFERENCES svc_tickets(id) ON DELETE CASCADE,
        task_id       uuid NOT NULL REFERENCES prj_tasks(id),
        project_id    uuid NOT NULL REFERENCES prj_projects(id),
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        created_by    uuid REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (ticket_id, task_id)
      )
    `);
    await q(`CREATE INDEX svc_ticket_tasks_task_idx ON svc_ticket_tasks (task_id)`);

    await q(`
      CREATE TABLE svc_time_entries (
        id               uuid PRIMARY KEY,
        organization_id  uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        ticket_id        uuid NOT NULL REFERENCES svc_tickets(id),
        user_id          uuid NOT NULL REFERENCES core_users(id),
        work_date        date NOT NULL,
        minutes          integer NOT NULL,
        description      text,
        billable         boolean NOT NULL DEFAULT true,
        rate             numeric(12,2),
        invoice_id       uuid REFERENCES crm_invoices(id),
        created_at       timestamptz NOT NULL DEFAULT now(),
        deleted_at       timestamptz,
        CONSTRAINT svc_time_entries_minutes_check CHECK (minutes BETWEEN 1 AND 1440),
        CONSTRAINT svc_time_entries_rate_check CHECK (rate IS NULL OR rate >= 0),
        CONSTRAINT svc_time_entries_billable_rate_check CHECK (NOT billable OR rate IS NOT NULL)
      )
    `);
    await q(`CREATE INDEX svc_time_entries_ticket_idx ON svc_time_entries (ticket_id, work_date) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX svc_time_entries_ws_idx ON svc_time_entries (workspace_id, billable) WHERE deleted_at IS NULL`);
    await q(`CREATE INDEX svc_time_entries_invoice_idx ON svc_time_entries (invoice_id) WHERE invoice_id IS NOT NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON svc_ticket_tasks, svc_time_entries TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS svc_time_entries`);
    await queryRunner.query(`DROP TABLE IF EXISTS svc_ticket_tasks`);
  }
}
