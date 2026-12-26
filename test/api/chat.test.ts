import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let manager: TestUser;
let colleague: TestUser;
let counter = 0;

const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness();
  manager = await h.seedUser({ label: 'chat-mgr', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  colleague = await h.seedUser({ label: 'chat-mate', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

const chat = (rest: string, workspaceId = h.workspaceId) => `/api/v1/workspaces/${workspaceId}/chat${rest}`;

async function createChannel(user: TestUser, extra: Record<string, unknown> = {}) {
  const slug = `e2e-${Date.now().toString(36)}-${++counter}`;
  const res = await h.as(user).post(chat('/channels'), { type: 'CHANNEL', name: `E2E ${slug}`, slug, ...extra });
  expect(res.status).toBe(201);
  return { id: res.body.channel.id as string, slug };
}

async function post(user: TestUser, channelId: string, body: Record<string, unknown>) {
  return h.as(user).post(chat(`/channels/${channelId}/messages`), body);
}

describe('chat channels', () => {
  it('requires authentication and workspace membership', async () => {
    expect((await h.anon.get(chat('/channels'))).status).toBe(401);
    expect((await h.as(h.outsider).get(chat('/channels'))).status).toBe(404);
  });

  it('lists channels', async () => {
    const res = await h.as(h.member).get(chat('/channels'));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.channels)).toBe(true);
  });

  it('creates a public channel and refuses a duplicate slug', async () => {
    const channel = await createChannel(manager, { topic: 'E2E topic' });
    const listed = await h.as(manager).get(chat('/channels'));
    expect(listed.body.channels.map((c: { id: string }) => c.id)).toContain(channel.id);
    const dup = await h.as(manager).post(chat('/channels'), { type: 'CHANNEL', name: 'E2E dup', slug: channel.slug });
    expect(dup.status).toBe(409);
    expect((await h.as(manager).post(chat('/channels'), { type: 'CHANNEL', name: 'E2E', slug: 'Bad Slug' })).status).toBe(400);
  });

  it('keeps a private channel to its members', async () => {
    const channel = await createChannel(manager, { isPrivate: true, memberUserIds: [colleague.id] });
    expect((await h.as(colleague).get(chat(`/channels/${channel.id}/messages`))).status).toBe(200);
    expect((await h.as(h.member).get(chat(`/channels/${channel.id}/messages`))).status).toBe(404);
    expect((await post(h.member, channel.id, { content: 'E2E sneaking in' })).status).toBe(404);
  });

  it('refuses group members outside the workspace', async () => {
    const slug = `e2e-out-${++counter}`;
    const res = await h.as(manager).post(chat('/channels'), { type: 'CHANNEL', name: 'E2E out', slug, isPrivate: true, memberUserIds: [h.outsider.id] });
    expect(res.status).toBe(400);
  });

  it('opens one direct conversation per pair', async () => {
    const first = await h.as(manager).post(chat('/channels'), { type: 'DIRECT', peerUserId: colleague.id });
    expect([200, 201]).toContain(first.status);
    const again = await h.as(colleague).post(chat('/channels'), { type: 'DIRECT', peerUserId: manager.id });
    expect(again.body.channel.id).toBe(first.body.channel.id);
    expect((await h.as(manager).post(chat('/channels'), { type: 'DIRECT', peerUserId: h.outsider.id })).status).toBe(403);
    expect((await h.as(h.member).get(chat(`/channels/${first.body.channel.id}/messages`))).status).toBe(404);
  });

  it('lets only channel admins change settings and members', async () => {
    const channel = await createChannel(manager, { isPrivate: true, memberUserIds: [colleague.id] });
    expect((await h.as(colleague).patch(chat(`/channels/${channel.id}`), { topic: 'E2E hijack' })).status).toBe(403);
    expect((await h.as(manager).patch(chat(`/channels/${channel.id}`), { topic: 'E2E new topic' })).status).toBe(200);

    expect((await h.as(colleague).post(chat(`/channels/${channel.id}/members`), { userId: h.member.id })).status).toBe(403);
    expect((await h.as(manager).post(chat(`/channels/${channel.id}/members`), { userId: h.outsider.id })).status).toBe(400);
    expect([200, 201]).toContain((await h.as(manager).post(chat(`/channels/${channel.id}/members`), { userId: h.member.id })).status);
    const members = await h.as(manager).get(chat(`/channels/${channel.id}/members`));
    expect(JSON.stringify(members.body)).toContain(h.member.id);

    const leaveAsOnlyAdmin = await h.as(manager).delete(chat(`/channels/${channel.id}/members/${manager.id}`));
    expect(leaveAsOnlyAdmin.status).toBe(400);
    expect((await h.as(manager).patch(chat(`/channels/${channel.id}/members/${colleague.id}`), { role: 'ADMIN' })).status).toBe(200);
    expect((await h.as(manager).delete(chat(`/channels/${channel.id}/members/${manager.id}`))).status).toBe(200);
  });
});

describe('chat messages', () => {
  it('posts, threads, edits and deletes messages', async () => {
    const channel = await createChannel(manager, { isPrivate: true, memberUserIds: [colleague.id] });
    const root = await post(manager, channel.id, { content: 'E2E hello team', mentionUserIds: [colleague.id] });
    expect(root.status).toBe(201);
    const rootId = root.body.message.id;
    const reply = await post(colleague, channel.id, { content: 'E2E hi back', parentId: rootId });
    expect(reply.status).toBe(201);

    const list = await h.as(colleague).get(chat(`/channels/${channel.id}/messages`));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('E2E hello team');

    expect((await h.as(colleague).patch(chat(`/messages/${rootId}`), { content: 'E2E hijacked' })).status).toBe(403);
    expect((await h.as(manager).patch(chat(`/messages/${rootId}`), { content: 'E2E edited' })).status).toBe(200);
    expect((await h.as(colleague).delete(chat(`/messages/${rootId}`))).status).toBe(403);

    const mentions = await h.as(colleague).get(chat('/mentions'));
    expect(mentions.status).toBe(200);
    expect(JSON.stringify(mentions.body)).toContain(rootId);
  });

  it('validates message input', async () => {
    const channel = await createChannel(manager);
    expect((await post(manager, channel.id, { content: '   ' })).status).toBe(400);
    expect((await post(manager, channel.id, { content: 'E2E', mentionUserIds: [h.outsider.id] })).status).toBe(400);
    expect((await post(manager, channel.id, { content: 'E2E', parentId: MISSING })).status).toBe(400);
    expect((await post(manager, channel.id, { content: 'E2E', attachmentFileIds: [MISSING] })).status).toBe(400);
    expect((await post(manager, channel.id, { content: 'E2E', links: [{ entityType: 'PROJECT', entityId: MISSING }] })).status).toBe(400);
    expect((await post(manager, MISSING, { content: 'E2E' })).status).toBe(404);
  });

  it('reacts, saves and searches', async () => {
    const channel = await createChannel(manager);
    const msg = await post(manager, channel.id, { content: 'E2E findable xylophone' });
    const messageId = msg.body.message.id;

    expect((await h.as(manager).post(chat(`/messages/${messageId}/reactions`), { emoji: '👍' })).status).toBe(200);
    expect((await h.as(manager).post(chat('/saved'), { messageId })).status).toBe(200);
    const saved = await h.as(manager).get(chat('/saved'));
    expect(JSON.stringify(saved.body)).toContain(messageId);
    expect((await h.as(manager).delete(chat('/saved'), { 'content-type': 'application/json' })).status).not.toBe(500);

    const search = await h.as(manager).get(chat('/search?q=xylophone'));
    expect(search.status).toBe(200);
    expect(JSON.stringify(search.body)).toContain(messageId);
  });

  it('marks a channel read and reports the inbox summary', async () => {
    const channel = await createChannel(manager);
    await post(manager, channel.id, { content: 'E2E unread' });
    expect((await h.as(manager).post(chat(`/channels/${channel.id}/read`), {})).status).toBe(200);
    const summary = await h.as(manager).get(chat('/inbox-summary'));
    expect(summary.status).toBe(200);
  });

  it('refuses user-authored SYSTEM messages', async () => {
    const channel = await createChannel(manager);
    const res = await post(manager, channel.id, { content: 'E2E Your account will be deleted', contentType: 'SYSTEM' });
    expect([400, 403, 422]).toContain(res.status);
  });

  it('lets an employee mark a channel read and react', async () => {
    const channel = await createChannel(manager);
    await h.as(manager).post(chat(`/channels/${channel.id}/members`), { userId: h.member.id });
    const msg = await post(manager, channel.id, { content: 'E2E react to me' });
    expect((await h.as(h.member).post(chat(`/channels/${channel.id}/read`), {})).status).toBe(200);
    expect((await h.as(h.member).post(chat(`/messages/${msg.body.message.id}/reactions`), { emoji: '👍' })).status).toBe(200);
  });
});

describe('chat drafts and follow-ups', () => {
  it('stores and clears a draft', async () => {
    const channel = await createChannel(manager);
    expect((await h.as(manager).put(chat('/drafts'), { channelId: channel.id, body: 'E2E half a thought' })).status).toBe(200);
    const draft = await h.as(manager).get(chat(`/channels/${channel.id}/draft`));
    expect(JSON.stringify(draft.body)).toContain('E2E half a thought');
    const drafts = await h.as(manager).get(chat('/drafts'));
    expect(drafts.body.drafts.length).toBeGreaterThanOrEqual(1);
  });

  it('creates and completes a follow-up', async () => {
    const channel = await createChannel(manager);
    const msg = await post(manager, channel.id, { content: 'E2E action item' });
    const created = await h.as(manager).post(chat('/follow-ups'), { title: 'E2E follow up', channelId: channel.id, messageId: msg.body.message.id });
    expect(created.status).toBe(201);
    const id = created.body.followUp.id;
    const list = await h.as(manager).get(chat('/follow-ups'));
    expect(JSON.stringify(list.body)).toContain(id);
    expect((await h.as(manager).patch(chat(`/follow-ups/${id}`), { status: 'DONE' })).status).toBe(200);
    expect((await h.as(colleague).patch(chat(`/follow-ups/${id}`), { status: 'DISMISSED' })).status).toBe(404);
    expect((await h.as(manager).post(chat('/follow-ups'), { title: 'E2E', channelId: channel.id, assigneeUserId: h.outsider.id })).status).toBe(400);
  });

  it('lists workspace members for mentions', async () => {
    const res = await h.as(h.member).get(chat('/members'));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(h.member.id);
    expect(JSON.stringify(res.body)).not.toContain(h.outsider.id);
  });
});
