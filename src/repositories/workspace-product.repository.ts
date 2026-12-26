import type { ProductKey } from '../catalog/product-modules.js';
import { orm } from '../database/orm.js';
import { WorkspaceProductRecord } from '../persistence/workspace-product.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type WorkspaceProductRow = {
  productKey: ProductKey;
  tier: string;
  enabledAt: string;
  limits: Record<string, unknown>;
};

export class WorkspaceProductRepository {
  async list(sql: SqlExecutor, workspaceId: string): Promise<WorkspaceProductRow[]> {
    // return sql.query<WorkspaceProductRow>(
    //   `SELECT product_key AS "productKey", tier, enabled_at AS "enabledAt", limits
    //      FROM core_workspace_products
    //     WHERE workspace_id = $1
    //     ORDER BY product_key ASC`,
    //   [workspaceId],
    // );
    const rows = await orm().find(WorkspaceProductRecord, {
      where: { workspaceId },
      order: { productKey: 'ASC' },
    });
    return rows.map(
      (row) =>
        ({
          productKey: row.productKey,
          tier: row.tier,
          enabledAt: row.enabledAt,
          limits: row.limits,
        }) as unknown as WorkspaceProductRow,
    );
  }

  async isEnabled(sql: SqlExecutor, workspaceId: string, productKey: ProductKey): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok FROM core_workspace_products
    //     WHERE workspace_id = $1 AND product_key = $2 LIMIT 1`,
    //   [workspaceId, productKey],
    // );
    return orm().exists(WorkspaceProductRecord, {
      where: { workspaceId, productKey },
    });
  }

  async replace(sql: SqlExecutor, workspaceId: string, productKeys: ProductKey[]): Promise<void> {
    await sql.query(`DELETE FROM core_workspace_products WHERE workspace_id = $1`, [workspaceId]);
    for (const key of productKeys) {
      const limits = key === 'aut' ? JSON.stringify({ runsPerMonth: 25_000 }) : '{}';
      await sql.query(
        `INSERT INTO core_workspace_products (workspace_id, product_key, tier, limits)
         VALUES ($1, $2, 'standard', $3::jsonb)`,
        [workspaceId, key, limits],
      );
    }
  }

  async enableDefaults(sql: SqlExecutor, workspaceId: string, keys: readonly ProductKey[]): Promise<void> {
    for (const key of keys) {
      const limits = key === 'aut' ? JSON.stringify({ runsPerMonth: 25_000 }) : '{}';
      await sql.query(
        `INSERT INTO core_workspace_products (workspace_id, product_key, tier, limits)
         VALUES ($1, $2, 'standard', $3::jsonb)
         ON CONFLICT DO NOTHING`,
        [workspaceId, key, limits],
      );
    }
  }

  async limitsFor(sql: SqlExecutor, workspaceId: string, productKey: ProductKey): Promise<Record<string, unknown>> {
    // const rows = await sql.query<{ limits: Record<string, unknown> }>(
    //   `SELECT limits FROM core_workspace_products WHERE workspace_id = $1 AND product_key = $2`,
    //   [workspaceId, productKey],
    // );
    const row = await orm().findOne(WorkspaceProductRecord, {
      where: { workspaceId, productKey },
    });
    return row?.limits ?? {};
  }
}
