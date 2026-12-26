import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workFixtures, type WorkFixtures } from './fixtures.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let f: WorkFixtures;
let counter = 0;

const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness();
  f = await workFixtures(h);
});

afterAll(async () => {
  await h?.close();
});

const teams = (rest = '') => `${f.ws()}/teams${rest}`;

/** A workspace member who can use team routes (people.teams WRITE) without seeing every team. */
async function teamUser(label: string): Promise<TestUser> {
  const user = await h.seedUser({ label, roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  await f.grant(user, 'people.teams', 300);
  return user;
}

async function createTeam(leadUserId: string, actor: TestUser = h.admin) {
  const res = await h.as(actor).post(teams(), { name: `E2E Team ${Date.now().toString(36)}${++counter}`, leadUserId });
  expect(res.status).toBe(201);
  return res.body as { id: string; name: string; myRole: string | null; memberCount: number };
}

function tokenFor(email: string) {
  const token = h.lastMailTo(email)?.text.match(/token=([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw new Error(`no team invitation mailed to ${email}`);
  return token;
}

describe('team CRUD', () => {
  it('requires authentication and the people.teams permission', async () => {
    expect((await h.anon.get(teams())).status).toBe(401);
    expect((await h.as(h.member).get(teams())).status).toBe(403);
  });

  it('creates a team with a lead and the creator as manager', async () => {
    const lead = await teamUser('lead');
    const team = await createTeam(lead.id);
    expect(team).toMatchObject({ memberCount: 2, projectCount: 0 });

    const detail = await h.as(h.admin).get(teams(`/${team.id}`));
    expect(detail.status).toBe(200);
    expect(detail.body.team).toMatchObject({ id: team.id, myRole: 'manager' });
    expect(detail.body.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: lead.id, role: 'lead' }),
        expect.objectContaining({ userId: h.admin.id, role: 'manager' }),
      ]),
    );
  });

  it('refuses duplicate names and a lead outside the workspace', async () => {
    const team = await createTeam(h.admin.id);
    const dup = await h.as(h.admin).post(teams(), { name: team.name, leadUserId: h.admin.id });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('TEAM_NAME_TAKEN');
    expect((await h.as(h.admin).post(teams(), { name: 'E2E Outsider Led', leadUserId: h.outsider.id })).status).toBe(422);
    expect((await h.as(h.admin).post(teams(), { name: 'E', leadUserId: h.admin.id })).status).toBe(422);
  });

  it('lists all teams for admins but only joined teams for others', async () => {
    const user = await teamUser('lister');
    const mine = await createTeam(user.id);
    const other = await createTeam(h.admin.id);

    const adminList = (await h.as(h.admin).get(teams())).body.map((t: { id: string }) => t.id);
    expect(adminList).toEqual(expect.arrayContaining([mine.id, other.id]));

    const userList = (await h.as(user).get(teams())).body.map((t: { id: string }) => t.id);
    expect(userList).toContain(mine.id);
    expect(userList).not.toContain(other.id);
    expect((await h.as(user).get(teams(`/${other.id}`))).status).toBe(404);
  });

  it('updates a team with UPDATE permission and refuses lower levels, even for the lead', async () => {
    const lead = await teamUser('editor-lead');
    const team = await createTeam(lead.id);

    const res = await h.as(h.admin).patch(teams(`/${team.id}`), { description: 'E2E described' });
    expect(res.status).toBe(200);
    const stored = await h.db.query(`SELECT description FROM wrk_teams WHERE id = $1`, [team.id]);
    expect(stored.rows[0]?.description).toBe('E2E described');

    expect((await h.as(lead).patch(teams(`/${team.id}`), { description: 'nope' })).status).toBe(403);
    const other = await createTeam(h.admin.id);
    expect((await h.as(h.admin).patch(teams(`/${team.id}`), { name: other.name })).body.code).toBe('TEAM_NAME_TAKEN');
  });

  it('serves the overview', async () => {
    const res = await h.as(h.admin).get(teams('/overview'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ teamCount: expect.any(Number) }));
  });
});

describe('team members', () => {
  it('adds, promotes and removes members', async () => {
    const lead = await teamUser('m-lead');
    const next = await teamUser('m-next');
    const team = await createTeam(lead.id);

    const added = await h.as(h.admin).post(teams(`/${team.id}/members`), { userId: next.id, role: 'member' });
    expect(added.status).toBe(200);
    const again = await h.as(h.admin).post(teams(`/${team.id}/members`), { userId: next.id });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_MEMBER');
    expect((await h.as(h.admin).post(teams(`/${team.id}/members`), { userId: h.outsider.id })).status).toBe(422);

    const promoted = await h.as(h.admin).patch(teams(`/${team.id}/members/${next.id}`), { role: 'lead' });
    expect(promoted.status).toBe(200);
    const roles = await h.db.query(`SELECT user_id, role FROM wrk_team_members WHERE team_id = $1`, [team.id]);
    const byUser = Object.fromEntries(roles.rows.map((r) => [r.user_id, r.role]));
    expect(byUser[next.id]).toBe('lead');
    expect(byUser[lead.id]).not.toBe('lead');

    const removeLead = await h.as(h.admin).delete(teams(`/${team.id}/members/${next.id}`));
    expect(removeLead.status).toBe(422);
    expect((await h.as(h.admin).delete(teams(`/${team.id}/members/${lead.id}`))).status).toBe(200);
    expect((await h.as(h.admin).delete(teams(`/${team.id}/members/${lead.id}`))).status).toBe(404);
  });

  it('lets a member leave but not remove others', async () => {
    const lead = await teamUser('leave-lead');
    const a = await teamUser('leave-a');
    const b = await teamUser('leave-b');
    const team = await createTeam(lead.id);
    await h.as(h.admin).post(teams(`/${team.id}/members`), { userId: a.id });
    await h.as(h.admin).post(teams(`/${team.id}/members`), { userId: b.id });

    expect((await h.as(a).delete(teams(`/${team.id}/members/${b.id}`))).status).toBe(403);
    expect((await h.as(a).delete(teams(`/${team.id}/members/${a.id}`))).status).toBe(200);
  });

  it('refuses demoting the current lead', async () => {
    const lead = await teamUser('demote-lead');
    const team = await createTeam(lead.id);
    expect((await h.as(h.admin).patch(teams(`/${team.id}/members/${lead.id}`), { role: 'member' })).status).toBe(422);
  });
});

