import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workFixtures, type WorkFixtures } from './fixtures.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let f: WorkFixtures;
let colleague: TestUser;

const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness();
  f = await workFixtures(h);
  colleague = await h.seedUser({ label: 'cal-colleague', roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

const cal = (rest = '') => `${f.ws()}/calendar${rest}`;
const feed = (user: TestUser, from = '2027-03-01', to = '2027-03-31') => h.as(user).get(cal(`/feed?from=${from}&to=${to}`));
const feedIds = async (user: TestUser) => (await feed(user)).body.events.map((e: { id: string }) => e.id);

async function createEvent(user: TestUser, extra: Record<string, unknown> = {}) {
  const res = await h.as(user).post(cal('/events'), {
    title: 'E2E Standup',
    startsAt: '2027-03-10T09:00:00Z',
    endsAt: '2027-03-10T09:15:00Z',
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; organizerUserId: string; attendeeUserIds: string[]; visibility: string; status: string };
}

describe('calendar feed', () => {
  it('requires authentication and workspace membership', async () => {
    expect((await h.anon.get(cal('/feed?from=2027-03-01&to=2027-03-31'))).status).toBe(401);
    expect((await feed(h.outsider)).status).toBe(404);
  });

  it('validates the range', async () => {
    expect((await h.as(h.member).get(cal('/feed?from=2027-03-01'))).status).toBe(422);
    const backwards = await feed(h.member, '2027-03-31', '2027-03-01');
    expect(backwards.status).toBe(422);
    expect(backwards.body.code).toBe('INVALID_RANGE');
    expect((await feed(h.member, '2027-01-01', '2027-12-31')).body.code).toBe('RANGE_TOO_LONG');
  });
});

describe('calendar events', () => {
  it('creates an event with the organizer as attendee and shows it in range', async () => {
    const event = await createEvent(h.member, { attendeeUserIds: [colleague.id], location: 'Room 1' });
    expect(event).toMatchObject({ organizerUserId: h.member.id, visibility: 'workspace', status: 'confirmed', eventType: 'meeting' });
    expect(event.attendeeUserIds).toEqual(expect.arrayContaining([h.member.id, colleague.id]));

    expect(await feedIds(colleague)).toContain(event.id);
    expect((await feed(h.member, '2027-04-01', '2027-04-30')).body.events.map((e: { id: string }) => e.id)).not.toContain(event.id);
    expect((await h.as(colleague).get(cal(`/events/${event.id}`))).status).toBe(200);
  });

  it('validates the body', async () => {
    const base = { title: 'E2E x', startsAt: '2027-03-10T10:00:00Z', endsAt: '2027-03-10T11:00:00Z' };
    expect((await h.as(h.member).post(cal('/events'), { ...base, endsAt: '2027-03-10T09:00:00Z' })).status).toBe(422);
    expect((await h.as(h.member).post(cal('/events'), { ...base, meetingUrl: 'javascript:alert(1)' })).status).toBe(422);
    expect((await h.as(h.member).post(cal('/events'), { ...base, eventType: 'party' })).status).toBe(422);
    expect((await h.as(h.member).post(cal('/events'), { ...base, startsAt: '2027-03-10' })).status).toBe(422);
  });

  it('keeps private events to the organizer and attendees', async () => {
    const event = await createEvent(h.member, { visibility: 'private', title: 'E2E 1:1', attendeeUserIds: [h.admin.id] });
    expect(await feedIds(colleague)).not.toContain(event.id);
    expect((await h.as(colleague).get(cal(`/events/${event.id}`))).status).toBe(404);
    expect(await feedIds(h.admin)).toContain(event.id);
  });

  it('lets only the organizer or an org admin edit or cancel', async () => {
    const organizer = await h.seedUser({ label: 'cal-mgr', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const otherManager = await h.seedUser({ label: 'cal-mgr2', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const event = await createEvent(organizer);
    expect((await h.as(otherManager).patch(cal(`/events/${event.id}`), { title: 'E2E hijack' })).status).toBe(403);
    expect((await h.as(h.member).patch(cal(`/events/${(await createEvent(h.member)).id}`), { title: 'E2E low level' })).status).toBe(403);

    const renamed = await h.as(organizer).patch(cal(`/events/${event.id}`), { title: 'E2E Renamed', endsAt: '2027-03-10T09:30:00Z' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ title: 'E2E Renamed', endsAt: expect.stringContaining('09:30') });

    const cancelled = await h.as(h.admin).post(cal(`/events/${event.id}/cancel`));
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    expect(await feedIds(organizer)).not.toContain(event.id);
  });

  it('needs DELETE level to delete', async () => {
    const event = await createEvent(h.member);
    expect((await h.as(h.member).delete(cal(`/events/${event.id}`))).status).toBe(403);
    expect((await h.as(h.admin).delete(cal(`/events/${event.id}`))).status).toBe(204);
    expect((await h.as(h.admin).get(cal(`/events/${event.id}`))).status).toBe(404);
    expect((await h.as(h.admin).delete(cal(`/events/${MISSING}`))).status).toBe(404);
  });

  it('links an event to a project the organizer can open', async () => {
    const own = await f.createProject(h.member);
    const hidden = await f.createProject();
    const linked = await createEvent(h.member, { projectId: own.id });
    expect(linked).toMatchObject({ projectId: own.id, projectName: own.name });
    const res = await h.as(h.member).post(cal('/events'), {
      title: 'E2E hidden link',
      startsAt: '2027-03-10T09:00:00Z',
      endsAt: '2027-03-10T10:00:00Z',
      projectId: hidden.id,
    });
    expect(res.status).toBe(404);
  });

  it('refuses attendees who are not in the workspace', async () => {
    const res = await h.as(h.member).post(cal('/events'), {
      title: 'E2E foreign attendee',
      startsAt: '2027-03-10T09:00:00Z',
      endsAt: '2027-03-10T10:00:00Z',
      attendeeUserIds: [h.outsider.id],
    });
    expect([404, 422]).toContain(res.status);
  });
});
