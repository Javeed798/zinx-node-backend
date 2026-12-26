import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workflowHooks } from '../../src/services/people/workflow-hooks.js';
import { StockLedger } from '../../src/supply/ledger.js';
import { REPORTS } from '../../src/supply/services/analytics.service.js';
import { createHarness, type Harness, seedVendorUser } from './harness.js';

let h: Harness;
const state: Record<string, string> = {};
const today = new Date().toISOString().slice(0, 10);

async function onHand(itemId: string, bucket: 'on_hand' | 'quarantined' | 'damaged' = 'on_hand') {
  const rows = await h.admin.query<{ q: number }>(`SELECT coalesce(sum(${bucket}), 0)::float AS q FROM scm_stock_balances WHERE item_id = $1`, [itemId]);
  return rows.rows[0]?.q ?? 0;
}
async function ledgerSum(itemId: string, bucket = 'on_hand') {
  const rows = await h.admin.query<{ q: number }>(`SELECT coalesce(sum(quantity), 0)::float AS q FROM scm_stock_ledger WHERE item_id = $1 AND bucket = $2`, [itemId, bucket]);
  return rows.rows[0]?.q ?? 0;
}
function ok<T>(res: { status: number; body: T }, expected = [200, 201]): T {
  if (!expected.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

beforeAll(async () => {
  h = await createHarness();
}, 60_000);

afterAll(async () => {
  await h?.close();
}, 60_000);

describe('supply chain workflows', () => {
  it('bootstraps master data for a new workspace', async () => {
    const { admin } = h.tenant;
    const uoms = ok(await h.api<{ items: { id: string; code: string }[] }>(admin, 'GET', h.ws(h.tenant, '/uoms')));
    expect(uoms.items.length).toBeGreaterThan(0);
    state.uom = uoms.items[0]!.id;

    const wh = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/warehouses'), { code: 'MAIN', name: 'Main store', isDefault: true }));
    state.warehouse = wh.id;
    const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'E2E-WIDGET', name: 'Widget', stockUomId: state.uom, standardCost: 5 }));
    state.item = item.id;

    const dupe = await h.api(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'E2E-WIDGET', name: 'Widget again', stockUomId: state.uom });
    expect(dupe.status).toBe(409);

    const vendor = ok(await h.api<{ id: string; status: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), {
      name: 'Acme Supplies', email: 'acme@supply.test', taxId: 'TAX-1', bankDetails: { accountNumber: '123', bankName: 'Bank' },
    }));
    state.vendor = vendor.id;
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${vendor.id}/submit`)));
    expect(await h.approveAll(h.tenant, vendor.id)).toBeGreaterThan(0);
    const approved = ok(await h.api<{ status: string }>(admin, 'GET', h.ws(h.tenant, `/vendors/${vendor.id}`)));
    expect(approved.status).toBe('active');
  });

  it('treats an approved PO as on-order only, then receives partially through inspection', async () => {
    const { admin } = h.tenant;
    const po = ok(await h.api<{ id: string; number: string; status: string }>(admin, 'POST', h.ws(h.tenant, '/purchase-orders'), {
      vendorId: state.vendor, deliveryWarehouseId: state.warehouse, submit: true,
      lines: [{ itemId: state.item, quantity: 10, unitPrice: 5 }],
    }));
    state.po = po.id;
    expect(po.number).toMatch(/\S+/);
    await h.approveAll(h.tenant, po.id);
    const approvedPo = ok(await h.api<{ status: string; lines: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${po.id}`)));
    expect(approvedPo.status).toBe('approved');
    state.poLine = approvedPo.lines[0]!.id;
    expect(await onHand(state.item)).toBe(0);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/purchase-orders/${po.id}/send`), {}));
    expect(h.mails.some((m) => String(m.to).includes('acme@supply.test'))).toBe(true);

    // Partial receipt of 4 into inspection: nothing is available until accepted.
    const grn = ok(await h.api<{ id: string; status: string }>(admin, 'POST', h.ws(h.tenant, '/receipts'), {
      poId: po.id, requireInspection: true, lines: [{ poLineId: state.poLine, receivedQty: 4 }],
    }));
    expect(await onHand(state.item)).toBe(0);
    expect(await onHand(state.item, 'quarantined')).toBe(4);

    const inspections = ok(await h.api<{ id: string; grnId?: string; lines?: { grnLineId: string }[] }[]>(admin, 'GET', h.ws(h.tenant, '/inspections?status=pending')));
    const inspection = inspections.find((i) => i.grnId === grn.id) ?? inspections[0];
    expect(inspection).toBeDefined();
    const grnDetail = ok(await h.api<{ lines: { id: string }[] }>(admin, 'GET', h.ws(h.tenant, `/receipts/${grn.id}`)));
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/inspections/${inspection!.id}`), {
      lines: [{ grnLineId: grnDetail.lines[0]!.id, acceptedQty: 3, rejectedQty: 1 }],
    }));
    expect(await onHand(state.item)).toBe(3);
    // The rejected unit stays quarantined until a purchase return ships it back.
    expect(await onHand(state.item, 'quarantined')).toBe(1);
    const partial = ok(await h.api<{ status: string }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${po.id}`)));
    expect(partial.status).toBe('partially_received');

    // Over-receipt beyond the open quantity is refused.
    const over = await h.api(admin, 'POST', h.ws(h.tenant, '/receipts'), { poId: po.id, requireInspection: false, lines: [{ poLineId: state.poLine, receivedQty: 50 }] });
    expect(over.status).toBeGreaterThanOrEqual(400);
    expect(await onHand(state.item)).toBe(3);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, '/receipts'), { poId: po.id, requireInspection: false, lines: [{ poLineId: state.poLine, receivedQty: 6 }] }));
    expect(await onHand(state.item)).toBe(9);
    const done = ok(await h.api<{ status: string }>(admin, 'GET', h.ws(h.tenant, `/purchase-orders/${po.id}`)));
    expect(done.status).toBe('received');
    expect(await ledgerSum(state.item)).toBe(await onHand(state.item));
  });

  it('three-way matches invoices and blocks duplicates and over-billing', async () => {
    const { admin } = h.tenant;
    const good = ok(await h.api<{ id: string; status: string; matchStatus: string }>(admin, 'POST', h.ws(h.tenant, '/invoices'), {
      vendorId: state.vendor, poId: state.po, vendorInvoiceNo: 'ACME-001', invoiceDate: today, submit: true,
      lines: [{ poLineId: state.poLine, description: 'Widget', quantity: 9, unitPrice: 5 }],
    }));
    const matched = ok(await h.api<{ status: string; matchStatus: string; matches?: unknown }>(admin, 'GET', h.ws(h.tenant, `/invoices/${good.id}`)));
    expect(matched.matchStatus, JSON.stringify(matched)).toBe('matched');
    expect(['pending_approval', 'approved']).toContain(matched.status);

    const dup = await h.api(admin, 'POST', h.ws(h.tenant, '/invoices'), {
      vendorId: state.vendor, poId: state.po, vendorInvoiceNo: 'acme-001', invoiceDate: today, lines: [{ poLineId: state.poLine, description: 'Widget', quantity: 1, unitPrice: 5 }],
    });
    expect(dup.status).toBe(409);

    const overBilled = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/invoices'), {
      vendorId: state.vendor, poId: state.po, vendorInvoiceNo: 'ACME-002', invoiceDate: today, submit: true,
      lines: [{ poLineId: state.poLine, description: 'Widget', quantity: 12, unitPrice: 6 }],
    }));
    const exception = ok(await h.api<{ status: string; matchStatus: string }>(admin, 'GET', h.ws(h.tenant, `/invoices/${overBilled.id}`)));
    expect(exception.status).toBe('exception');
    expect(exception.matchStatus).not.toBe('matched');

    await h.approveAll(h.tenant, good.id);
    const approved = ok(await h.api<{ status: string; total: number }>(admin, 'GET', h.ws(h.tenant, `/invoices/${good.id}`)));
    expect(approved.status).toBe('approved');
    const tooMuch = await h.api(admin, 'POST', h.ws(h.tenant, `/invoices/${good.id}/payments`), { amount: approved.total + 1, method: 'bank_transfer' });
    expect(tooMuch.status).toBeGreaterThanOrEqual(400);
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/invoices/${good.id}/payments`), { amount: approved.total, method: 'bank_transfer' }));
    const paid = ok(await h.api<{ status: string }>(admin, 'GET', h.ws(h.tenant, `/invoices/${good.id}`)));
    expect(['paid', 'partially_paid']).toContain(paid.status);
  });

  it('returns rejected goods to the vendor through an approved purchase return', async () => {
    const { admin } = h.tenant;
    const ret = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/returns'), {
      vendorId: state.vendor, poId: state.po, warehouseId: state.warehouse, reason: 'quality', submit: true,
      lines: [{ poLineId: state.poLine, itemId: state.item, bucket: 'quarantined', quantity: 1 }],
    }));
    expect(await onHand(state.item, 'quarantined')).toBe(1);
    await h.approveAll(h.tenant, ret.id);
    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/returns/${ret.id}/dispatch`), { carrier: 'DHL', trackingNo: 'TRK-1' }));
    expect(await onHand(state.item, 'quarantined')).toBe(0);
    expect(await onHand(state.item)).toBe(9);
    expect(await ledgerSum(state.item, 'quarantined')).toBe(0);
  });

  it('refuses stock, vendor and purchasing actions to employees without supply permissions', async () => {
    const { employee } = h.tenant;
    const adj = await h.api(employee, 'POST', h.ws(h.tenant, '/adjustments'), {
      warehouseId: state.warehouse, reasonCode: 'found', reason: 'Trying to add stock', submit: true, lines: [{ itemId: state.item, qtyDelta: 100 }],
    });
    expect(adj.status).toBe(403);
    expect((await h.api(employee, 'GET', h.ws(h.tenant, '/vendors'))).status).toBe(403);
    expect((await h.api(employee, 'GET', h.ws(h.tenant, '/purchase-orders'))).status).toBe(403);
    expect((await h.api(employee, 'POST', h.ws(h.tenant, '/receipts'), { poId: state.po, lines: [{ poLineId: state.poLine, receivedQty: 1 }] })).status).toBe(403);
    expect(await onHand(state.item)).toBe(9);
  });

  it('routes an employee request through the manager and procurement approvals', async () => {
    const { employee, approver } = h.tenant;
    const catalog = ok(await h.api<{ items: { id: string }[] }>(employee, 'GET', h.ws(h.tenant, '/me/catalog?q=Widget')));
    expect(catalog.items.map((i) => i.id)).toContain(state.item);
    const req = ok(await h.api<{ id: string; status: string }>(employee, 'POST', h.ws(h.tenant, '/me/requests'), {
      title: 'New keyboard', submit: true, lines: [{ itemId: state.item, quantity: 2, estimatedUnitPrice: 5 }],
    }));
    const steps = await h.admin.query<{ userId: string; name: string }>(
      `SELECT a.user_id AS "userId", s.name FROM core_approval_step_approvers a JOIN core_approval_steps s ON s.id = a.step_id
         JOIN core_approval_requests r ON r.id = a.request_id WHERE r.entity_id = $1 AND s.status = 'pending'`,
      [req.id],
    );
    expect(steps.rows.map((r) => r.userId)).toContain(approver.userId);
    expect(await h.approveAll(h.tenant, req.id)).toBeGreaterThanOrEqual(1);
    const done = ok(await h.api<{ status: string }>(employee, 'GET', h.ws(h.tenant, `/requisitions/${req.id}`)));
    expect(['approved', 'sourcing', 'partially_fulfilled', 'fulfilled', 'ordered', 'in_fulfillment']).toContain(done.status);
    const theirs = await h.api(h.other.employee, 'GET', h.ws(h.tenant, `/requisitions/${req.id}`));
    expect(theirs.status).toBe(404);
  });

  it('issues unique purchase order numbers under concurrency', async () => {
    const created = await Promise.all(
      Array.from({ length: 8 }, () =>
        h.api<{ number: string }>(h.tenant.admin, 'POST', h.ws(h.tenant, '/purchase-orders'), {
          vendorId: state.vendor, deliveryWarehouseId: state.warehouse, lines: [{ itemId: state.item, quantity: 1, unitPrice: 5 }],
        }),
      ),
    );
    const numbers = created.map((r) => ok(r).number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('never lets concurrent issues drive stock negative', async () => {
    const { admin } = h.tenant;
    const item = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/items'), { sku: 'E2E-CONC', name: 'Concurrency', stockUomId: state.uom, standardCost: 2 }));
    const ledger = new StockLedger();
    const ctx = {
      organizationId: h.tenant.organizationId, workspaceId: h.tenant.workspaceId, actor: { type: 'user' as const, id: admin.userId },
      settings: { valuationMethod: 'weighted_average' as const, allowNegativeStock: false },
    };
    const move = (quantity: number, movementType: 'opening' | 'issue') => ({
      itemId: item.id, warehouseId: state.warehouse, bucket: 'on_hand' as const, quantity, unitCost: 2, movementType,
      reasonCode: movementType === 'opening' ? ('opening' as const) : ('issue' as const), reason: 'e2e', sourceType: 'test', sourceId: randomUUID(),
    });
    await h.sql.run((tx) => ledger.post(tx, ctx, [move(10, 'opening')]));

    const attempts = await Promise.allSettled(Array.from({ length: 10 }, () => h.sql.run((tx) => ledger.post(tx, ctx, [move(-3, 'issue')]))));
    const succeeded = attempts.filter((a) => a.status === 'fulfilled').length;
    expect(succeeded).toBe(3);
    expect(await onHand(item.id)).toBe(1);
    expect(await ledgerSum(item.id)).toBe(1);

    const tamper = await h.admin.query(`UPDATE scm_stock_ledger SET quantity = 100 WHERE item_id = $1`, [item.id]).catch((e: Error) => e);
    expect(tamper).toBeInstanceOf(Error);
  });

  it('assigns an asset once, requires acknowledgement, and blocks offboarding until it is returned', async () => {
    const { admin, employee } = h.tenant;
    const asset = ok(await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/assets'), { name: 'Laptop', serialNumber: `SN-${randomUUID().slice(0, 6)}`, purchaseValue: 1200 }));
    const assignment = ok(await h.api<{ id: string; status: string }>(admin, 'POST', h.ws(h.tenant, `/assets/${asset.id}/assign`), { employeeId: employee.employeeId }));
    const again = await h.api(admin, 'POST', h.ws(h.tenant, `/assets/${asset.id}/assign`), { employeeId: h.tenant.approver.employeeId });
    expect(again.status).toBe(409);

    const mine = ok(await h.api<{ assets: { assignmentId: string }[] }>(employee, 'GET', h.ws(h.tenant, '/me/resources')));
    expect(JSON.stringify(mine)).toContain(asset.id);
    ok(await h.api(employee, 'POST', h.ws(h.tenant, `/me/assignments/${assignment.id}/acknowledge`), { decision: 'accept', signatureName: 'Employee Tester' }));
    const other = await h.api(h.tenant.approver, 'POST', h.ws(h.tenant, `/me/assignments/${assignment.id}/acknowledge`), { decision: 'accept', signatureName: 'Somebody Else' });
    expect(other.status).toBeGreaterThanOrEqual(400);

    const workflowId = randomUUID();
    await h.admin.query(
      `INSERT INTO peo_workflows (id, organization_id, workspace_id, employee_id, template_name, kind, status, start_date, due_date, started_by)
       VALUES ($1,$2,$3,$4,'Offboarding','offboarding','in_progress',current_date,current_date + 14,$5)`,
      [workflowId, h.tenant.organizationId, h.tenant.workspaceId, employee.employeeId, admin.userId],
    );
    const hookCtx = { workspaceId: h.tenant.workspaceId, organizationId: h.tenant.organizationId, kind: 'offboarding', workflowId, employeeId: employee.employeeId!, actorUserId: admin.userId };
    await h.sql.run((tx) => workflowHooks.afterStart(tx, hookCtx as never));
    await expect(h.sql.run((tx) => workflowHooks.beforeComplete(tx, hookCtx as never))).rejects.toMatchObject({ code: 'ASSETS_OUTSTANDING' });
    expect(await h.sql.read((tx) => workflowHooks.holdCompletion(tx, { workspaceId: h.tenant.workspaceId, kind: 'offboarding', workflowId }))).toMatch(/outstanding/);

    ok(await h.api(admin, 'POST', h.ws(h.tenant, `/assignments/${assignment.id}/return`), { conditionIn: 'good' }));
    await h.sql.run((tx) => workflowHooks.beforeComplete(tx, hookCtx as never));
    expect(await h.sql.read((tx) => workflowHooks.holdCompletion(tx, { workspaceId: h.tenant.workspaceId, kind: 'offboarding', workflowId }))).toBeNull();
  });

  it('isolates tenants and vendor accounts', async () => {
    const outsider = h.other.admin;
    expect((await h.api(outsider, 'GET', h.ws(h.tenant, `/items/${state.item}`))).status).toBe(404);
    expect((await h.api(outsider, 'GET', h.ws(h.tenant, '/vendors'))).status).toBe(404);
    expect((await h.api(outsider, 'GET', `/api/v1/workspaces/${h.tenant.workspaceId}/approvals/inbox`)).status).toBe(404);

    const rival = ok(await h.api<{ id: string }>(h.tenant.admin, 'POST', h.ws(h.tenant, '/vendors'), { name: 'Rival Co', email: 'rival@supply.test' }));
    const acmeUser = await seedVendorUser(h, h.tenant, state.vendor!);
    const rivalUser = await seedVendorUser(h, h.tenant, rival.id);

    const orders = ok(await h.api<{ items: { id: string }[] }>(acmeUser, 'GET', `/api/v1/vendor-portal/${state.vendor}/orders`));
    expect(orders.items.map((o) => o.id)).toContain(state.po);
    expect((await h.api(rivalUser, 'GET', `/api/v1/vendor-portal/${state.vendor}/orders`)).status).toBeGreaterThanOrEqual(403);
    expect((await h.api(rivalUser, 'GET', `/api/v1/vendor-portal/${rival.id}/orders/${state.po}`)).status).toBe(404);
    // Supplier accounts have no organization or membership, so the internal API is closed to them.
    expect((await h.api(acmeUser, 'GET', h.ws(h.tenant, '/items'))).status).toBe(404);
    const invoices = ok(await h.api<{ items: Record<string, unknown>[] }>(acmeUser, 'GET', `/api/v1/vendor-portal/${state.vendor}/invoices`));
    expect(invoices.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(invoices)).not.toContain('matchStatus');
  });

  it('runs every report against real data', async () => {
    for (const report of REPORTS) {
      const res = await h.api<{ rows: unknown[] }>(h.tenant.admin, 'GET', h.ws(h.tenant, `/reports/${report.key}`));
      expect(res.status, `${report.key}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    const valuation = ok(await h.api<{ rows: { sku: string }[] }>(h.tenant.admin, 'GET', h.ws(h.tenant, '/reports/stock_valuation')));
    expect(valuation.rows.some((r) => r.sku === 'E2E-WIDGET')).toBe(true);
    const csv = await fetch(`${h.baseUrl}${h.ws(h.tenant, '/reports/stock_valuation/export?format=csv')}`, { headers: { 'x-test-user': h.tenant.admin.userId } });
    expect(csv.status).toBe(200);
    expect(await csv.text()).toContain('E2E-WIDGET');
    const overview = ok(await h.api(h.tenant.admin, 'GET', h.ws(h.tenant, '/overview')));
    expect(overview).toBeTruthy();
  });
});
