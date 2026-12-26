import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, TEST_PASSWORD, type Harness } from './harness.js';

let h: Harness;
let roleIds: Record<string, string>;

const MISSING = '00000000-0000-4000-8000-000000000000';
const ACCEPT_PASSWORD = 'Accepted-Passw0rd';

beforeAll(async () => {
  h = await createHarness();
  const roles = await h.db.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM core_roles WHERE organization_id IS NULL AND deleted_at IS NULL`,
  );
  roleIds = Object.fromEntries(roles.rows.map((r) => [r.slug, r.id]));
});

afterAll(async () => {
  await h?.close();
});

function tokenFromMail(email: string): string {
  const token = h.lastMailTo(email)?.text.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw new Error(`no invitation link mailed to ${email}`);
  return token;
}

async function invite(email = h.uniqueEmail('invitee'), roleSlug = 'member') {
  const res = await h.as(h.admin).post('/api/v1/invitations', {
    email,
    roleId: roleIds[roleSlug],
    workspaceIds: [h.workspaceId],
    password: TEST_PASSWORD,
  });
  expect(res.status).toBe(201);
  return { email, invitation: res.body as { id: string; email: string }, token: tokenFromMail(email) };
}

describe('POST /api/v1/invitations', () => {
  it('requires authentication', async () => {
    expect((await h.anon.post('/api/v1/invitations', {})).status).toBe(401);
  });

  it('creates an invitation, mails a link and seats the user in the workspace', async () => {
    const { email, invitation } = await invite();
    expect(invitation).toMatchObject({
      email,
      organizationId: h.organizationId,
      roleId: roleIds.member,
      workspaceIds: [h.workspaceId],
      invitedBy: h.admin.id,
      acceptedAt: null,
      revokedAt: null,
    });
    expect(h.lastMailTo(email)?.subject).toContain('invited');

    const members = await h.as(h.admin).get(`/api/v1/workspaces/${h.workspaceId}/members?pageSize=100`);
    expect(members.body.items.map((m: { email: string }) => m.email)).toContain(email);
  });

  it('refuses a second open invitation for the same email', async () => {
    const { email } = await invite();
    const res = await h.as(h.admin).post('/api/v1/invitations', {
      email,
      roleId: roleIds.member,
      workspaceIds: [h.workspaceId],
      password: TEST_PASSWORD,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVITE_PENDING');
  });

  it('validates the body and referenced records', async () => {
    const base = { email: h.uniqueEmail('v'), roleId: roleIds.member, workspaceIds: [h.workspaceId], password: TEST_PASSWORD };
    expect((await h.as(h.admin).post('/api/v1/invitations', { ...base, email: 'nope' })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/invitations', { ...base, workspaceIds: [] })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/invitations', { ...base, password: 'short' })).status).toBe(422);
    expect((await h.as(h.admin).post('/api/v1/invitations', { ...base, roleId: MISSING })).status).toBe(404);
    expect((await h.as(h.admin).post('/api/v1/invitations', { ...base, workspaceIds: [MISSING] })).status).toBe(404);
  });

  it('is forbidden for users who cannot invite', async () => {
    const res = await h.as(h.member).post('/api/v1/invitations', {
      email: h.uniqueEmail('nope'),
      roleId: roleIds.member,
      workspaceIds: [h.workspaceId],
      password: TEST_PASSWORD,
    });
    expect(res.status).toBe(403);
  });

  it('a manager cannot make an existing colleague an org admin through an invitation', async () => {
    const manager = await h.seedUser({ label: 'manager', roles: ['manager'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
    const colleague = await h.seedUser({ label: 'colleague', roles: ['member'] });
    const res = await h.as(manager).post('/api/v1/invitations', {
      email: colleague.email,
      roleId: roleIds.admin,
      workspaceIds: [h.workspaceId],
      password: TEST_PASSWORD,
    });
    expect(res.status).toBe(403);
    const relogin = await h.login(colleague.email, colleague.password);
    expect(relogin.body.isOrgAdmin).toBe(false);
  });
});

describe('GET /api/v1/invitations', () => {
  it('lists the organization’s invitations', async () => {
    const { invitation } = await invite();
    const res = await h.as(h.admin).get('/api/v1/invitations?pageSize=100');
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toContain(invitation.id);
  });

  it('is forbidden for users who cannot invite', async () => {
    expect((await h.as(h.member).get('/api/v1/invitations')).status).toBe(403);
  });
});

describe('preview and accept', () => {
  it('previews an open invitation without authentication', async () => {
    const { email, token } = await invite();
    const res = await h.anon.get(`/api/v1/invitations/preview/${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email, roleName: 'Employee', accepted: false });
    expect(res.body.workspaceNames).toHaveLength(1);
  });

  it('404s an unknown token and rejects a short one', async () => {
    expect((await h.anon.get(`/api/v1/invitations/preview/${'x'.repeat(40)}`)).status).toBe(404);
    expect((await h.anon.get('/api/v1/invitations/preview/short')).status).toBe(422);
  });

  it('accepts with a new password and opens a session', async () => {
    const { email, token } = await invite();
    const pre = await h.db.query<{ first_name: string; last_name: string }>(`SELECT first_name, last_name FROM core_users WHERE email = $1`, [email]);
    const { first_name: firstName, last_name: lastName } = pre.rows[0]!;
    const res = await h.anon.post(`/api/v1/invitations/${token}/accept`, { firstName, lastName, newPassword: ACCEPT_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      user: { email, organizationId: h.organizationId },
      workspace: { id: h.workspaceId },
      onboarding: 'complete',
    });
    expect((await h.as(res.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);
    expect((await h.login(email, ACCEPT_PASSWORD)).status).toBe(200);
    expect((await h.login(email, TEST_PASSWORD)).status).toBe(401);

    const again = await h.anon.post(`/api/v1/invitations/${token}/accept`, { firstName, lastName, newPassword: ACCEPT_PASSWORD });
    expect(again.status).toBe(422);
    expect(again.body.code).toBe('INVITATION_CLOSED');
  });

  it('accepts when the invitee sets their own name', async () => {
    const { email, token } = await invite();
    const res = await h.anon.post(`/api/v1/invitations/${token}/accept`, { firstName: 'Ada', lastName: 'Lovelace', newPassword: ACCEPT_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email, firstName: 'Ada', lastName: 'Lovelace' });
  });

  it('validates the accept body', async () => {
    const { token } = await invite();
    const res = await h.anon.post(`/api/v1/invitations/${token}/accept`, { firstName: '', lastName: 'X', newPassword: 'short' });
    expect(res.status).toBe(422);
  });
});

