import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;

const MISSING = '00000000-0000-4000-8000-000000000000';
const ws = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/sheets${rest}`;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

async function createBook(user: TestUser = h.admin, extra: Record<string, unknown> = {}) {
  const res = await h.as(user).post(ws(''), { name: 'E2E Sheet', ...extra });
  expect(res.status).toBe(201);
  return res.body as { id: string; name: string; version: number; workbook: { sheets: { cells: Record<string, unknown> }[] } };
}

describe('sheets', () => {
  it('requires authentication and workspace membership', async () => {
    expect((await h.anon.get(ws(''))).status).toBe(401);
    expect((await h.as(h.outsider).get(ws(''))).status).toBe(404);
  });

  it('creates, reads, saves and exports a workbook', async () => {
    const book = await createBook(h.member, { name: 'E2E Forecast', template: 'budget' });
    expect(book.name).toBe('E2E Forecast');
    const read = await h.as(h.admin).get(ws(`/${book.id}`));
    expect(read.status).toBe(200);
    expect(read.body.workbook.sheets[0].cells.B9.f).toBe('=SUM(B3:B8)');
    expect(read.body.live).toEqual(expect.objectContaining({ tasks: expect.any(Number) }));

    const workbook = read.body.workbook;
    workbook.sheets[0].cells.B3 = { v: 100, s: { format: 'currency' } };
    const saved = await h.as(h.admin).put(ws(`/${book.id}/workbook`), { version: read.body.version, workbook, snapshot: true });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(read.body.version + 1);

    const stale = await h.as(h.admin).put(ws(`/${book.id}/workbook`), { version: read.body.version, workbook });
    expect(stale.status).toBe(409);

    const csv = await h.as(h.admin).get(ws(`/${book.id}/export?format=csv`));
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('100');

    const versions = await h.as(h.admin).get(ws(`/${book.id}/versions`));
    expect(versions.body.items.length).toBeGreaterThan(0);
  });

  it('imports a csv workbook', async () => {
    const data = new FormData();
    data.append('file', new Blob(['Item,Qty\nBolt,4\nNut,7'], { type: 'text/csv' }), 'parts.csv');
    const res = await h.as(h.member).post(ws('/import'), data);
    expect(res.status).toBe(201);
    const read = await h.as(h.admin).get(ws(`/${res.body.id}`));
    expect(read.body.workbook.sheets[0].cells.A2.v).toBe('Bolt');
    expect(read.body.workbook.sheets[0].cells.B3.v).toBe(7);
  });

  it('comments, stars, trashes and restores', async () => {
    const book = await createBook();
    const sheetId = (await h.as(h.admin).get(ws(`/${book.id}`))).body.workbook.sheets[0].id as string;
    const comment = await h.as(h.member).post(ws(`/${book.id}/comments`), { sheetId, cell: 'A1', body: 'E2E check this' });
    expect(comment.status).toBe(201);
    expect((await h.as(h.admin).patch(ws(`/${book.id}`), { starred: true, name: 'E2E Starred' })).body.starred).toBe(true);
    expect((await h.as(h.admin).post(ws(`/${book.id}/trash`))).status).toBe(204);
    expect((await h.as(h.admin).get(ws(`/${book.id}`))).status).toBe(404);
    expect((await h.as(h.admin).post(ws(`/${book.id}/restore`))).status).toBe(204);
    expect((await h.as(h.admin).get(ws(`/${MISSING}`))).status).toBe(404);
  });

  it('applies permission levels', async () => {
    const book = await createBook(h.member);
    expect((await h.as(h.member).patch(ws(`/${book.id}`), { name: 'E2E member rename' })).status).toBe(200);
    expect((await h.as(h.member).post(ws(`/${book.id}/trash`))).status).toBe(403);
    expect((await h.as(h.member).post(ws('/folders'), { name: 'E2E sheet folder' })).status).toBe(201);
  });

  it('invites collaborators, starts a live session, and records presence', async () => {
    const book = await createBook();
    const invited = await h.as(h.admin).post(ws(`/${book.id}/invites`), { email: h.member.email, role: 'EDIT' });
    expect(invited.status).toBe(201);
    expect(invited.body.invites.some((item: { email: string }) => item.email === h.member.email)).toBe(true);

    const session = await h.as(h.member).get(ws(`/${book.id}/session`));
    expect(session.status).toBe(200);
    expect(session.body.session.id).toBeTruthy();

    const presence = await h.as(h.member).post(ws(`/${book.id}/presence`), { cell: 'B2', editing: true, color: '#1a73e8' });
    expect(presence.status).toBe(200);
    expect(presence.body.presence.some((item: { cell: string }) => item.cell === 'B2')).toBe(true);

    const share = await h.as(h.admin).post(ws(`/${book.id}/share-links`), { role: 'VIEW' });
    expect(share.status).toBe(201);
    expect(share.body.links[0].token).toBeTruthy();

    const video = await h.as(h.admin).post(ws(`/${book.id}/video`));
    expect(video.status).toBe(200);
    expect(video.body.active).toBe(true);
    expect(video.body.session?.id).toBeTruthy();
    expect(JSON.stringify(video.body)).not.toContain('meet.jit.si');
    expect(JSON.stringify(video.body)).not.toContain('jit.si');
    const currentVideo = await h.as(h.member).get(ws(`/${book.id}/video`));
    expect(currentVideo.status).toBe(200);
    expect(currentVideo.body.active).toBe(true);
    expect(JSON.stringify(currentVideo.body)).not.toContain('jit.si');

    const viewOnly = await h.as(h.admin).post(ws(`/${book.id}/invites`), { email: h.member.email, role: 'VIEW' });
    expect(viewOnly.status).toBe(201);
    const blocked = await h.as(h.member).put(ws(`/${book.id}/workbook`), { version: book.version, workbook: book.workbook });
    expect(blocked.status).toBe(403);

    const inviteId = viewOnly.body.invites.find((item: { email: string }) => item.email === h.member.email).id as string;
    expect((await h.as(h.admin).delete(ws(`/${book.id}/invites/${inviteId}`))).status).toBe(200);
    expect((await h.as(h.admin).delete(ws(`/${book.id}/session`))).status).toBe(200);
  });
});
