import { ConflictError } from '../../errors/conflict-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { WorkflowHooks } from './workflow-hooks.js';

/**
 * Offboarding equipment return for workspaces that track assets in People (`peo_assets`)
 * without the Supply Chain product; with Supply enabled its asset-recovery hook owns this.
 */
export function peopleAssetReturnHooks(): WorkflowHooks {
  const supplyOwnsIt = async (tx: SqlExecutor, workspaceId: string) => {
    const rows = await tx.query(
      `SELECT 1 AS x FROM core_workspace_products WHERE workspace_id = $1 AND product_key = 'scm' LIMIT 1`,
      [workspaceId],
    );
    return rows.length > 0;
  };
  const outstanding = async (tx: SqlExecutor, workspaceId: string, employeeId: string) =>
    tx.query<{ label: string }>(
      `SELECT name || ' (' || asset_tag || ')' AS label FROM peo_assets
        WHERE workspace_id = $1 AND assigned_to = $2 AND status = 'assigned' AND deleted_at IS NULL
        ORDER BY name`,
      [workspaceId, employeeId],
    );

  return {
    name: 'people.asset-return',
    beforeTaskDone: async (tx, ctx) => {
      if (ctx.kind !== 'offboarding' || ctx.taskType !== 'equipment_return') return;
      if (await supplyOwnsIt(tx, ctx.workspaceId)) return;
      const rows = await outstanding(tx, ctx.workspaceId, ctx.employeeId);
      if (rows.length === 0) return;
      const labels = rows.map((row) => row.label);
      throw new ConflictError(
        'ASSETS_OUTSTANDING',
        `${labels.length} asset(s) are still assigned: ${labels.slice(0, 5).join('; ')}${labels.length > 5 ? '…' : ''}. Mark them returned under People > Assets first.`,
        { outstanding: labels },
      );
    },
  };
}
