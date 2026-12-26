import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, TEST_PASSWORD, type Harness, type TestUser } from './harness.js';

let h: Harness;
let counter = 0;

const MISSING = '00000000-0000-4000-8000-000000000000';
const PDF = Buffer.from('%PDF-1.4\n% e2e\n');

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const people = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/people${rest}`;

function employeeBody(extra: Record<string, unknown> = {}) {
  return {
    firstName: 'E2E',
    lastName: `Person${++counter}`,
    email: h.uniqueEmail('emp'),
    jobTitle: 'Engineer',
    joinDate: '2026-01-05',
    enableLogin: false,
    ...extra,
  };
}

async function createEmployee(extra: Record<string, unknown> = {}) {
  const res = await h.as(h.admin).post(people('/employees'), employeeBody(extra));
  expect(res.status).toBe(201);
  return res.body as { id: string; email: string; userId: string | null; status: string; managerId: string | null };
}

/** A workspace member with their own employee profile (self-service). */
async function staff(label: string, roles = ['member']): Promise<TestUser & { employeeId: string }> {
  const user = await h.seedUser({ label, roles, memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const ensured = await h.as(user).post(people('/employees/me/ensure'));
  expect([200, 201]).toContain(ensured.status);
  const employeeId: string = ensured.body.employee.id;
  await h.db.query(`UPDATE peo_employees SET status = 'active' WHERE id = $1`, [employeeId]);
  return { ...user, employeeId };
}

describe('employees', () => {
  it('requires authentication and HR permissions to browse', async () => {
    expect((await h.anon.get(people('/employees'))).status).toBe(401);
    expect((await h.as(h.member).get(people('/employees'))).status).toBe(403);
    expect([403, 404]).toContain((await h.as(h.outsider).get(people('/employees'))).status);
  });

  it('creates, lists, reads, updates and removes an employee', async () => {
    const emp = await createEmployee({ salary: 50000, currency: 'usd', skills: ['ts'] });
    expect(emp).toMatchObject({ status: 'active', userId: null });

    const list = await h.as(h.admin).get(people(`/employees?search=${encodeURIComponent(emp.email)}`));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(emp.id);

    const read = await h.as(h.admin).get(people(`/employees/${emp.id}`));
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ id: emp.id, currency: 'USD' });

    const updated = await h.as(h.admin).patch(people(`/employees/${emp.id}`), { jobTitle: 'Staff Engineer' });
    expect(updated.status).toBe(200);
    expect(updated.body.jobTitle).toBe('Staff Engineer');
    expect((await h.as(h.admin).patch(people(`/employees/${emp.id}`), {})).status).toBe(422);

    expect((await h.as(h.admin).delete(people(`/employees/${emp.id}`))).status).toBe(204);
    expect((await h.as(h.admin).get(people(`/employees/${emp.id}`))).status).toBe(404);
  });

  it('validates employee input', async () => {
    expect((await h.as(h.admin).post(people('/employees'), employeeBody({ email: 'nope' }))).status).toBe(422);
    expect((await h.as(h.admin).post(people('/employees'), employeeBody({ joinDate: '05/01/2026' }))).status).toBe(422);
    expect((await h.as(h.admin).post(people('/employees'), employeeBody({ salary: -1 }))).status).toBe(422);
    expect((await h.as(h.admin).get(people(`/employees/${MISSING}`))).status).toBe(404);
  });

  it('provisions a login that stays closed until onboarding completes', async () => {
    const emp = await createEmployee({ enableLogin: true, password: TEST_PASSWORD });
    expect(emp.userId).toEqual(expect.any(String));
    expect(emp.status).toBe('pending');
    const login = await h.login(emp.email, TEST_PASSWORD);
    expect(login.status).not.toBe(200);
  });

  it('serves stats, options, export, org chart and headcount', async () => {
    for (const path of ['/employees/stats', '/employees/options', '/employees/export', '/org-chart', '/headcount/departments', '/headcount/designations']) {
      expect((await h.as(h.admin).get(people(path))).status, path).toBe(200);
    }
  });

  it('keeps employees inside their workspace', async () => {
    const emp = await createEmployee();
    expect((await h.as(h.admin).get(people(`/employees/${emp.id}`, h.otherWorkspaceId))).status).toBe(404);
  });

  it('a manager cannot create an employee login with the admin role', async () => {
    const manager = await h.seedUser({ label: 'emp-mgr', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const adminRole = await h.db.query<{ id: string }>(`SELECT id FROM core_roles WHERE organization_id IS NULL AND slug = 'admin'`);
    const res = await h.as(manager).post(people('/employees'), employeeBody({ enableLogin: true, roleId: adminRole.rows[0]!.id, password: TEST_PASSWORD }));
    expect(res.status).toBe(403);
  });
});

describe('employee self-service', () => {
  it('creates and edits your own profile without touching HR fields', async () => {
    const me = await staff('self');
    const mine = await h.as(me).get(people('/employees/me'));
    expect(mine.status).toBe(200);
    expect(mine.body.employee.id).toBe(me.employeeId);

    const res = await h.as(me).patch(people('/employees/me'), { phone: '+1 555 0100', bio: 'E2E bio', salary: 999999, jobTitle: 'CEO' });
    expect(res.status).toBe(200);
    const stored = await h.db.query(`SELECT phone, bio, salary, job_title FROM peo_employees WHERE id = $1`, [me.employeeId]);
    expect(stored.rows[0]).toMatchObject({ phone: '+1 555 0100', bio: 'E2E bio' });
    expect(stored.rows[0].job_title).not.toBe('CEO');
    expect(Number(stored.rows[0].salary ?? 0)).not.toBe(999999);
  });

  it('cannot read colleagues through HR routes', async () => {
    const a = await staff('self-a');
    const b = await staff('self-b');
    expect((await h.as(a).get(people(`/employees/${b.employeeId}`))).status).toBe(403);
    expect((await h.as(a).patch(people(`/employees/${b.employeeId}`), { jobTitle: 'x' })).status).toBe(403);
  });
});

describe('leave', () => {
  let leaveTypeId: string;

  beforeAll(async () => {
    const res = await h.as(h.admin).post(people('/leave/types'), { code: `E2E${Date.now().toString(36).slice(-6)}`, name: 'E2E Unpaid', isPaid: false });
    expect(res.status).toBe(201);
    leaveTypeId = res.body.id;
  });

  async function request(user: TestUser, startDate = '2027-06-07', endDate = '2027-06-08') {
    const res = await h.as(user).post(people('/leave/requests'), { leaveTypeId, startDate, endDate, reason: 'E2E trip' });
    expect(res.status).toBe(201);
    return res.body as { id: string; status: string; employeeId: string };
  }

  it('lists leave types and keeps policy changes to HR', async () => {
    const me = await staff('leave-types');
    const types = await h.as(me).get(people('/leave/types'));
    expect(types.status).toBe(200);
    expect(JSON.stringify(types.body)).toContain(leaveTypeId);
    expect((await h.as(me).post(people('/leave/types'), { code: 'NOPE', name: 'Nope', isPaid: false })).status).toBe(403);
  });

  it('lets the direct manager approve but never the requester', async () => {
    const manager = await staff('leave-boss');
    const report = await staff('leave-report');
    await h.as(h.admin).patch(people(`/employees/${report.employeeId}`), { managerId: manager.employeeId });

    const req = await request(report);
    expect(req.status).toBe('pending');
    const self = await h.as(report).post(people(`/leave/requests/${req.id}/approve`), {});
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('LEAVE_SELF_APPROVAL');

    const approved = await h.as(manager).post(people(`/leave/requests/${req.id}/approve`), { comment: 'E2E ok' });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    const again = await h.as(manager).post(people(`/leave/requests/${req.id}/approve`), {});
    expect(again.status).toBe(409);
  });

  it('hides a request from unrelated colleagues', async () => {
    const owner = await staff('leave-owner');
    const nosy = await staff('leave-nosy');
    const req = await request(owner, '2027-07-05', '2027-07-05');
    expect([403, 404]).toContain((await h.as(nosy).get(people(`/leave/requests/${req.id}`))).status);
    expect((await h.as(nosy).post(people(`/leave/requests/${req.id}/approve`), {})).status).toBe(403);
    expect((await h.as(nosy).post(people(`/leave/requests/${req.id}/cancel`), {})).status).toBe(403);
  });

  it('cancels your own pending request and refuses overlaps', async () => {
    const me = await staff('leave-cancel');
    const req = await request(me, '2027-08-02', '2027-08-03');
    const overlap = await h.as(me).post(people('/leave/requests'), { leaveTypeId, startDate: '2027-08-03', endDate: '2027-08-04', reason: 'E2E' });
    expect(overlap.status).toBe(409);
    const cancelled = await h.as(me).post(people(`/leave/requests/${req.id}/cancel`), { reason: 'E2E plans changed' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
  });

  it('validates leave requests', async () => {
    const me = await staff('leave-validate');
    expect((await h.as(me).post(people('/leave/requests'), { leaveTypeId, startDate: '2027-09-10', endDate: '2027-09-01' })).status).toBe(422);
    expect((await h.as(me).post(people('/leave/requests'), { leaveTypeId: MISSING, startDate: '2027-09-01', endDate: '2027-09-01' })).status).toBe(404);
    expect((await h.as(me).post(people('/leave/requests'), { leaveTypeId, startDate: '2027-09-01', endDate: '2027-09-01', employeeId: h.member.id })).status).not.toBe(201);
  });

  it('shows your balances and the leave overview', async () => {
    const me = await staff('leave-bal');
    expect((await h.as(me).get(people('/leave/balances/me'))).status).toBe(200);
    expect((await h.as(me).get(people('/leave/overview'))).status).toBe(200);
    expect((await h.as(me).post(people('/leave/balances/adjust'), { employeeId: me.employeeId, leaveTypeId, days: 30, reason: 'E2E free days' })).status).toBe(403);
  });
});

describe('employee documents', () => {
  function upload(name: string, extra: Record<string, string> = {}) {
    const data = new FormData();
    data.append('name', name);
    for (const [k, v] of Object.entries(extra)) data.append(k, v);
    data.append('file', new Blob([PDF], { type: 'application/pdf' }), 'e2e.pdf');
    return data;
  }

  it('files a document under yourself and keeps it from colleagues', async () => {
    const owner = await staff('doc-owner');
    const other = await staff('doc-other');
    const created = await h.as(owner).post(people('/documents'), upload('E2E Passport'));
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect(created.body.employeeId).toBe(owner.employeeId);

    expect((await h.as(owner).get(people(`/documents/${id}`))).status).toBe(200);
    expect((await h.as(owner).get(people(`/documents/${id}/download`))).status).toBe(200);
    expect([403, 404]).toContain((await h.as(other).get(people(`/documents/${id}`))).status);
    expect([403, 404]).toContain((await h.as(other).get(people(`/documents/${id}/download`))).status);
    expect([403, 404]).toContain((await h.as(other).delete(people(`/documents/${id}`))).status);
  });

  it('refuses filing a document under someone else', async () => {
    const owner = await staff('doc-filer');
    const victim = await staff('doc-victim');
    const res = await h.as(owner).post(people('/documents'), upload('E2E Not yours', { employeeId: victim.employeeId }));
    expect(res.status).toBe(403);
  });
});

describe('workplace and announcements', () => {
  it('manages locations and holidays as HR and lets employees read holidays', async () => {
    const location = await h.as(h.admin).post(people('/locations'), { name: `E2E Office ${++counter}` });
    expect(location.status).toBe(201);
    expect((await h.as(h.admin).patch(people(`/locations/${location.body.id}`), { name: 'E2E HQ' })).status).toBe(200);

    const holiday = await h.as(h.admin).post(people('/holidays'), { name: 'E2E Founders Day', date: '2027-05-20' });
    expect(holiday.status).toBe(201);
    const list = await h.as(h.member).get(people('/holidays?year=2027'));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(holiday.body.id);
    expect((await h.as(h.member).post(people('/holidays'), { name: 'E2E Day off', date: '2027-05-21' })).status).toBe(403);

    expect((await h.as(h.admin).delete(people(`/holidays/${holiday.body.id}`))).status).toBe(204);
    expect((await h.as(h.admin).delete(people(`/locations/${location.body.id}`))).status).toBe(204);
  });

  it('publishes announcements to employees', async () => {
    const created = await h.as(h.admin).post(people('/announcements'), { title: 'E2E Hello all', content: 'E2E body', status: 'published' });
    expect(created.status).toBe(201);
    const list = await h.as(h.member).get(people('/announcements'));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(created.body.id);
    expect((await h.as(h.member).post(people('/announcements'), { title: 'E2E', content: 'E2E' })).status).toBe(403);
    expect((await h.as(h.admin).patch(people(`/announcements/${created.body.id}`), { title: 'E2E Updated' })).status).toBe(200);
    expect((await h.as(h.admin).delete(people(`/announcements/${created.body.id}`))).status).toBe(204);
  });

  it('serves the dashboard to HR only and notifications to everyone', async () => {
    expect((await h.as(h.admin).get(people('/dashboard'))).status).toBe(200);
    expect((await h.as(h.member).get(people('/dashboard'))).status).toBe(403);
    expect((await h.as(h.member).get(people('/notifications'))).status).toBe(200);
    expect((await h.as(h.member).get(people('/notifications/unread-count'))).status).toBe(200);
  });
});
