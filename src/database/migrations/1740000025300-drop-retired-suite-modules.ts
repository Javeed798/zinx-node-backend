import type { MigrationInterface, QueryRunner } from 'typeorm';

const RETIRED_KEYS = [
  'fsm', 'apt', 'lch', 'flt', 'rnt', 'svy', 'clm', 'mkt',
  'sgn', 'rma', 'evt', 'vis', 'blg', 'mbs', 'wty', 'dms', 'lrn', 'gft',
  'frm', 'rom', 'lnc', 'pln', 'ida', 'plm', 'soc', 'sft',
] as const;

const KEEP_KEYS = [
  'aut', 'wrk', 'crm', 'peo', 'svc', 'fin', 'ins', 'scm', 'mfg', 'sls', 'pos', 'shp',
] as const;

const RETIRED_TABLES = [
  'sft_incidents',
  'soc_posts',
  'plm_changes',
  'ida_votes',
  'ida_ideas',
  'pln_slots',
  'pln_resources',
  'lnc_orders',
  'lnc_dishes',
  'rom_bookings',
  'rom_rooms',
  'frm_posts',
  'frm_threads',
  'gft_coupons',
  'gft_cards',
  'lrn_enrollments',
  'lrn_lessons',
  'lrn_courses',
  'dms_files',
  'dms_folders',
  'wty_claims',
  'wty_records',
  'mbs_members',
  'mbs_plans',
  'blg_posts',
  'vis_visits',
  'evt_registrations',
  'evt_events',
  'rma_orders',
  'sgn_signers',
  'sgn_envelopes',
  'mkt_sends',
  'mkt_audience_members',
  'mkt_audiences',
  'mkt_page_leads',
  'mkt_pages',
  'clm_contracts',
  'svy_responses',
  'svy_surveys',
  'rnt_bookings',
  'rnt_items',
  'flt_maintenance',
  'flt_fuel',
  'flt_vehicles',
  'lch_messages',
  'lch_conversations',
  'lch_settings',
  'apt_bookings',
  'apt_types',
  'fsm_work_order_events',
  'fsm_work_orders',
  'fsm_technicians',
] as const;

const RETIRED_NAV_ROOTS = [
  'field',
  'appointments',
  'livechat',
  'marketing',
  'surveys',
  'contracts',
  'fleet',
  'rentals',
  'sign',
  'repairs',
  'events',
  'visitors',
  'blog',
  'memberships',
  'warranty',
  'documents',
  'learn',
  'gifts',
  'forum',
  'rooms',
  'lunch',
  'planning',
  'ideas',
  'plm',
  'social',
  'safety',
] as const;

export class DropRetiredSuiteModules1740000025300 implements MigrationInterface {
  name = 'DropRetiredSuiteModules1740000025300';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    const retiredKeys = RETIRED_KEYS.map((k) => `'${k}'`).join(',');
    const keepKeys = KEEP_KEYS.map((k) => `'${k}'`).join(',');

    for (const table of RETIRED_TABLES) {
      await q(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }

    await q(`DELETE FROM billing_plan_products WHERE product_key IN (${retiredKeys})`);
    await q(`DELETE FROM core_workspace_products WHERE product_key IN (${retiredKeys})`);
    await q(`ALTER TABLE core_workspace_products DROP CONSTRAINT IF EXISTS core_workspace_products_key_check`);
    await q(`
      ALTER TABLE core_workspace_products ADD CONSTRAINT core_workspace_products_key_check
        CHECK (product_key IN (${keepKeys}))
    `);

    await q(`
      UPDATE billing_plans SET features = '["Everything in Growth","Finance","Service desk","75 seats"]'::jsonb
       WHERE id = 'scale'
    `);
    await q(`
      UPDATE billing_plans SET features = '["Everything in Scale","Supply chain and manufacturing","Point of sale and storefront","250 seats"]'::jsonb
       WHERE id = 'enterprise'
    `);

    const navMatch = RETIRED_NAV_ROOTS.map((slug) => `slug = '${slug}' OR slug LIKE '${slug}.%'`).join(' OR ');
    await q(`
      UPDATE core_nav_nodes
         SET is_active = false, deleted_at = COALESCE(deleted_at, now()), updated_at = now()
       WHERE deleted_at IS NULL AND (${navMatch})
    `);
    await q(`
      DELETE FROM core_role_nav_grants
       WHERE nav_node_id IN (
         SELECT id FROM core_nav_nodes WHERE ${navMatch}
       )
    `);
    await q(`
      DELETE FROM core_user_nav_grants
       WHERE nav_node_id IN (
         SELECT id FROM core_nav_nodes WHERE ${navMatch}
       )
    `);
  }

  async down(): Promise<void> {
    // Retired suite modules are not restored.
  }
}
