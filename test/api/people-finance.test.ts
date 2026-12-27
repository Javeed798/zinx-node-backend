import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const people = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/people${rest}`;

async function staff(label: string, roles = ['member']): Promise<TestUser & { employeeId: string }> {
  const user = await h.seedUser({ label, roles, memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const ensured = await h.as(user).post(people('/employees/me/ensure'));
  expect([200, 201]).toContain(ensured.status);
  const employeeId: string = ensured.body.employee.id;
  await h.db.query(`UPDATE peo_employees SET status = 'active' WHERE id = $1`, [employeeId]);
  return { ...user, employeeId };
}

async function expense(user: TestUser, extra: Record<string, unknown> = {}) {
  const res = await h.as(user).post(people('/expenses'), {
    category: 'travel',
    amount: 120.5,
    currency: 'USD',
    expenseDate: '2026-12-01',
    description: 'E2E taxi',
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string; employeeId: string };
}

const statusOf = async (id: string) =>
  (await h.db.query<{ status: string }>(`SELECT status FROM peo_expenses WHERE id = $1`, [id])).rows[0]?.status;

describe('expenses', () => {
  it('files, submits and has the manager approve an expense', async () => {
    const boss = await staff('exp-boss');
    const me = await staff('exp-me');
    await h.as(h.admin).patch(people(`/employees/${me.employeeId}`), { managerId: boss.employeeId });

    const draft = await expense(me);
    expect(draft).toMatchObject({ status: 'draft', employeeId: me.employeeId });
    const submitted = await h.as(me).post(people(`/expenses/${draft.id}/submit`));
    expect(submitted.status).toBe(200);
    expect(submitted.body.status).toBe('submitted');

    expect((await h.as(me).post(people(`/expenses/${draft.id}/approve`), {})).status).toBe(403);
    const approved = await h.as(boss).post(people(`/expenses/${draft.id}/approve`), { note: 'E2E ok' });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');

    expect((await h.as(me).post(people(`/expenses/${draft.id}/reimburse`))).status).toBe(403);
    const paid = await h.as(h.admin).post(people(`/expenses/${draft.id}/reimburse`));
    expect(paid.body.status).toBe('reimbursed');
  });

  it('keeps expenses private to the owner, their manager and HR', async () => {
    const owner = await staff('exp-owner');
    const nosy = await staff('exp-nosy');
    const mine = await expense(owner);
    expect([403, 404]).toContain((await h.as(nosy).get(people(`/expenses/${mine.id}`))).status);
    expect([403, 404]).toContain((await h.as(nosy).patch(people(`/expenses/${mine.id}`), { amount: 1 })).status);
    expect([403, 404]).toContain((await h.as(nosy).post(people(`/expenses/${mine.id}/submit`))).status);
    const list = await h.as(nosy).get(people('/expenses'));
    expect(JSON.stringify(list.body)).not.toContain(mine.id);
    expect((await h.as(nosy).get(people('/expenses/export'))).status).toBe(403);
  });

  it('refuses filing an expense for someone else', async () => {
    const me = await staff('exp-filer');
    const victim = await staff('exp-victim');
    const res = await h.as(me).post(people('/expenses'), {
      employeeId: victim.employeeId,
      category: 'travel',
      amount: 10,
      expenseDate: '2026-12-01',
      description: 'E2E',
    });
    expect(res.status).toBe(403);
  });

  it('validates expenses', async () => {
    const me = await staff('exp-validate');
    expect((await h.as(me).post(people('/expenses'), { category: 'x', amount: -5, expenseDate: '2026-12-01', description: 'x' })).status).toBe(422);
    expect((await h.as(me).post(people('/expenses'), { category: 'x', amount: 5, expenseDate: 'today', description: 'x' })).status).toBe(422);
  });

  it('an employee cannot mark their own expense approved', async () => {
    const me = await staff('exp-self-status');
    const draft = await expense(me);
    await h.as(me).patch(people(`/expenses/${draft.id}`), { status: 'approved' });
    expect(await statusOf(draft.id)).toBe('draft');
  });

  it('an approved expense can no longer be edited by its owner', async () => {
    const boss = await staff('exp-boss2');
    const me = await staff('exp-me2');
    await h.as(h.admin).patch(people(`/employees/${me.employeeId}`), { managerId: boss.employeeId });
    const draft = await expense(me);
    await h.as(me).post(people(`/expenses/${draft.id}/submit`));
    await h.as(boss).post(people(`/expenses/${draft.id}/approve`), {});
    const res = await h.as(me).patch(people(`/expenses/${draft.id}`), { amount: 99999 });
    expect([403, 409, 422]).toContain(res.status);
  });

  it('a manager-level user cannot approve their own expense', async () => {
    const manager = await staff('exp-self-approver', ['manager']);
    const mine = await expense(manager);
    await h.as(manager).post(people(`/expenses/${mine.id}/submit`));
    const res = await h.as(manager).post(people(`/expenses/${mine.id}/approve`), {});
    expect(res.status).toBe(403);
  });
});

describe('payroll and compensation privacy', () => {
  it('hides payroll runs and analytics from employees', async () => {
    const me = await staff('pay-me');
    const runs = await h.as(me).get(people('/payroll/runs'));
    expect(runs.status).toBe(200);
    expect(runs.body.items).toEqual([]);
    expect((await h.as(me).get(people('/payroll/analytics'))).status).toBe(403);
    expect((await h.as(me).get(people('/payroll/export'))).status).toBe(403);
    expect((await h.as(me).post(people('/payroll/runs'), { label: 'E2E', periodStart: '2026-12-01', periodEnd: '2026-12-31' })).status).toBe(403);
  });

  it('serves payroll to HR', async () => {
    expect((await h.as(h.admin).get(people('/payroll/runs'))).status).toBe(200);
    expect((await h.as(h.admin).get(people('/payroll/overview'))).status).toBe(200);
  });

  it('calculates statutory deductions, posts GL and writes a bank file', async () => {
    const me = await staff('pay-stat');
    const created = await h.as(h.admin).post(people('/payroll/runs'), {
      label: 'E2E statutory',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });
    expect(created.status).toBe(201);
    const runId = created.body.run.id as string;
    const lined = await h.as(h.admin).post(people(`/payroll/runs/${runId}/lines`), {
      employeeId: me.employeeId,
      grossPay: 20000,
      calculate: true,
    });
    expect(lined.status).toBe(200);
    const line = lined.body.lines.find((row: { employeeId: string }) => row.employeeId === me.employeeId);
    expect(Number(line.components.pf)).toBe(1200);
    expect(Number(line.netPay)).toBeLessThan(20000);

    await h.as(h.admin).patch(people(`/payroll/profiles/${me.employeeId}`), {
      bankAccount: '1234567890',
      bankIfsc: 'HDFC0001234',
      bankName: 'HDFC',
    });

    const posted = await h.as(h.admin).post(people(`/payroll/runs/${runId}/post`));
    expect(posted.status).toBe(200);
    expect(posted.body.run.status).toBe('posted');
    expect(posted.body.run.journalNumber).toMatch(/^JE-/);

    const file = await h.as(h.admin).get(people(`/payroll/runs/${runId}/bank-file`));
    expect(file.status).toBe(200);
    expect(file.body.csv).toContain('HDFC0001234');
    expect(file.body.csv).toContain('1234567890');
  });

  it('keeps compensation administration to HR', async () => {
    const me = await staff('comp-me');
    expect((await h.as(me).get(people('/compensation/analytics'))).status).toBe(403);
    expect((await h.as(me).post(people('/compensation'), { employeeId: me.employeeId, basePay: 1, effectiveDate: '2026-12-01' })).status).toBe(403);
  });
});
