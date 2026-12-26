import type { SqlExecutor } from '../platform/sql/sql-session.js';

/**
 * Re-derives a wave's status from its tasks and deliveries: picking once anything is picked,
 * picked when no task is open, completed when every delivery has shipped or been cancelled.
 */
export async function refreshWaveStatus(tx: SqlExecutor, waveId: string | null | undefined) {
  if (!waveId) return;
  const [s] = await tx.query<{ status: string; open: number; touched: number; tasks: number; live: number; deliveries: number }>(
    `SELECT w.status,
            (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.wave_id = w.id AND t.status = 'open') AS open,
            (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.wave_id = w.id AND t.status IN ('picked','short','done')) AS touched,
            (SELECT count(*)::int FROM sls_pick_tasks t WHERE t.wave_id = w.id AND t.status <> 'cancelled') AS tasks,
            (SELECT count(*)::int FROM sls_deliveries d WHERE d.wave_id = w.id AND d.status = 'draft') AS live,
            (SELECT count(*)::int FROM sls_deliveries d WHERE d.wave_id = w.id) AS deliveries
       FROM sls_waves w WHERE w.id = $1 FOR UPDATE`,
    [waveId],
  );
  if (!s || s.status === 'cancelled' || s.status === 'completed') return;
  const next = s.deliveries > 0 && s.live === 0 ? 'completed' : s.tasks > 0 && s.open === 0 ? 'picked' : s.touched > 0 ? 'picking' : 'released';
  if (next === s.status) return;
  await tx.query(
    `UPDATE sls_waves SET status = $2, picked_at = CASE WHEN $2 IN ('picked','completed') THEN coalesce(picked_at, now()) ELSE picked_at END,
            completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END, updated_at = now() WHERE id = $1`,
    [waveId, next],
  );
}
