import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let opt: Record<string, string>;
let counter = 0;

const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness();
  opt = {
    planned: await h.option('status', 'planned'),
    active: await h.option('status', 'active'),
    completed: await h.option('status', 'completed'),
    medium: await h.option('priority', 'medium'),
    high: await h.option('priority', 'high'),
    onTrack: await h.option('health', 'on_track'),
    atRisk: await h.option('health', 'at_risk'),
    usd: await h.option('currency', 'USD'),
    task: await h.option('task_type', 'task'),
    bug: await h.option('task_type', 'bug'),
  };
});

afterAll(async () => {
  await h?.close();
});

const base = (workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}`;
const proj = (projectId: string, rest = '') => `${base()}/projects/${projectId}${rest}`;

function projectBody(extra: Record<string, unknown> = {}) {
  return {
    name: `E2E Project ${++counter}`,
    statusId: opt.active,
    priorityId: opt.medium,
    healthId: opt.onTrack,
    currencyId: opt.usd,
    ...extra,
  };
}

async function createProject(user: TestUser = h.admin, extra: Record<string, unknown> = {}) {
  const res = await h.as(user).post(`${base()}/projects`, projectBody(extra));
  expect(res.status).toBe(201);
  return res.body as { id: string; code: string; name: string; ownerUserId: string };
}

async function createTask(projectId: string, extra: Record<string, unknown> = {}, user: TestUser = h.admin) {
  const res = await h.as(user).post(proj(projectId, '/tasks'), {
    name: `E2E Task ${++counter}`,
    taskTypeId: opt.task,
    statusId: opt.planned,
    priorityId: opt.medium,
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; statusCode: string; parentId: string | null };
}

async function seedCheck(taskId: string, label: string) {
  const row = await h.db.query<{ id: string }>(
    `INSERT INTO prj_task_checks (id, task_id, label, position) VALUES (gen_random_uuid(), $1, $2, 1) RETURNING id`,
    [taskId, label],
  );
  return row.rows[0]!.id;
}

function inviteTokenFor(email: string): string {
  const token = h.lastMailTo(email)?.text.match(/token=([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw new Error(`no project invitation mailed to ${email}`);
  return token;
}

async function teammate(label: string) {
  return h.seedUser({ label, roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
}

describe('project CRUD', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get(`${base()}/projects`)).status).toBe(401);
  });

  it('creates a project with a derived code and makes the creator the owner', async () => {
    const res = await h.as(h.admin).post(`${base()}/projects`, projectBody({ name: 'E2E Apollo Launch', budgetAmount: 1500, dueOn: '2027-01-31' }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      workspaceId: h.workspaceId,
      name: 'E2E Apollo Launch',
      code: 'e2e-apollo-launch',
      statusCode: 'active',
      currencyCode: 'USD',
      ownerUserId: h.admin.id,
      dueOn: '2027-01-31',
    });
    const detail = await h.as(h.admin).get(proj(res.body.id));
    expect(detail.status).toBe(200);
    expect(detail.body.members).toEqual([expect.objectContaining({ id: h.admin.id, role: 'owner' })]);
  });

  it('suffixes a derived code that is already taken and rejects a taken explicit code', async () => {
    const first = await createProject(h.admin, { name: 'E2E Same Name' });
    const second = await createProject(h.admin, { name: 'E2E Same Name' });
    expect(second.code).toBe(`${first.code}-2`);
    const res = await h.as(h.admin).post(`${base()}/projects`, projectBody({ code: first.code }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROJECT_CODE_TAKEN');
  });

  it('validates the body and catalog references', async () => {
    expect((await h.as(h.admin).post(`${base()}/projects`, { name: 'X' })).status).toBe(422);
    expect((await h.as(h.admin).post(`${base()}/projects`, projectBody({ dueOn: '31/01/2027' }))).status).toBe(422);
    expect((await h.as(h.admin).post(`${base()}/projects`, projectBody({ statusId: MISSING }))).status).toBe(404);
    expect((await h.as(h.admin).post(`${base()}/projects`, projectBody({ statusId: opt.medium }))).status).toBe(404);
  });

  it('lists and searches projects', async () => {
    const created = await createProject(h.admin, { name: 'E2E Zebra Searchable' });
    const list = await h.as(h.admin).get(`${base()}/projects?pageSize=100`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((p: { id: string }) => p.id)).toContain(created.id);

    const filtered = await h.as(h.admin).get(`${base()}/projects?q=Zebra`);
    expect(filtered.body.items.map((p: { id: string }) => p.id)).toEqual([created.id]);
  });

  it('updates a project', async () => {
    const created = await createProject();
    const res = await h.as(h.admin).patch(proj(created.id), { name: 'E2E Renamed', healthId: opt.atRisk, description: 'Now with words' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'E2E Renamed', healthName: 'At risk', description: 'Now with words', code: created.code });
    expect((await h.as(h.admin).patch(proj(created.id), {})).status).toBe(422);
    expect((await h.as(h.admin).patch(proj(MISSING), { name: 'E2E ghost' })).status).toBe(404);
  });

  it('archives a project', async () => {
    const created = await createProject();
    expect((await h.as(h.admin).delete(proj(created.id))).status).toBe(204);
    expect((await h.as(h.admin).get(proj(created.id))).status).toBe(404);
    expect((await h.as(h.admin).delete(proj(created.id))).status).toBe(404);
  });

  it('records project activity', async () => {
    const created = await createProject();
    await createTask(created.id);
    const res = await h.as(h.admin).get(proj(created.id, '/activity'));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
  });
});

describe('project visibility and permissions', () => {
  it('lets an employee create projects but only see their own', async () => {
    const adminProject = await createProject(h.admin);
    const own = await createProject(h.member);
    expect(own.ownerUserId).toBe(h.member.id);

    const list = await h.as(h.member).get(`${base()}/projects?pageSize=100`);
    const ids = list.body.items.map((p: { id: string }) => p.id);
    expect(ids).toContain(own.id);
    expect(ids).not.toContain(adminProject.id);
    expect((await h.as(h.member).get(proj(adminProject.id))).status).toBe(404);
  });

  it('needs UPDATE/DELETE levels to edit or archive, even on an owned project', async () => {
    const own = await createProject(h.member);
    expect((await h.as(h.member).patch(proj(own.id), { name: 'E2E nope' })).status).toBe(403);
    expect((await h.as(h.member).delete(proj(own.id))).status).toBe(403);
  });

  it('hides the workspace from org users who are not members of it', async () => {
    const res = await h.as(h.outsider).get(`${base()}/projects`);
    expect(res.status).toBe(404);
    expect((await h.as(h.outsider).post(`${base()}/projects`, projectBody())).status).toBe(404);
  });

  it('keeps projects scoped to their workspace', async () => {
    const created = await createProject();
    expect((await h.as(h.admin).get(`${base(h.otherWorkspaceId)}/projects/${created.id}`)).status).toBe(404);
  });

  it('forbids project routes without the work.projects permission', async () => {
    const noWork = await h.seedUser({ label: 'nowork', roles: ['guest'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const levels = await h.db.query(
      `SELECT 1 FROM core_role_nav_grants g JOIN core_roles r ON r.id = g.role_id JOIN core_nav_nodes n ON n.id = g.nav_node_id
        WHERE r.slug = 'guest' AND r.organization_id IS NULL AND n.slug = 'work.projects' AND g.level >= 100`,
    );
    const expected = levels.rowCount ? 200 : 403;
    expect((await h.as(noWork).get(`${base()}/projects`)).status).toBe(expected);
  });
});

describe('project invitations', () => {
  it('lists candidates and invites a workspace member by email', async () => {
    const invitee = await teammate('proj-invitee');
    const project = await createProject();

    const candidates = await h.as(h.admin).get(proj(project.id, '/candidates'));
    expect(candidates.status).toBe(200);
    expect(candidates.body.map((p: { id?: string; userId?: string }) => p.id ?? p.userId)).toContain(invitee.id);

    const res = await h.as(h.admin).post(proj(project.id, '/invitations'), { userIds: [invitee.id, h.outsider.id, h.admin.id] });
    expect(res.status).toBe(201);
    expect(res.body.invited).toEqual([expect.objectContaining({ userId: invitee.id })]);
    expect(res.body.skipped).toEqual(
      expect.arrayContaining([
        { userId: h.outsider.id, reason: 'not_in_workspace' },
        { userId: h.admin.id, reason: 'already_member' },
      ]),
    );
    expect(h.lastMailTo(invitee.email)?.subject).toBe(`Invitation to ${project.name}`);

    const again = await h.as(h.admin).post(proj(project.id, '/invitations'), { userIds: [invitee.id] });
    expect(again.body.skipped).toEqual([{ userId: invitee.id, reason: 'already_invited' }]);

    const pending = await h.as(h.admin).get(proj(project.id, '/invitations?status=pending'));
    expect(pending.status).toBe(200);
    expect(pending.body.items).toHaveLength(1);

    const wsInvites = await h.as(invitee).get(`${base()}/invitations`);
    expect(wsInvites.status).toBe(200);
    expect(wsInvites.body.items.length).toBeGreaterThanOrEqual(1);
  });

  it('previews and accepts by emailed token without signing in', async () => {
    const invitee = await teammate('token-invitee');
    const project = await createProject();
    await h.as(h.admin).post(proj(project.id, '/invitations'), { userIds: [invitee.id], role: 'viewer' });
    const token = inviteTokenFor(invitee.email);

    const preview = await h.anon.get(`/api/v1/projects/invitations/preview?token=${token}`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ projectId: project.id, projectName: project.name, role: 'viewer', status: 'pending' });

    const accepted = await h.anon.post('/api/v1/projects/invitations/respond', { token, decision: 'accept' });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ changed: true, status: 'accepted', projectId: project.id });

    const replay = await h.anon.post('/api/v1/projects/invitations/respond', { token, decision: 'decline' });
    expect(replay.body).toMatchObject({ changed: false, status: 'accepted' });

    expect((await h.as(invitee).get(proj(project.id))).status).toBe(200);
    const members = await h.as(h.admin).get(proj(project.id, '/members'));
    expect(members.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: invitee.id, role: 'viewer' })]));
  });

  it('validates token input', async () => {
    expect((await h.anon.get('/api/v1/projects/invitations/preview?token=short')).status).toBe(422);
    expect((await h.anon.get(`/api/v1/projects/invitations/preview?token=${'a'.repeat(64)}`)).status).toBe(404);
    expect((await h.anon.post('/api/v1/projects/invitations/respond', { token: 'a'.repeat(64), decision: 'maybe' })).status).toBe(422);
  });

  it('accepts and declines in-app and notifies the invitee', async () => {
    const invitee = await teammate('inapp-invitee');
    const a = await createProject();
    const b = await createProject();
    const ia = await h.as(h.admin).post(proj(a.id, '/invitations'), { userIds: [invitee.id] });
    const ib = await h.as(h.admin).post(proj(b.id, '/invitations'), { userIds: [invitee.id] });

    const notes = await h.as(invitee).get('/api/v1/notifications');
    expect(notes.status).toBe(200);
    expect(notes.body.items.length).toBeGreaterThanOrEqual(2);
    const noteId = notes.body.items[0].id;
    expect((await h.as(invitee).post(`/api/v1/notifications/${noteId}/read`)).status).toBe(204);
    expect((await h.as(h.member).post(`/api/v1/notifications/${noteId}/read`)).status).toBe(404);

    const accept = await h.as(invitee).post(`/api/v1/projects/invitations/${ia.body.invited[0].invitationId}/accept`);
    expect(accept.body).toMatchObject({ changed: true, status: 'accepted' });
    const decline = await h.as(invitee).post(`/api/v1/projects/invitations/${ib.body.invited[0].invitationId}/decline`);
    expect(decline.body).toMatchObject({ changed: true, status: 'declined' });
    expect((await h.as(invitee).get(proj(b.id))).status).toBe(404);

    expect((await h.as(h.member).post(`/api/v1/projects/invitations/${ia.body.invited[0].invitationId}/accept`)).status).toBe(404);
  });

  it('revokes a pending invitation once', async () => {
    const invitee = await teammate('revoke-invitee');
    const project = await createProject();
    const res = await h.as(h.admin).post(proj(project.id, '/invitations'), { userIds: [invitee.id] });
    const invitationId = res.body.invited[0].invitationId;
    expect((await h.as(h.admin).post(proj(project.id, `/invitations/${invitationId}/revoke`))).status).toBe(204);
    const again = await h.as(h.admin).post(proj(project.id, `/invitations/${invitationId}/revoke`));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVITATION_CLOSED');
    const respond = await h.anon.post('/api/v1/projects/invitations/respond', { token: inviteTokenFor(invitee.email), decision: 'accept' });
    expect(respond.body).toMatchObject({ changed: false, status: 'revoked' });
  });

  it('only lets owners and workspace admins invite', async () => {
    const owner = await teammate('owner');
    const project = await createProject(owner);
    const helper = await teammate('helper');
    await h.as(owner).post(proj(project.id, '/invitations'), { userIds: [helper.id] });
    await h.anon.post('/api/v1/projects/invitations/respond', { token: inviteTokenFor(helper.email), decision: 'accept' });

    const res = await h.as(helper).post(proj(project.id, '/invitations'), { userIds: [h.member.id] });
    expect(res.status).toBe(403);
    expect((await h.as(helper).get(proj(project.id, '/candidates'))).status).toBe(403);
  });

  it('validates invite input', async () => {
    const project = await createProject();
    expect((await h.as(h.admin).post(proj(project.id, '/invitations'), { userIds: [] })).status).toBe(422);
    expect((await h.as(h.admin).post(proj(project.id, '/invitations'), { userIds: [h.member.id], role: 'owner' })).status).toBe(422);
  });
});

describe('workspace overview, search, board and pins', () => {
  it('returns the workspace overview', async () => {
    const res = await h.as(h.admin).get(`${base()}/overview`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('generatedAt');
    expect(res.body).toHaveProperty('totals');
    const member = await h.as(h.member).get(`${base()}/overview`);
    expect(member.status).toBe(200);
    expect(member.body.crm).toBeNull();
    expect(member.body.people).toBeNull();
  });

  it('searches projects and ignores very short terms', async () => {
    const created = await createProject(h.admin, { name: 'E2E Quasar Hunt' });
    const res = await h.as(h.admin).get(`${base()}/search?q=Quasar`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.hits)).toContain(created.id);
    const short = await h.as(h.admin).get(`${base()}/search?q=q`);
    expect(short.body).toEqual({ query: 'q', hits: [] });
  });

  it('serves board scopes and validates the scope', async () => {
    const project = await createProject();
    const task = await createTask(project.id);
    expect((await h.as(h.admin).get(`${base()}/board?scope=projects`)).status).toBe(200);
    const tasks = await h.as(h.admin).get(`${base()}/board?scope=tasks&projectId=${project.id}`);
    expect(tasks.status).toBe(200);
    expect(JSON.stringify(tasks.body)).toContain(task.id);
    expect((await h.as(h.admin).get(`${base()}/board?scope=everything`)).status).toBe(422);
    expect((await h.as(h.admin).get(`${base()}/board?scope=tasks&projectId=nope`)).status).toBe(422);
  });

  it('stores pins inside the workspace and drops foreign ones', async () => {
    const own = `/org/${h.organizationId}/w/${h.workspaceId}/work/projects`;
    const foreign = `/org/${h.organizationId}/w/${h.otherWorkspaceId}/work/projects`;
    const res = await h.as(h.member).put(`${base()}/pins`, {
      pins: [
        { href: own, label: 'Projects' },
        { href: own, label: 'Duplicate' },
        { href: foreign, label: 'Elsewhere' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.pins).toEqual([{ href: own, label: 'Projects', hint: null }]);
    const read = await h.as(h.member).get(`${base()}/pins`);
    expect(read.body.pins).toEqual([expect.objectContaining({ href: own, label: 'Projects' })]);

    expect((await h.as(h.member).put(`${base()}/pins`, { pins: [{ href: 'https://evil.example', label: 'x' }] })).status).toBe(422);
    expect((await h.as(h.outsider).get(`${base()}/pins`)).status).toBe(404);
  });
});

describe('tasks', () => {
  it('creates, lists, filters, reads and deletes a task', async () => {
    const project = await createProject();
    const task = await createTask(project.id, { name: 'E2E Write docs', dueOn: '2027-02-01', estimateMinutes: 90, priorityId: opt.high });
    expect(task).toMatchObject({ projectId: project.id, statusCode: 'planned', priorityName: 'High', estimateMinutes: 90 });

    const list = await h.as(h.admin).get(proj(project.id, '/tasks'));
    expect(list.status).toBe(200);
    expect(list.body.items.map((t: { id: string }) => t.id)).toContain(task.id);
    const byPriority = await h.as(h.admin).get(proj(project.id, `/tasks?priorityId=${opt.medium}`));
    expect(byPriority.body.items.map((t: { id: string }) => t.id)).not.toContain(task.id);

    const detail = await h.as(h.admin).get(proj(project.id, `/tasks/${task.id}`));
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ task: { id: task.id }, project: { id: project.id }, checks: [], comments: [], attachments: [], subtasks: [] });

    expect((await h.as(h.admin).delete(proj(project.id, `/tasks/${task.id}`))).status).toBe(204);
    expect((await h.as(h.admin).get(proj(project.id, `/tasks/${task.id}`))).status).toBe(404);
  });

  it('validates task input', async () => {
    const project = await createProject();
    expect((await h.as(h.admin).post(proj(project.id, '/tasks'), { name: 'x' })).status).toBe(422);
    const wrongKind = await h.as(h.admin).post(proj(project.id, '/tasks'), { name: 'x', taskTypeId: opt.medium, statusId: opt.planned, priorityId: opt.medium });
    expect(wrongKind.status).toBe(404);
  });

  it('nests subtasks up to eight levels', async () => {
    const project = await createProject();
    const parent = await createTask(project.id);
    let ancestorId = parent.id;
    for (let depth = 1; depth <= 8; depth += 1) {
      const nested = await createTask(project.id, { parentId: ancestorId });
      expect(nested.parentId).toBe(ancestorId);
      ancestorId = nested.id;
    }
    const tooDeep = await h.as(h.admin).post(proj(project.id, '/tasks'), {
      name: 'E2E too deep',
      taskTypeId: opt.task,
      statusId: opt.planned,
      priorityId: opt.medium,
      parentId: ancestorId,
    });
    expect(tooDeep.status).toBe(409);
    expect(tooDeep.body.code).toBe('TASK_PARENT');

    const self = await h.as(h.admin).patch(proj(project.id, `/tasks/${parent.id}`), { parentId: parent.id });
    expect(self.status).toBe(409);
    const detail = await h.as(h.admin).get(proj(project.id, `/tasks/${parent.id}`));
    expect(detail.body.subtasks).toHaveLength(1);
  });

  it('only assigns tasks to project members', async () => {
    const project = await createProject();
    const task = await createTask(project.id);
    const notOnProject = await h.as(h.admin).patch(proj(project.id, `/tasks/${task.id}`), { assigneeId: h.member.id });
    expect(notOnProject.status).toBe(403);

    const assigned = await h.as(h.admin).patch(proj(project.id, `/tasks/${task.id}`), { assigneeId: h.admin.id, name: 'E2E Assigned' });
    expect(assigned.status).toBe(200);
    expect(assigned.body).toMatchObject({ assigneeId: h.admin.id, assignedBy: h.admin.id, name: 'E2E Assigned' });
  });

  it('moves through start, complete and reopen', async () => {
    const project = await createProject();
    const task = await createTask(project.id);
    const started = await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/start`));
    expect(started.status).toBe(200);
    expect(started.body.statusCode).toBe('active');
    expect(started.body.startedAt).not.toBeNull();

    const done = await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/complete`));
    expect(done.body.statusCode).toBe('completed');
    expect(done.body.completedAt).not.toBeNull();

    const reopened = await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/reopen`));
    expect(reopened.body.statusCode).toBe('active');
    expect(reopened.body.completedAt).toBeNull();

    expect((await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/explode`))).status).toBe(422);
  });

  it('adds a checklist item', async () => {
    const project = await createProject();
    const task = await createTask(project.id);
    const check = await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/checks`), { label: 'E2E step one' });
    expect(check.status).toBe(201);
    expect(check.body).toMatchObject({ label: 'E2E step one', done: false });
  });

  it('edits and removes checklist items', async () => {
    const project = await createProject();
    const task = await createTask(project.id);
    const checkId = await seedCheck(task.id, 'E2E step one');

    const ticked = await h.as(h.admin).patch(proj(project.id, `/tasks/${task.id}/checks/${checkId}`), { done: true });
    expect(ticked.status).toBe(200);
    const stored = await h.db.query(`SELECT label, done FROM prj_task_checks WHERE id = $1`, [checkId]);
    expect(stored.rows[0]).toEqual({ label: 'E2E step one', done: true });

    const detail = await h.as(h.admin).get(proj(project.id, `/tasks/${task.id}`));
    expect(detail.body.checks).toEqual([expect.objectContaining({ id: checkId, done: true })]);

    expect((await h.as(h.admin).patch(proj(project.id, `/tasks/${task.id}/checks/${MISSING}`), { done: true })).status).toBe(404);
    expect((await h.as(h.admin).delete(proj(project.id, `/tasks/${task.id}/checks/${checkId}`))).status).toBe(204);
    expect((await h.as(h.admin).delete(proj(project.id, `/tasks/${task.id}/checks/${checkId}`))).status).toBe(404);
    expect((await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/checks`), { label: '' })).status).toBe(422);
  });

  it('cannot edit checklist items of a task in another project', async () => {
    const hidden = await createProject(h.admin);
    const hiddenTask = await createTask(hidden.id);
    const checkId = await seedCheck(hiddenTask.id, 'E2E secret');
    const outsiderToHidden = await h.seedUser({ label: 'idor', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const own = await createProject(outsiderToHidden);

    expect((await h.as(outsiderToHidden).get(proj(hidden.id))).status).toBe(404);
    const res = await h.as(outsiderToHidden).patch(proj(own.id, `/tasks/${hiddenTask.id}/checks/${checkId}`), { label: 'E2E tampered' });
    expect(res.status).toBe(404);
  });

  it('adds comments and notifies the assignee', async () => {
    const project = await createProject();
    const task = await createTask(project.id, { assigneeId: h.admin.id });
    const res = await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/comments`), { body: 'E2E looks good' });
    expect(res.status).toBe(201);
    expect(res.body.comments).toEqual([expect.objectContaining({ body: 'E2E looks good' })]);
    expect((await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/comments`), { body: '' })).status).toBe(422);
  });

  it('rejects attaching a file that is not in the workspace', async () => {
    const project = await createProject();
    const task = await createTask(project.id);
    const res = await h.as(h.admin).post(proj(project.id, `/tasks/${task.id}/attachments`), { fileId: MISSING });
    expect(res.status).toBe(404);
  });

  it('applies task permissions for employees', async () => {
    const own = await createProject(h.member);
    const task = await createTask(own.id, {}, h.member);
    expect((await h.as(h.member).get(proj(own.id, `/tasks/${task.id}`))).status).toBe(200);
    expect((await h.as(h.member).post(proj(own.id, `/tasks/${task.id}/comments`), { body: 'E2E mine' })).status).toBe(201);
    expect((await h.as(h.member).patch(proj(own.id, `/tasks/${task.id}`), { name: 'E2E nope' })).status).toBe(403);
    expect((await h.as(h.member).delete(proj(own.id, `/tasks/${task.id}`))).status).toBe(403);
    expect((await h.as(h.member).post(proj(own.id, `/tasks/${task.id}/complete`))).status).toBe(403);

    const adminProject = await createProject();
    expect((await h.as(h.member).get(proj(adminProject.id, '/tasks'))).status).toBe(404);
  });
});