describe('team invitations', () => {
  it('invites by mail, previews and accepts by token (signed in)', async () => {
    const lead = await teamUser('inv-lead');
    const invitee = await teamUser('inv-invitee');
    const team = await createTeam(lead.id);

    const res = await h.as(lead).post(teams(`/${team.id}/invitations`), { userIds: [invitee.id, h.outsider.id, lead.id], role: 'member' });
    expect(res.status).toBe(200);
    expect(res.body.invited).toEqual([expect.objectContaining({ userId: invitee.id })]);
    expect(res.body.skipped).toEqual(
      expect.arrayContaining([
        { userId: h.outsider.id, reason: 'not_in_workspace' },
        { userId: lead.id, reason: 'already_member' },
      ]),
    );
    const token = tokenFor(invitee.email);

    const preview = await h.as(invitee).get(`/api/v1/teams/invitations/preview?token=${token}`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ teamId: team.id, role: 'member', status: 'pending' });

    const accepted = await h.as(invitee).post('/api/v1/teams/invitations/respond', { token, decision: 'accept' });
    expect(accepted.body).toMatchObject({ changed: true, status: 'accepted', teamId: team.id });
    expect((await h.as(invitee).post('/api/v1/teams/invitations/respond', { token, decision: 'decline' })).body).toMatchObject({ changed: false });
    expect((await h.as(invitee).get(teams(`/${team.id}`))).status).toBe(200);
  });

  it('previews an emailed invitation without signing in', async () => {
    const invitee = await teamUser('anon-invitee');
    const team = await createTeam(h.admin.id);
    await h.as(h.admin).post(teams(`/${team.id}/invitations`), { userIds: [invitee.id], role: 'member' });
    const res = await h.anon.get(`/api/v1/teams/invitations/preview?token=${tokenFor(invitee.email)}`);
    expect(res.status).toBe(200);
  });

  it('declines in-app and hides other users’ invitations', async () => {
    const invitee = await teamUser('decline');
    const team = await createTeam(h.admin.id);
    const res = await h.as(h.admin).post(teams(`/${team.id}/invitations`), { userIds: [invitee.id], role: 'manager' });
    const invitationId = res.body.invited[0].invitationId;

    expect((await h.as(h.member).post(`/api/v1/teams/invitations/${invitationId}/accept`)).status).toBe(404);
    const declined = await h.as(invitee).post(`/api/v1/teams/invitations/${invitationId}/decline`);
    expect(declined.body).toMatchObject({ changed: true, status: 'declined' });
    expect((await h.as(invitee).get(teams(`/${team.id}`))).status).toBe(404);
  });

  it('only lets a manager invite plain members', async () => {
    const lead = await teamUser('role-lead');
    const manager = await teamUser('role-manager');
    const target = await teamUser('role-target');
    const team = await createTeam(lead.id);
    await h.as(h.admin).post(teams(`/${team.id}/members`), { userId: manager.id, role: 'manager' });

    expect((await h.as(manager).post(teams(`/${team.id}/invitations`), { userIds: [target.id], role: 'manager' })).status).toBe(403);
    expect((await h.as(manager).post(teams(`/${team.id}/invitations`), { userIds: [target.id], role: 'member' })).status).toBe(200);
  });

  it('validates token input', async () => {
    expect((await h.as(h.member).get('/api/v1/teams/invitations/preview?token=x')).status).toBe(422);
    expect((await h.as(h.member).get(`/api/v1/teams/invitations/preview?token=${'b'.repeat(64)}`)).status).toBe(404);
  });
});

describe('team projects', () => {
  it('links and unlinks a project', async () => {
    const team = await createTeam(h.admin.id);
    const project = await f.createProject();
    const linked = await h.as(h.admin).post(teams(`/${team.id}/projects`), { projectId: project.id });
    expect(linked.status).toBe(200);
    expect(linked.body).toEqual([expect.objectContaining({ id: project.id })]);
    expect((await h.as(h.admin).post(teams(`/${team.id}/projects`), { projectId: MISSING })).status).toBe(404);
    expect((await h.as(h.admin).delete(teams(`/${team.id}/projects/${project.id}`))).status).toBe(204);
    const detail = await h.as(h.admin).get(teams(`/${team.id}`));
    expect(detail.body.projects).toEqual([]);
  });

  it('opens linked projects to team members', async () => {
    const lead = await teamUser('linked-lead');
    const team = await createTeam(lead.id);
    const project = await f.createProject();
    await h.as(h.admin).post(teams(`/${team.id}/projects`), { projectId: project.id });
    expect((await h.as(lead).get(`${f.ws()}/projects/${project.id}`)).status).toBe(200);
  });

  it('refuses linking a project the manager cannot open', async () => {
    const lead = await teamUser('link-hidden-lead');
    const team = await createTeam(lead.id);
    const hidden = await f.createProject();
    expect((await h.as(lead).post(teams(`/${team.id}/projects`), { projectId: hidden.id })).status).toBe(404);
  });
});
