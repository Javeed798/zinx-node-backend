import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workflowHooks } from '../../src/services/people/workflow-hooks.js';
import { createHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
}, 60_000);
afterAll(async () => {
  await h?.close();
}, 60_000);

function ok<T>(res: { status: number; body: T }): T {
  if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

describe('offboarding asset recovery', () => {
  it('opens one checklist under concurrent syncs, adopts People-register assets and never duplicates lines', async () => {
    const { admin, approver } = h.tenant;
    const leaver = approver.employeeId!;
    const tracked = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/assets'), { name: 'Tracked laptop', serialNumber: `SN-${randomUUID().slice(0, 8)}` }));
    const assignment = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, `/assets/${tracked.id}/assign`), { employeeId: leaver }));
    // Assigned through the older People asset register only, with no Supply assignment.
    const legacy = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/assets'), { name: 'Legacy phone', serialNumber: `SN-${randomUUID().slice(0, 8)}` }));
    await h.admin.query(`UPDATE peo_assets SET assigned_to = $2, status = 'assigned' WHERE id = $1`, [legacy.id, leaver]);

    const workflowId = randomUUID();
    await h.admin.query(
      `INSERT INTO peo_workflows (id, organization_id, workspace_id, employee_id, template_name, kind, status, start_date, due_date, started_by)
       VALUES ($1,$2,$3,$4,'Offboarding','offboarding','in_progress',current_date,current_date + 14,$5)`,
      [workflowId, h.tenant.organizationId, h.tenant.workspaceId, leaver, admin.userId],
    );
    const hookCtx = { workspaceId: h.tenant.workspaceId, organizationId: h.tenant.organizationId, kind: 'offboarding', workflowId, employeeId: leaver, actorUserId: admin.userId };

    const results = await Promise.allSettled([1, 2, 3].map(() => h.sql.run((tx) => workflowHooks.afterStart(tx, hookCtx as never))));
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    await h.sql.run((tx) => workflowHooks.afterStart(tx, hookCtx as never));

    const recoveries = await h.admin.query<{ id: string; status: string }>(`SELECT id, status FROM scm_asset_recoveries WHERE workflow_id = $1`, [workflowId]);
    expect(recoveries.rows).toHaveLength(1);
    expect(recoveries.rows[0]!.status).toBe('open');
    const lines = await h.admin.query<{ assetId: string; status: string }>(
      `SELECT s.asset_id AS "assetId", l.status FROM scm_asset_recovery_lines l JOIN scm_asset_assignments s ON s.id = l.assignment_id WHERE l.recovery_id = $1`,
      [recoveries.rows[0]!.id],
    );
    expect(lines.rows.map((l) => l.assetId).sort()).toEqual([tracked.id, legacy.id].sort());
    expect(lines.rows.every((l) => l.status === 'pending')).toBe(true);

    const assignments = await h.admin.query<{ assetId: string; status: string }>(
      `SELECT asset_id AS "assetId", status FROM scm_asset_assignments WHERE asset_id = ANY($1::uuid[]) AND employee_id = $2`,
      [[tracked.id, legacy.id], leaver],
    );
    expect(assignments.rows).toHaveLength(2);
    expect(assignments.rows.every((a) => a.status === 'return_requested')).toBe(true);

    await expect(h.sql.run((tx) => workflowHooks.beforeComplete(tx, hookCtx as never))).rejects.toMatchObject({ code: 'ASSETS_OUTSTANDING' });
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/assignments/${assignment.id}/return`), { conditionIn: 'good' }));
    const legacyAssignment = (await h.admin.query<{ id: string }>(`SELECT id FROM scm_asset_assignments WHERE asset_id = $1 AND employee_id = $2`, [legacy.id, leaver])).rows[0]!.id;
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/assignments/${legacyAssignment}/return`), { conditionIn: 'good' }));
    await h.sql.run((tx) => workflowHooks.beforeComplete(tx, hookCtx as never));
  });
});
