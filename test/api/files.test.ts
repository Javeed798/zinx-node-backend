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

const files = (workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/files`;

function form(content: Buffer | string, name: string, type: string) {
  const data = new FormData();
  data.append('file', new Blob([content], { type }), name);
  return data;
}

async function upload(user: TestUser, content: Buffer | string = 'E2E hello', name = 'e2e.txt', type = 'text/plain') {
  return h.as(user).post(files(), form(content, name, type));
}

describe('workspace files', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get(files())).status).toBe(401);
  });

  it('uploads, lists, downloads and deletes a file', async () => {
    const res = await upload(h.member, 'E2E hello world', 'notes.txt');
    expect(res.status).toBe(201);
    expect(res.body.file).toMatchObject({ fileName: 'notes.txt', mimeType: 'text/plain', sizeBytes: 15, category: expect.any(String) });
    const { id, url } = res.body.file;

    const list = await h.as(h.member).get(files());
    expect(list.status).toBe(200);
    expect(list.body.files.items.map((f: { id: string }) => f.id)).toContain(id);

    const content = await h.as(h.member).get(url);
    expect(content.status).toBe(200);
    expect(content.text).toBe('E2E hello world');
    expect(content.headers.get('content-type')).toContain('text/plain');
    expect(content.headers.get('x-content-type-options')).toBe('nosniff');

    expect((await h.as(h.member).delete(`${files()}/${id}`)).status).toBe(403);
    const removed = await h.as(h.admin).delete(`${files()}/${id}`);
    expect(removed.status).toBe(200);
    expect((await h.as(h.member).get(url)).status).toBe(404);
    expect((await h.as(h.admin).delete(`${files()}/${id}`)).status).toBe(404);
  });

  it('checks the file type and content', async () => {
    expect((await h.as(h.member).post(files(), new FormData())).status).toBe(422);
    expect((await upload(h.member, 'MZ', 'app.exe', 'application/x-msdownload')).status).toBe(422);
    expect((await upload(h.member, 'not really a png', 'fake.png', 'image/png')).status).toBe(422);
    expect((await upload(h.member, '', 'empty.txt')).status).toBe(422);
    const png = await upload(h.member, PNG, 'pixel.png', 'image/png');
    expect(png.status).toBe(201);
    expect(png.body.file.category).toBe('image');
  });

  it('filters by category', async () => {
    const png = await upload(h.member, PNG, 'cat.png', 'image/png');
    const txt = await upload(h.member, 'E2E text', 'cat.txt');
    const images = await h.as(h.member).get(`${files()}?category=image`);
    const ids = images.body.files.items.map((f: { id: string }) => f.id);
    expect(ids).toContain(png.body.file.id);
    expect(ids).not.toContain(txt.body.file.id);
  });

  it('keeps files inside their workspace', async () => {
    const res = await upload(h.member);
    const { id } = res.body.file;
    expect((await h.as(h.outsider).get(files())).status).toBe(404);
    expect((await h.as(h.outsider).get(`${files()}/${id}/content`)).status).toBe(404);
    expect((await h.as(h.admin).get(`${files(h.otherWorkspaceId)}/${id}/content`)).status).toBe(404);
    expect((await upload(h.outsider)).status).toBe(404);
    expect((await h.as(h.admin).get(`${files()}/${MISSING}/content`)).status).toBe(404);
    expect((await h.as(h.admin).get(`${files()}/nope/content`)).status).toBe(422);
  });

  it('serves uploaded SVG under a CSP that blocks inline scripts', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>';
    const res = await upload(h.member, svg, 'e2e.svg', 'image/svg+xml');
    expect(res.status).toBe(201);
    const content = await h.as(h.member).get(res.body.file.url);
    const scriptSrc = (content.headers.get('content-security-policy') ?? '').match(/script-src ([^;]*)/)?.[1];
    expect(scriptSrc).toBeDefined();
    expect(scriptSrc).not.toContain('unsafe-inline');
  });
});
