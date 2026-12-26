import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workFixtures } from './fixtures.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const people = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/people${rest}`;

type Staff = TestUser & { employeeId: string };

async function staff(label: string, roles = ['member']): Promise<Staff> {
  const user = await h.seedUser({ label, roles, memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const ensured = await h.as(user).post(people('/employees/me/ensure'));
  expect([200, 201]).toContain(ensured.status);
  const employeeId: string = ensured.body.employee.id;
  await h.db.query(`UPDATE peo_employees SET status = 'active' WHERE id = $1`, [employeeId]);
  return { ...user, employeeId };
}

async function team(label: string, roles = ['member']) {
  const boss = await staff(`${label}-boss`);
  const me = await staff(`${label}-me`, roles);
  const peer = await staff(`${label}-peer`);
  await h.db.query(`UPDATE peo_employees SET manager_id = $1 WHERE id = $2`, [boss.employeeId, me.employeeId]);
  return { boss, me, peer };
}

describe('timesheets', () => {
  const week = '2026-11-30';

  async function submittedSheet(me: Staff) {
    const entry = await h.as(me).post(people('/timesheets/entries'), { date: week, hours: 2, description: 'E2E work' });
    expect(entry.status).toBe(201);
    const submitted = await h.as(me).post(people('/timesheets/submit'), { weekStart: week });
    expect(submitted.status).toBe(200);
    const sheet = (await h.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM peo_timesheets WHERE employee_id = $1`,
      [me.employeeId],
    )).rows[0]!;
    expect(sheet.status).toBe('submitted');
    return { sheetId: sheet.id, entryId: entry.body.entry?.id ?? entry.body.id };
  }

  it('logs time, submits, locks the week and lets the manager approve', async () => {
    const { boss, me, peer } = await team('ts');
    const { sheetId, entryId } = await submittedSheet(me);

    expect((await h.as(me).post(people('/timesheets/entries'), { date: week, hours: 1, description: 'late' })).status).toBe(409);
    expect([403, 404, 409]).toContain((await h.as(me).patch(people(`/timesheets/entries/${entryId}`), { hours: 9 })).status);
    expect((await h.as(me).post(people('/timesheets/submit'), { weekStart: week })).status).toBe(409);

    expect((await h.as(me).post(people(`/timesheets/${sheetId}/approve`), {})).status).toBe(403);
    expect((await h.as(peer).post(people(`/timesheets/${sheetId}/approve`), {})).status).toBe(403);
    expect((await h.as(boss).post(people(`/timesheets/${sheetId}/approve`), { note: 'E2E ok' })).status).toBe(200);
    expect((await h.as(boss).post(people(`/timesheets/${sheetId}/reject`), {})).status).toBe(409);
  });

  it('stops a manager-level user approving their own timesheet', async () => {
    const { me } = await team('ts-mgr', ['manager']);
    const { sheetId } = await submittedSheet(me);
    const res = await h.as(me).post(people(`/timesheets/${sheetId}/approve`), {});
    expect(res.status).toBe(403);
    expect(res.body.error?.code ?? res.body.code).toBe('PEOPLE_SELF_APPROVAL');
  });

  it('refuses empty submissions and logging for someone else', async () => {
    const { me, peer } = await team('ts-bad');
    expect((await h.as(me).post(people('/timesheets/submit'), { weekStart: '2026-11-23' })).status).toBe(422);
    expect(
      (await h.as(me).post(people('/timesheets/entries'), { employeeId: peer.employeeId, date: week, hours: 1 })).status,
    ).toBe(403);
    expect((await h.as(me).post(people('/timesheets/entries'), { date: week, hours: 30 })).status).toBe(422);
  });

  it('keeps other people\'s weeks private', async () => {
    const { me, peer } = await team('ts-priv');
    await submittedSheet(me);
    expect((await h.as(peer).get(people(`/timesheets/week?weekStart=${week}&employeeId=${me.employeeId}`))).status).toBe(403);
  });
});

describe('overtime', () => {
  const allowOvertime = async (...users: Staff[]) => {
    const f = await workFixtures(h);
    for (const user of users) await f.grant(user, 'people.overtime', 100);
  };

  it('is not part of the plain member role', async () => {
    const me = await staff('ot-none');
    expect((await h.as(me).get(people('/overtime'))).status).toBe(403);
  });

  it('requests overtime and has only the manager decide', async () => {
    const { boss, me, peer } = await team('ot');
    await allowOvertime(boss, me, peer);
    const created = await h.as(me).post(people('/overtime'), { date: '2026-12-05', minutes: 90, reason: 'E2E release' });
    expect(created.status).toBe(201);
    const id: string = created.body.request.id;

    expect((await h.as(me).post(people('/overtime'), { date: '2026-12-05', minutes: 30, reason: 'E2E again' })).status).toBe(409);
    expect((await h.as(me).post(people(`/overtime/${id}/approve`), {})).status).toBe(403);
    expect((await h.as(peer).post(people(`/overtime/${id}/approve`), {})).status).toBe(403);
    expect((await h.as(peer).post(people(`/overtime/${id}/cancel`))).status).toBe(403);
    expect([403, 404]).toContain((await h.as(peer).get(people(`/overtime/${id}`))).status);

    const approved = await h.as(boss).post(people(`/overtime/${id}/approve`), { approvedMinutes: 60 });
    expect(approved.status).toBe(200);
    expect((await h.as(boss).post(people(`/overtime/${id}/reject`), {})).status).toBe(409);
    expect((await h.as(peer).get(people('/overtime?view=review'))).status).toBe(403);
  });

  it('validates overtime requests', async () => {
    const me = await staff('ot-bad');
    await allowOvertime(me);
    expect((await h.as(me).post(people('/overtime'), { date: '2026-12-06', minutes: 5, reason: 'E2E' })).status).toBe(422);
    expect((await h.as(me).put(people(`/overtime/threshold/${me.employeeId}`), { weeklyMinutes: 1 })).status).toBe(403);
  });
});

describe('attendance', () => {
  it('clocks in and out', async () => {
    const me = await staff('att-clock');
    const started = await h.as(me).post(people('/attendance/start'), {});
    expect([200, 201]).toContain(started.status);
    expect((await h.as(me).post(people('/attendance/start'), {})).status).toBe(409);
    expect((await h.as(me).get(people('/attendance/status'))).status).toBe(200);
    const stopped = await h.as(me).post(people('/attendance/stop'), {});
    expect([200, 201]).toContain(stopped.status);
  });

  it('keeps attendance administration to HR', async () => {
    const me = await staff('att-admin');
    expect((await h.as(me).get(people('/attendance/settings'))).status).toBe(200);
    expect((await h.as(me).put(people('/attendance/settings'), {})).status).toBe(403);
    expect((await h.as(me).get(people('/attendance/devices'))).status).toBe(403);
    expect((await h.as(me).get(people('/attendance/audit'))).status).toBe(403);
    expect((await h.as(me).post(people('/attendance/auto-close'), {})).status).toBe(403);
    expect((await h.as(h.admin).get(people('/attendance/devices'))).status).toBe(200);
  });
});
