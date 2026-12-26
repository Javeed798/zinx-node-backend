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
  manager = await h.seedUser({ label: 'wb-mgr', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

const boards = (rest = '', workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/whiteboards${rest}`;

type Board = { id: string; title: string; slug: string; kind: string; document: unknown; projectId: string | null };

async function createBoard(user: TestUser = h.admin, extra: Record<string, unknown> = {}): Promise<Board> {
  const res = await h.as(user).post(boards(), { title: 'E2E Board', ...extra });
  expect(res.status).toBe(201);
  return res.body.whiteboard;
}

async function shareLink(boardId: string, body: Record<string, unknown> = {}) {
  const res = await h.as(h.admin).post(boards(`/${boardId}/share-links`), body);
  expect(res.status).toBe(201);
  return res.body as { token: string; shareUrl: string; shareLink: { id: string; role: string } };
}

describe('whiteboards', () => {
  it('requires authentication and workspace membership', async () => {
    expect((await h.anon.get(boards())).status).toBe(401);
    expect((await h.as(h.outsider).get(boards())).status).toBe(404);
  });

  it('creates boards with unique slugs and lists them', async () => {
    const first = await createBoard(h.member, { title: 'E2E Same Title' });
    const second = await createBoard(h.member, { title: 'E2E Same Title' });
    expect(first.kind).toBe('diagram');
    expect(second.slug).not.toBe(first.slug);
    expect(first.document).toBeTruthy();

    const list = await h.as(h.member).get(boards());
    expect(list.status).toBe(200);
    expect(list.body.whiteboards.map((b: { id: string }) => b.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect((await h.as(h.member).get(boards('?kind=spreadsheet'))).status).toBe(400);
  });

  it('validates creation', async () => {
    expect((await h.as(h.member).post(boards(), { title: '' })).status).toBe(400);
    expect((await h.as(h.member).post(boards(), { title: 'E2E', kind: 'painting' })).status).toBe(400);
    expect((await h.as(h.member).post(boards(), { title: 'E2E', projectId: MISSING })).status).toBe(400);
    expect((await h.as(h.member).post(boards(), { title: 'E2E', templateSlug: 'no-such-template' })).status).toBe(400);
  });

  it('links a board to a project in the workspace', async () => {
    const project = await f.createProject();
    const board = await createBoard(h.admin, { projectId: project.id, kind: 'mindmap' });
    expect(board).toMatchObject({ projectId: project.id, kind: 'mindmap' });
    const filtered = await h.as(h.admin).get(boards(`?projectId=${project.id}`));
    expect(filtered.body.whiteboards.map((b: { id: string }) => b.id)).toEqual([board.id]);
  });

  it('updates a board and its document', async () => {
    const board = await createBoard();
    const res = await h.as(h.admin).patch(boards(`/${board.id}`), { title: 'E2E Renamed', document: board.document, presentationMode: true });
    expect(res.status).toBe(200);
    expect(res.body.whiteboard).toMatchObject({ title: 'E2E Renamed' });
    expect((await h.as(h.admin).patch(boards(`/${board.id}`), { document: { nonsense: true } })).status).toBe(400);
    expect((await h.as(h.admin).patch(boards(`/${MISSING}`), { title: 'x' })).status).toBe(404);
    expect((await h.as(h.member).patch(boards(`/${board.id}`), { title: 'E2E low level' })).status).toBe(403);
  });

  it('deletes a board', async () => {
    const board = await createBoard();
    expect((await h.as(h.member).delete(boards(`/${board.id}`))).status).toBe(403);
    expect((await h.as(h.admin).delete(boards(`/${board.id}`))).status).toBe(200);
    expect((await h.as(h.admin).get(boards(`/${board.id}`))).status).toBe(404);
    expect((await h.as(h.admin).delete(boards(`/${board.id}`))).status).toBe(404);
  });

  it('keeps boards inside their workspace', async () => {
    const board = await createBoard();
    expect((await h.as(h.admin).get(boards(`/${board.id}`, h.otherWorkspaceId))).status).toBe(404);
  });
});

describe('whiteboard comments and invites', () => {
  it('adds, resolves and deletes comments', async () => {
    const board = await createBoard();
    const added = await h.as(h.member).post(boards(`/${board.id}/comments`), { body: 'E2E sticky', anchor: { x: 1, y: 2 } });
    expect(added.status).toBe(201);
    const commentId = added.body.comment.id;
    const reply = await h.as(h.admin).post(boards(`/${board.id}/comments`), { body: 'E2E reply', parentId: commentId });
    expect(reply.status).toBe(201);

    const list = await h.as(h.member).get(boards(`/${board.id}/comments`));
    expect(list.body.comments).toHaveLength(2);

    const resolved = await h.as(manager).patch(boards(`/${board.id}/comments/${commentId}`), { resolvedAt: new Date().toISOString() });
    expect(resolved.status).toBe(200);
    expect(resolved.body.comment.resolvedAt).not.toBeNull();
    expect((await h.as(h.admin).delete(boards(`/${board.id}/comments/${reply.body.comment.id}`))).status).toBe(200);
    expect((await h.as(h.admin).delete(boards(`/${board.id}/comments/${reply.body.comment.id}`))).status).toBe(404);
    expect((await h.as(h.member).post(boards(`/${board.id}/comments`), { body: '' })).status).toBe(400);
  });

  it('invites known users as accepted and unknown emails as pending', async () => {
    const board = await createBoard();
    const known = await h.as(h.admin).post(boards(`/${board.id}/invites`), { email: h.member.email.toUpperCase(), role: 'VIEW' });
    expect(known.status).toBe(201);
    const unknown = await h.as(h.admin).post(boards(`/${board.id}/invites`), { email: 'nobody@api.e2e.test' });
    const invites = unknown.body.invites as { id: string; email: string; status: string; role: string }[];
    expect(invites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: h.member.email.toLowerCase(), status: 'accepted', role: 'VIEW' }),
        expect.objectContaining({ email: 'nobody@api.e2e.test', status: 'pending', role: 'EDIT' }),
      ]),
    );
    const pending = invites.find((i) => i.status === 'pending')!;
    expect((await h.as(h.admin).delete(boards(`/${board.id}/invites/${pending.id}`))).status).toBe(200);
    expect((await h.as(h.admin).post(boards(`/${board.id}/invites`), { email: 'not-an-email' })).status).toBe(400);
  });
});

describe('whiteboard share links', () => {
  it('shares a board read-only with anyone holding the link', async () => {
    const board = await createBoard();
    const link = await shareLink(board.id, { label: 'E2E view' });
    expect(link.shareLink.role).toBe('VIEW');
    expect(link.shareUrl).toContain(link.token);

    const shared = await h.anon.get(`/api/v1/share/whiteboards/${link.token}`);
    expect(shared.status).toBe(200);
    expect(shared.body).toMatchObject({
      role: 'VIEW',
      whiteboard: { id: board.id, title: board.title },
      workspace: { id: h.workspaceId },
      capabilities: { canComment: false, canEdit: false },
    });
    const save = await h.anon.patch(`/api/v1/share/whiteboards/${link.token}/document`, { document: board.document });
    expect(save.status).toBe(403);
  });

  it('lets an EDIT link save a valid document', async () => {
    const board = await createBoard();
    const link = await shareLink(board.id, { role: 'EDIT' });
    const saved = await h.anon.patch(`/api/v1/share/whiteboards/${link.token}/document`, { document: board.document });
    expect(saved.status).toBe(200);
    expect((await h.anon.patch(`/api/v1/share/whiteboards/${link.token}/document`, { document: { bad: 1 } })).status).toBe(400);
  });

  it('expires and revokes links', async () => {
    const board = await createBoard();
    const expired = await shareLink(board.id, { expiresAt: '2020-01-01T00:00:00Z' });
    expect((await h.anon.get(`/api/v1/share/whiteboards/${expired.token}`)).status).toBe(410);

    const link = await shareLink(board.id);
    const links = await h.as(h.admin).get(boards(`/${board.id}/share-links`));
    expect(links.body.shareLinks.map((l: { id: string }) => l.id)).toEqual(expect.arrayContaining([link.shareLink.id]));
    expect((await h.as(h.admin).delete(boards(`/${board.id}/share-links/${link.shareLink.id}`))).status).toBe(200);
    expect((await h.anon.get(`/api/v1/share/whiteboards/${link.token}`)).status).toBe(404);
    expect((await h.anon.get('/api/v1/share/whiteboards/not-a-real-token')).status).toBe(404);
  });

  it('stops serving a link once the board is deleted', async () => {
    const board = await createBoard();
    const link = await shareLink(board.id, { role: 'EDIT' });
    await h.as(h.admin).delete(boards(`/${board.id}`));
    expect((await h.anon.get(`/api/v1/share/whiteboards/${link.token}`)).status).toBe(404);
    expect((await h.anon.patch(`/api/v1/share/whiteboards/${link.token}/document`, { document: board.document })).status).toBe(404);
  });
});

describe('whiteboard templates and extras', () => {
  it('lists built-in templates', async () => {
    await createBoard();
    const res = await h.as(h.member).get(`/api/v1/workspaces/${h.workspaceId}/whiteboard-templates`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body).length).toBeGreaterThan(2);
  });

  it('records revisions and presence', async () => {
    const board = await createBoard();
    const rev = await h.as(h.member).post(boards(`/${board.id}/revisions`), { label: 'E2E v1', document: board.document });
    expect(rev.status).toBe(201);
    const revisions = await h.as(h.member).get(boards(`/${board.id}/revisions`));
    expect(revisions.status).toBe(200);
    const presence = await h.as(manager).post(boards(`/${board.id}/presence`), { color: '#ff0000', cursor: { x: 1, y: 1 } });
    expect([200, 201]).toContain(presence.status);
    expect((await h.as(h.member).get(boards(`/${board.id}/presence`))).status).toBe(200);
  });
});
