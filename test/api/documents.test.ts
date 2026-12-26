import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;

const MISSING = '00000000-0000-4000-8000-000000000000';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const ws = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}${rest}`;

async function createDoc(user: TestUser = h.admin, extra: Record<string, unknown> = {}) {
  const res = await h.as(user).post(ws('/docs'), { name: 'E2E Doc', ...extra });
  expect(res.status).toBe(201);
  return res.body as { id: string; name: string; kind: string; folderId: string | null };
}

async function createFolder(name = 'E2E Folder') {
  const res = await h.as(h.admin).post(ws('/doc-folders'), { name, color: '#112233' });
  expect(res.status).toBe(201);
  return res.body as { id: string; name: string; color: string };
}

describe('documents', () => {
  it('requires authentication and workspace membership', async () => {
    expect((await h.anon.get(ws('/docs'))).status).toBe(401);
    expect((await h.as(h.outsider).get(ws('/docs'))).status).toBe(404);
  });

  it('creates and reads a document', async () => {
    const doc = await createDoc(h.member, { name: 'E2E Handbook', summary: 'How we work', body: '# Hello', kind: 'note' });
    expect(doc).toMatchObject({ name: 'E2E Handbook', kind: 'note', summary: 'How we work' });
    const read = await h.as(h.admin).get(ws(`/docs/${doc.id}`));
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ id: doc.id, name: 'E2E Handbook' });
    expect((await h.as(h.admin).get(ws(`/docs/${MISSING}`))).status).toBe(404);
    expect((await h.as(h.admin).get(ws(`/docs/${doc.id}`, h.otherWorkspaceId))).status).toBe(404);
  });

  it('validates the body', async () => {
    expect((await h.as(h.member).post(ws('/docs'), { name: '' })).status).toBe(422);
    expect((await h.as(h.member).post(ws('/docs'), { name: 'x', kind: 'spreadsheet' })).status).toBe(422);
    expect((await h.as(h.member).post(ws('/docs'), { name: 'x', folderId: MISSING })).status).toBe(404);
  });

  it('serves the desk with filters', async () => {
    const doc = await createDoc(h.admin, { name: 'E2E Zanzibar Notes' });
    const desk = await h.as(h.admin).get(ws('/docs?q=Zanzibar'));
    expect(desk.status).toBe(200);
    expect(desk.body).toEqual(expect.objectContaining({ folders: expect.any(Array), owners: expect.any(Array), activity: expect.any(Array) }));
    expect(desk.body.documents.items.map((d: { id: string }) => d.id)).toEqual([doc.id]);
    expect((await h.as(h.admin).get(ws('/docs?view=everything'))).status).toBe(422);
  });

  it('updates, stars and moves a document', async () => {
    const folder = await createFolder();
    const doc = await createDoc();
    const res = await h.as(h.admin).patch(ws(`/docs/${doc.id}`), { name: 'E2E Renamed', starred: true, folderId: folder.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'E2E Renamed', folderId: folder.id });
    const starred = await h.as(h.admin).get(ws('/docs?view=starred'));
    expect(starred.body.documents.items.map((d: { id: string }) => d.id)).toContain(doc.id);
    expect((await h.as(h.admin).patch(ws(`/docs/${MISSING}`), { name: 'x' })).status).toBe(404);
  });

  it('trashes and restores a document', async () => {
    const doc = await createDoc();
    expect((await h.as(h.admin).post(ws(`/docs/${doc.id}/trash`))).status).toBe(204);
    const trash = await h.as(h.admin).get(ws('/docs?view=trash'));
    expect(trash.body.documents.items.map((d: { id: string }) => d.id)).toContain(doc.id);
    expect((await h.as(h.admin).patch(ws(`/docs/${doc.id}`), { name: 'E2E while trashed' })).status).toBe(404);
    expect((await h.as(h.admin).post(ws(`/docs/${doc.id}/comments`), { body: 'E2E hi' })).status).toBe(404);
    expect((await h.as(h.admin).post(ws(`/docs/${doc.id}/restore`))).status).toBe(204);
    expect((await h.as(h.admin).patch(ws(`/docs/${doc.id}`), { name: 'E2E back' })).status).toBe(200);
  });

  it('adds and lists comments', async () => {
    const doc = await createDoc();
    const res = await h.as(h.member).post(ws(`/docs/${doc.id}/comments`), { body: 'E2E nice doc' });
    expect(res.status).toBe(201);
    expect(res.body.items).toEqual([expect.objectContaining({ body: 'E2E nice doc' })]);
    const list = await h.as(h.admin).get(ws(`/docs/${doc.id}/comments`));
    expect(list.body.items).toHaveLength(1);
    expect((await h.as(h.member).post(ws(`/docs/${doc.id}/comments`), { body: '  ' })).status).toBe(422);
  });

  it('applies permission levels', async () => {
    const doc = await createDoc(h.member);
    expect((await h.as(h.member).patch(ws(`/docs/${doc.id}`), { name: 'E2E nope' })).status).toBe(403);
    expect((await h.as(h.member).post(ws(`/docs/${doc.id}/trash`))).status).toBe(403);
    expect((await h.as(h.member).post(ws('/doc-folders'), { name: 'E2E member folder' })).status).toBe(201);
  });
});

describe('document folders', () => {
  it('creates, renames and archives a folder', async () => {
    const folder = await createFolder();
    expect(folder.color).toBe('#112233');
    const renamed = await h.as(h.admin).patch(ws(`/doc-folders/${folder.id}`), { name: 'E2E Renamed folder' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('E2E Renamed folder');
    expect((await h.as(h.admin).delete(ws(`/doc-folders/${folder.id}`))).status).toBe(204);
    expect((await h.as(h.admin).delete(ws(`/doc-folders/${folder.id}`))).status).toBe(404);
    expect((await h.as(h.admin).post(ws('/docs'), { name: 'E2E orphan', folderId: folder.id })).status).toBe(404);
  });

  it('validates folder input', async () => {
    expect((await h.as(h.admin).post(ws('/doc-folders'), { name: '' })).status).toBe(422);
    expect((await h.as(h.admin).post(ws('/doc-folders'), { name: 'E2E', color: 'red' })).status).toBe(422);
    expect((await h.as(h.admin).patch(ws(`/doc-folders/${MISSING}`), { name: 'x' })).status).toBe(404);
  });
});

describe('document assets', () => {
  function image(content: Buffer | string, type = 'image/png', name = 'e2e.png') {
    const data = new FormData();
    data.append('file', new Blob([content], { type }), name);
    return data;
  }

  it('rejects non-images and missing files', async () => {
    expect((await h.as(h.member).post(ws('/doc-assets'), image('hello', 'text/plain', 'a.txt'))).status).toBe(422);
    expect((await h.as(h.member).post(ws('/doc-assets'), new FormData())).status).toBe(422);
    expect((await h.as(h.member).get(ws(`/doc-assets/${MISSING}`))).status).toBe(404);
  });

  it('uploads an image and serves it back', async () => {
    const doc = await createDoc();
    const res = await h.as(h.member).post(ws(`/doc-assets?documentId=${doc.id}`), image(PNG));
    expect(res.status).toBe(201);
    const served = await h.as(h.member).get(res.body.url);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toContain('image/png');
  });
});
