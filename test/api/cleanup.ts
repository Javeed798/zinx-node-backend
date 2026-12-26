import type pg from 'pg';

/** Every user the API suite creates uses this domain, so leftovers from crashed runs are found too. */
export const TEST_EMAIL_DOMAIN = 'api.e2e.test';
/** Every workspace the API suite creates (seeded or through the API) uses this slug prefix. */
export const TEST_SLUG_PREFIX = 'e2e-api-';
/** Org-scoped catalog rows (roles, nav nodes) use this slug prefix; options use the name prefix. */
export const TEST_ROLE_SLUG_PREFIX = 'e2e-';
export const TEST_OPTION_NAME_PREFIX = 'E2E ';

/**
 * Hard-deletes everything the API suite created: test workspaces and all rows keyed to them,
 * test users and every row that references them, and the org-scoped roles, options and nav
 * nodes the suite tags with its prefixes. FK triggers are off for the transaction so the order
 * of deletes does not matter and append-only tables can be cleared.
 */
export async function cleanupApiTestData(db: pg.Pool): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL session_replication_role = replica`);

    const users = (
      await client.query<{ id: string }>(`SELECT id FROM core_users WHERE email LIKE $1`, [`%@${TEST_EMAIL_DOMAIN}`])
    ).rows.map((r) => r.id);
    const workspaces = (
      await client.query<{ id: string }>(`SELECT id FROM core_workspaces WHERE slug LIKE $1`, [`${TEST_SLUG_PREFIX}%`])
    ).rows.map((r) => r.id);

    if (workspaces.length > 0) {
      const wsTables = (
        await client.query<{ t: string }>(
          `SELECT c.table_name AS t FROM information_schema.columns c
             JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
            WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id' AND t.table_type = 'BASE TABLE'`,
        )
      ).rows.map((r) => r.t);
      // Child tables (tasks, lines, versions…) are keyed through a parent that carries workspace_id.
      const children = await client.query<{ child: string; col: string; parent: string }>(
        `SELECT cl.relname AS child, a.attname AS col, pl.relname AS parent
           FROM pg_constraint k
           JOIN pg_class cl ON cl.oid = k.conrelid JOIN pg_class pl ON pl.oid = k.confrelid
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
          WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1
            AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = cl.relname AND c.column_name = 'workspace_id')
            AND EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = pl.relname AND c.column_name = 'workspace_id')
            AND pl.relname <> 'core_workspaces'`,
      );
      for (const c of children.rows) {
        await client.query(
          `DELETE FROM "${c.child}" WHERE "${c.col}" IN (SELECT id FROM "${c.parent}" WHERE workspace_id = ANY($1::uuid[]))`,
          [workspaces],
        );
      }
      for (const t of wsTables) {
        if (t !== 'core_workspaces') await client.query(`DELETE FROM "${t}" WHERE workspace_id = ANY($1::uuid[])`, [workspaces]);
      }
      await client.query(`UPDATE core_users SET last_workspace_id = NULL WHERE last_workspace_id = ANY($1::uuid[])`, [workspaces]);
      await client.query(`DELETE FROM core_workspaces WHERE id = ANY($1::uuid[])`, [workspaces]);
    }

    const roles = (
      await client.query<{ id: string }>(`SELECT id FROM core_roles WHERE slug LIKE $1 AND organization_id IS NOT NULL`, [
        `${TEST_ROLE_SLUG_PREFIX}%`,
      ])
    ).rows.map((r) => r.id);
    if (roles.length > 0) {
      await client.query(`DELETE FROM core_role_nav_grants WHERE role_id = ANY($1::uuid[])`, [roles]);
      await client.query(`DELETE FROM core_user_roles WHERE role_id = ANY($1::uuid[])`, [roles]);
      await client.query(`DELETE FROM core_roles WHERE id = ANY($1::uuid[])`, [roles]);
    }

    const navNodes = (
      await client.query<{ id: string }>(`SELECT id FROM core_nav_nodes WHERE slug LIKE $1`, [`${TEST_ROLE_SLUG_PREFIX}%`])
    ).rows.map((r) => r.id);
    if (navNodes.length > 0) {
      await client.query(`DELETE FROM core_role_nav_grants WHERE nav_node_id = ANY($1::uuid[])`, [navNodes]);
      await client.query(`DELETE FROM core_user_nav_grants WHERE nav_node_id = ANY($1::uuid[])`, [navNodes]);
      await client.query(`DELETE FROM core_nav_nodes WHERE id = ANY($1::uuid[])`, [navNodes]);
    }

    await client.query(`DELETE FROM cfg_options WHERE name LIKE $1 AND organization_id IS NOT NULL`, [`${TEST_OPTION_NAME_PREFIX}%`]);

    // Careers accounts are global (not keyed to a workspace).
    const candidates = (
      await client.query<{ id: string }>(`SELECT id FROM ats_candidate_accounts WHERE lower(email) LIKE $1`, [`%@${TEST_EMAIL_DOMAIN}`])
    ).rows.map((r) => r.id);
    if (candidates.length > 0) {
      const candidateRefs = (
        await client.query<{ t: string; col: string }>(
          `SELECT cl.relname AS t, a.attname AS col FROM pg_constraint k JOIN pg_class cl ON cl.oid = k.conrelid
             JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
            WHERE k.contype = 'f' AND k.confrelid = 'ats_candidate_accounts'::regclass AND array_length(k.conkey, 1) = 1`,
        )
      ).rows;
      for (const c of candidateRefs) await client.query(`DELETE FROM "${c.t}" WHERE "${c.col}" = ANY($1::uuid[])`, [candidates]);
      await client.query(`DELETE FROM ats_candidate_accounts WHERE id = ANY($1::uuid[])`, [candidates]);
    }

    if (users.length > 0) {
      const userRefs = (
        await client.query<{ t: string; col: string }>(
          `SELECT cl.relname AS t, a.attname AS col FROM pg_constraint k JOIN pg_class cl ON cl.oid = k.conrelid
             JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
            WHERE k.contype = 'f' AND k.confrelid = 'core_users'::regclass AND array_length(k.conkey, 1) = 1
              AND cl.relname NOT IN ('core_users','core_organizations')`,
        )
      ).rows;
      for (const u of userRefs) await client.query(`DELETE FROM "${u.t}" WHERE "${u.col}" = ANY($1::uuid[])`, [users]);
      await client.query(`DELETE FROM core_users WHERE id = ANY($1::uuid[])`, [users]);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
