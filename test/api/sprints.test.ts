import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workFixtures, type WorkFixtures } from './fixtures.js';
import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let f: WorkFixtures;
let manager: TestUser;

const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness();
  f = await workFixtures(h);
  manager = await h.seedUser({ label: 'sprint-mgr', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

const sprints = (rest = '') => `${f.ws()}/sprints${rest}`;

async function createSprint(projectId: string, actor: TestUser = h.admin, extra: Record<string, unknown> = {}) {
  const res = await h.as(actor).post(sprints(), { projectId, name: 'E2E Sprint', ...extra });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string; projectId: string };
}

describe('sprints', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get(sprints())).status).toBe(401);
  });

  it('creates, reads, lists and updates a sprint', async () => {
    const project = await f.createProject();
    const sprint = await createSprint(project.id, h.admin, { goal: 'Ship', startOn: '2027-01-04', endOn: '2027-01-15' });
    expect(sprint).toMatchObject({ projectId: project.id, status: 'planned', goal: 'Ship', startOn: '2027-01-04', taskCount: 0 });

    const detail = await h.as(h.admin).get(sprints(`/${sprint.id}`));
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ sprint: { id: sprint.id }, tasks: [] });

    const list = await h.as(h.admin).get(sprints(`?projectId=${project.id}`));
    expect(list.body.items.map((s: { id: string }) => s.id)).toEqual([sprint.id]);

    const updated = await h.as(h.admin).patch(sprints(`/${sprint.id}`), { name: 'E2E Sprint renamed' });
    expect(updated.status).toBe(200);
    expect(updated.body.name).toBe('E2E Sprint renamed');
    expect((await h.as(h.admin).patch(sprints(`/${sprint.id}`), {})).status).toBe(422);
    expect((await h.as(h.admin).get(sprints(`/${MISSING}`))).status).toBe(404);
  });

  it('validates input', async () => {
    const project = await f.createProject();
    expect((await h.as(h.admin).post(sprints(), { projectId: project.id, name: '' })).status).toBe(422);
    expect((await h.as(h.admin).post(sprints(), { projectId: project.id, name: 'x', startOn: 'soon' })).status).toBe(422);
    expect((await h.as(h.admin).post(sprints(), { projectId: MISSING, name: 'x' })).status).toBe(404);
    expect((await h.as(h.admin).get(sprints('?status=paused'))).status).toBe(422);
  });

  it('starts one sprint per project and completes it, carrying open tasks', async () => {
    const project = await f.createProject();
    const first = await createSprint(project.id);
    const second = await createSprint(project.id);
    const open = await f.createTask(project.id);
    const done = await f.createTask(project.id);
    const subtask = await f.createTask(project.id, { parentId: open.id });

    const added = await h.as(h.admin).post(sprints(`/${first.id}/tasks`), { taskIds: [open.id, done.id, subtask.id] });
    expect(added.status).toBe(200);
    expect(added.body).toEqual({ added: 2 });
    await h.as(h.admin).post(`${f.ws()}/projects/${project.id}/tasks/${done.id}/complete`);

    const started = await h.as(h.admin).post(sprints(`/${first.id}/start`));
    expect(started.body.status).toBe('active');
    const busy = await h.as(h.admin).post(sprints(`/${second.id}/start`));
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('SPRINT_ACTIVE_EXISTS');
    expect((await h.as(h.admin).post(sprints(`/${first.id}/start`))).body.code).toBe('SPRINT_NOT_PLANNED');

    const completed = await h.as(h.admin).post(sprints(`/${first.id}/complete`));
    expect(completed.body.status).toBe('completed');
    expect((await h.as(h.admin).post(sprints(`/${first.id}/complete`))).body.code).toBe('SPRINT_NOT_ACTIVE');
    expect((await h.as(h.admin).patch(sprints(`/${first.id}`), { name: 'late' })).body.code).toBe('SPRINT_CLOSED');
    expect((await h.as(h.admin).post(sprints(`/${first.id}/tasks`), { taskIds: [open.id] })).body.code).toBe('SPRINT_CLOSED');

    const remaining = await h.db.query(`SELECT id, sprint_id FROM prj_tasks WHERE id = ANY($1::uuid[])`, [[open.id, done.id]]);
    const sprintOf = Object.fromEntries(remaining.rows.map((r) => [r.id, r.sprint_id]));
    expect(sprintOf[done.id]).toBe(first.id);
    expect(sprintOf[open.id]).not.toBe(first.id);
  });

  it('ignores tasks from other projects and manages story points', async () => {
    const project = await f.createProject();
    const other = await f.createProject();
    const sprint = await createSprint(project.id);
    const mine = await f.createTask(project.id);
    const foreign = await f.createTask(other.id);

    const added = await h.as(h.admin).post(sprints(`/${sprint.id}/tasks`), { taskIds: [mine.id, foreign.id] });
    expect(added.body).toEqual({ added: 1 });

    expect((await h.as(h.admin).patch(sprints(`/${sprint.id}/tasks/${mine.id}`), { storyPoints: 5 })).status).toBe(204);
    const detail = await h.as(h.admin).get(sprints(`/${sprint.id}`));
    expect(detail.body.sprint).toMatchObject({ taskCount: 1, committedPoints: 5 });
    expect((await h.as(h.admin).patch(sprints(`/${sprint.id}/tasks/${foreign.id}`), { storyPoints: 3 })).status).toBe(404);
    expect((await h.as(h.admin).patch(sprints(`/${sprint.id}/tasks/${mine.id}`), { storyPoints: 101 })).status).toBe(422);

    expect((await h.as(h.admin).delete(sprints(`/${sprint.id}/tasks/${mine.id}`))).status).toBe(204);
    expect((await h.as(h.admin).delete(sprints(`/${sprint.id}/tasks/${mine.id}`))).status).toBe(404);
  });

  it('lists and reorders the backlog', async () => {
    const project = await f.createProject();
    const a = await f.createTask(project.id);
    const b = await f.createTask(project.id);
    const backlog = await h.as(h.admin).get(`${f.ws()}/backlog?projectId=${project.id}`);
    expect(backlog.status).toBe(200);
    expect(backlog.body.items.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining([a.id, b.id]));

    const reordered = await h.as(h.admin).patch(`${f.ws()}/backlog/reorder`, { projectId: project.id, taskIds: [b.id, a.id] });
    expect(reordered.status).toBe(204);
    const after = await h.as(h.admin).get(`${f.ws()}/backlog?projectId=${project.id}`);
    const ids = after.body.items.map((t: { id: string }) => t.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
  });

  it('applies permissions and project visibility', async () => {
    const own = await f.createProject(h.member);
    const hidden = await f.createProject();
    const hiddenSprint = await createSprint(hidden.id);

    const mine = await createSprint(own.id, h.member);
    expect((await h.as(h.member).patch(sprints(`/${mine.id}`), { name: 'E2E nope' })).status).toBe(403);
    expect((await h.as(h.member).post(sprints(`/${mine.id}/start`))).status).toBe(403);

    expect((await h.as(h.member).get(sprints(`/${hiddenSprint.id}`))).status).toBe(404);
    const list = await h.as(h.member).get(sprints());
    expect(list.body.items.map((s: { id: string }) => s.id)).not.toContain(hiddenSprint.id);
    expect((await h.as(manager).post(sprints(`/${hiddenSprint.id}/start`))).status).toBe(404);
    expect((await h.as(h.outsider).get(sprints())).status).toBe(404);
  });

  it('overview hides sprints of projects the user cannot open', async () => {
    const hidden = await f.createProject();
    const hiddenSprint = await createSprint(hidden.id);
    const res = await h.as(h.member).get(sprints('/overview'));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(hiddenSprint.id);
  });
});