describe('DELETE /api/v1/invitations/:id', () => {
  it('revokes an open invitation and closes its link', async () => {
    const { invitation, token } = await invite();
    const res = await h.as(h.admin).delete(`/api/v1/invitations/${invitation.id}`);
    expect(res.status).toBe(200);
    expect(res.body.revokedAt).not.toBeNull();

    const preview = await h.anon.get(`/api/v1/invitations/preview/${token}`);
    expect(preview.status).toBe(422);
    expect(preview.body.code).toBe('INVITATION_CLOSED');
    const accept = await h.anon.post(`/api/v1/invitations/${token}/accept`, { firstName: 'A', lastName: 'B', newPassword: ACCEPT_PASSWORD });
    expect(accept.status).toBe(422);

    expect((await h.as(h.admin).delete(`/api/v1/invitations/${invitation.id}`)).status).toBe(422);
  });

  it('a revoked invitee cannot sign in with the temporary password', async () => {
    const { email, invitation } = await invite();
    await h.as(h.admin).delete(`/api/v1/invitations/${invitation.id}`);
    expect((await h.login(email, TEST_PASSWORD)).status).not.toBe(200);
  });

  it('404s unknown invitations and is forbidden for employees', async () => {
    expect((await h.as(h.admin).delete(`/api/v1/invitations/${MISSING}`)).status).toBe(404);
    const { invitation } = await invite();
    expect((await h.as(h.member).delete(`/api/v1/invitations/${invitation.id}`)).status).toBe(403);
  });
});
