import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cliff desks: MDM, browser controls, SIEM events, device health, IT alerts,
 * observability, admin lookup, access reviews, and app analytics.
 */
export class SuiteCliff1740000030700 implements MigrationInterface {
  name = 'SuiteCliff1740000030700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const table = (name: string, first: string, second: string) => `
      CREATE TABLE ${name} (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        ${first} text NOT NULL,
        ${second} text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `;

    await q(table('svc_mdm', 'device', 'policy'));
    await q(table('svc_browser_controls', 'profile', 'rule'));
    await q(table('svc_siem_events', 'source', 'event'));
    await q(table('svc_device_health', 'device', 'score'));
    await q(table('svc_it_alerts', 'source', 'alert'));
    await q(table('svc_observability', 'target', 'metric'));
    await q(table('wrk_admin_lookup', 'lookup', 'resource'));
    await q(table('peo_access_reviews', 'person', 'entitlement'));
    await q(table('ins_app_analytics', 'app', 'event'));

    await q(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            svc_mdm, svc_browser_controls, svc_siem_events, svc_device_health,
            svc_it_alerts, svc_observability, wrk_admin_lookup, peo_access_reviews,
            ins_app_analytics
          TO zinx_app;
        END IF;
      END $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q('DROP TABLE IF EXISTS ins_app_analytics');
    await q('DROP TABLE IF EXISTS peo_access_reviews');
    await q('DROP TABLE IF EXISTS wrk_admin_lookup');
    await q('DROP TABLE IF EXISTS svc_observability');
    await q('DROP TABLE IF EXISTS svc_it_alerts');
    await q('DROP TABLE IF EXISTS svc_device_health');
    await q('DROP TABLE IF EXISTS svc_siem_events');
    await q('DROP TABLE IF EXISTS svc_browser_controls');
    await q('DROP TABLE IF EXISTS svc_mdm');
  }
}
