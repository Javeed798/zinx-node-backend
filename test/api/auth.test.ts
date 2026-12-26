import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, otpFrom, TEST_PASSWORD, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const NEW_PASSWORD = 'Brand-new-Passw0rd';

describe('POST /api/v1/auth/signup', () => {
  it('rejects a body that fails validation', async () => {
    const res = await h.anon.post('/api/v1/auth/signup', { firstName: '', lastName: 'X', email: 'nope', password: 'short' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  it('rejects unknown fields (strict body)', async () => {
    const res = await h.anon.post('/api/v1/auth/signup', {
      firstName: 'A',
      lastName: 'B',
      email: h.uniqueEmail('signup'),
      password: TEST_PASSWORD,
      isPlatformOwner: true,
    });
    expect(res.status).toBe(422);
  });

  it('refuses a duplicate email', async () => {
    const res = await h.anon.post('/api/v1/auth/signup', { firstName: 'A', lastName: 'B', email: h.admin.email, password: TEST_PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EMAIL_TAKEN');
  });

  it('is closed once the deployment has an owner', async () => {
    const res = await h.anon.post('/api/v1/auth/signup', { firstName: 'A', lastName: 'B', email: h.uniqueEmail('signup'), password: TEST_PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SIGNUP_CLOSED');
  });
});

describe('POST /api/v1/auth/login', () => {
  it('opens a session for an org admin with full onboarding context', async () => {
    const res = await h.login(h.admin.email, h.admin.password);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      tokenType: 'Bearer',
      onboarding: 'complete',
      isOrgAdmin: true,
      isSuper: false,
      canInvite: true,
      mustChangePassword: false,
      user: { id: h.admin.id, email: h.admin.email, emailVerified: true, organizationId: h.organizationId },
      organization: { id: h.organizationId },
      workspace: { id: h.workspaceId },
    });
    expect(typeof res.body.accessToken).toBe('string');
    expect(typeof res.body.refreshToken).toBe('string');
    expect(res.body.expiresIn).toBeGreaterThan(0);
    expect(res.body.user).not.toHaveProperty('passwordHash');
  });

  it('marks a plain employee as neither admin nor inviter', async () => {
    const res = await h.login(h.member.email, h.member.password);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isOrgAdmin: false, isSuper: false, canInvite: false });
  });

  it('treats email case-insensitively', async () => {
    const res = await h.login(h.member.email.toUpperCase(), h.member.password);
    expect(res.status).toBe(200);
  });

  it('rejects a wrong password with a generic error', async () => {
    const res = await h.login(h.member.email, 'Wrong-password-1');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('gives an unknown email the same error as a wrong password', async () => {
    const res = await h.login(h.uniqueEmail('ghost'), TEST_PASSWORD);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('validates the body', async () => {
    expect((await h.anon.post('/api/v1/auth/login', { email: 'not-an-email', password: 'x' })).status).toBe(422);
    expect((await h.anon.post('/api/v1/auth/login', { email: h.member.email })).status).toBe(422);
  });

  it('blocks an unverified email', async () => {
    const user = await h.seedUser({ label: 'unverified', roles: ['member'], emailVerified: false, login: false });
    const res = await h.login(user.email, user.password);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('blocks an account whose login is disabled', async () => {
    const user = await h.seedUser({ label: 'inactive', roles: ['member'], loginEnabled: false, login: false });
    const res = await h.login(user.email, user.password);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_INACTIVE');
  });

  it('rate-limits and locks the account after repeated failures', async () => {
    const user = await h.seedUser({ label: 'bruteforce', roles: ['member'], login: false });
    for (let i = 0; i < 5; i++) {
      expect((await h.login(user.email, `Wrong-guess-${i}A`)).status).toBe(401);
    }
    const blocked = await h.login(user.email, user.password);
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('LOGIN_RATE_LIMIT');
    const row = await h.db.query(`SELECT locked_until FROM core_users WHERE id = $1`, [user.id]);
    expect(row.rows[0].locked_until).not.toBeNull();
  });
});

describe('POST /api/v1/auth/refresh', () => {
  it('rotates the refresh token and invalidates the old one', async () => {
    const session = await h.login(h.member.email, h.member.password);
    const first = await h.anon.post('/api/v1/auth/refresh', { refreshToken: session.body.refreshToken });
    expect(first.status).toBe(200);
    expect(first.body.refreshToken).not.toBe(session.body.refreshToken);
    expect((await h.as(first.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);

    const replay = await h.anon.post('/api/v1/auth/refresh', { refreshToken: session.body.refreshToken });
    expect(replay.status).toBe(401);
  });

  it('rejects an unknown refresh token', async () => {
    const res = await h.anon.post('/api/v1/auth/refresh', { refreshToken: 'x'.repeat(48) });
    expect(res.status).toBe(401);
  });

  it('validates the body', async () => {
    expect((await h.anon.post('/api/v1/auth/refresh', { refreshToken: 'short' })).status).toBe(422);
  });
});

describe('GET / PATCH /api/v1/auth/me', () => {
  it('requires authentication', async () => {
    expect((await h.anon.get('/api/v1/auth/me')).status).toBe(401);
    expect((await h.anon.patch('/api/v1/auth/me', { firstName: 'X' })).status).toBe(401);
  });

  it('returns the signed-in user with role summary', async () => {
    const res = await h.as(h.member).get('/api/v1/auth/me');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      user: { id: h.member.id, email: h.member.email },
      organization: { id: h.organizationId },
      onboarding: 'complete',
      isOrgAdmin: false,
    });
    expect(res.body.roleIds.length).toBeGreaterThan(0);
  });

  it('updates the profile and bumps the version', async () => {
    const before = await h.as(h.member).get('/api/v1/auth/me');
    const res = await h.as(h.member).patch('/api/v1/auth/me', { firstName: 'Renamed', timezone: 'Asia/Kolkata', phone: '+911234567890' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ firstName: 'Renamed', timezone: 'Asia/Kolkata', phone: '+911234567890' });
    expect(res.body.version).toBe(before.body.user.version + 1);

    const cleared = await h.as(h.member).patch('/api/v1/auth/me', { phone: null });
    expect(cleared.body.phone).toBeNull();
  });

  it('rejects an empty update and unknown fields', async () => {
    expect((await h.as(h.member).patch('/api/v1/auth/me', {})).status).toBe(422);
    expect((await h.as(h.member).patch('/api/v1/auth/me', { email: 'hijack@x.com' })).status).toBe(422);
  });
});

describe('sessions', () => {
  it('lists the caller’s sessions and revokes one of them', async () => {
    const user = await h.seedUser({ label: 'sessions', roles: ['member'] });
    const second = await h.login(user.email, user.password);

    const list = await h.as(user).get('/api/v1/auth/sessions');
    expect(list.status).toBe(200);
    expect(list.body.length).toBeGreaterThanOrEqual(2);
    expect(list.body[0]).toHaveProperty('expiresAt');
    expect(list.body[0]).not.toHaveProperty('refreshTokenHash');

    const meta = await h.db.query<{ id: string }>(
      `SELECT id FROM core_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [user.id],
    );
    const secondId = meta.rows[0]!.id;
    expect((await h.as(user).delete(`/api/v1/auth/sessions/${secondId}`)).status).toBe(204);
    expect((await h.as(second.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
    expect((await h.as(user).get('/api/v1/auth/me')).status).toBe(200);
  });

  it('cannot revoke another user’s session', async () => {
    const victim = await h.seedUser({ label: 'victim', roles: ['member'] });
    const row = await h.db.query<{ id: string }>(`SELECT id FROM core_sessions WHERE user_id = $1 LIMIT 1`, [victim.id]);
    const res = await h.as(h.member).delete(`/api/v1/auth/sessions/${row.rows[0]!.id}`);
    expect(res.status).toBe(404);
    expect((await h.as(victim).get('/api/v1/auth/me')).status).toBe(200);
  });

  it('validates the session id', async () => {
    expect((await h.as(h.member).delete('/api/v1/auth/sessions/not-a-uuid')).status).toBe(422);
    expect((await h.as(h.member).delete('/api/v1/auth/sessions/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });
});

describe('logout', () => {
  it('POST /logout ends only the current session', async () => {
    const user = await h.seedUser({ label: 'logout', roles: ['member'] });
    const other = await h.login(user.email, user.password);
    expect((await h.as(user).post('/api/v1/auth/logout')).status).toBe(204);
    expect((await h.as(user).get('/api/v1/auth/me')).status).toBe(401);
    expect((await h.anon.post('/api/v1/auth/refresh', { refreshToken: user.refreshToken })).status).toBe(401);
    expect((await h.as(other.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);
  });

  it('POST /logout-all ends every session', async () => {
    const user = await h.seedUser({ label: 'logoutall', roles: ['member'] });
    const other = await h.login(user.email, user.password);
    expect((await h.as(user).post('/api/v1/auth/logout-all')).status).toBe(204);
    expect((await h.as(user).get('/api/v1/auth/me')).status).toBe(401);
    expect((await h.as(other.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
  });

  it('requires authentication', async () => {
    expect((await h.anon.post('/api/v1/auth/logout')).status).toBe(401);
    expect((await h.anon.post('/api/v1/auth/logout-all')).status).toBe(401);
  });
});

describe('POST /api/v1/auth/change-password', () => {
  it('rejects a wrong current password', async () => {
    const user = await h.seedUser({ label: 'chpw-wrong', roles: ['member'] });
    const res = await h.as(user).post('/api/v1/auth/change-password', { currentPassword: 'Not-the-one-1', newPassword: NEW_PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('validates the new password length', async () => {
    const res = await h.as(h.member).post('/api/v1/auth/change-password', { currentPassword: TEST_PASSWORD, newPassword: 'short' });
    expect(res.status).toBe(422);
  });

  it('changes the password, keeps this session and revokes the others', async () => {
    const user = await h.seedUser({ label: 'chpw', roles: ['member'] });
    const other = await h.login(user.email, user.password);
    const res = await h.as(user).post('/api/v1/auth/change-password', { currentPassword: user.password, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(user.id);

    expect((await h.as(user).get('/api/v1/auth/me')).status).toBe(200);
    expect((await h.as(other.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
    expect((await h.login(user.email, user.password)).status).toBe(401);
    expect((await h.login(user.email, NEW_PASSWORD)).status).toBe(200);
  });
});

describe('password reset', () => {
  it('accepts forgot-password for unknown emails without sending mail', async () => {
    const email = h.uniqueEmail('nobody');
    const res = await h.anon.post('/api/v1/auth/forgot-password', { email });
    expect(res.status).toBe(202);
    expect(h.lastMailTo(email)).toBeUndefined();
  });

  it('resets the password with the emailed code and revokes every session', async () => {
    const user = await h.seedUser({ label: 'reset', roles: ['member'] });
    expect((await h.anon.post('/api/v1/auth/forgot-password', { email: user.email })).status).toBe(202);
    const mail = h.lastMailTo(user.email);
    expect(mail?.subject).toMatch(/password reset/i);

    const wrong = await h.anon.post('/api/v1/auth/reset-password', { email: user.email, otp: '000000', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_OTP');

    const res = await h.anon.post('/api/v1/auth/reset-password', { email: user.email, otp: otpFrom(mail), newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'reset' });
    expect((await h.as(user).get('/api/v1/auth/me')).status).toBe(401);
    expect((await h.login(user.email, NEW_PASSWORD)).status).toBe(200);

    const reused = await h.anon.post('/api/v1/auth/reset-password', { email: user.email, otp: otpFrom(mail), newPassword: 'Another-Passw0rd' });
    expect(reused.status).not.toBe(200);
  });

  it('enforces a cooldown between reset codes', async () => {
    const user = await h.seedUser({ label: 'reset-cooldown', roles: ['member'], login: false });
    expect((await h.anon.post('/api/v1/auth/forgot-password', { email: user.email })).status).toBe(202);
    const again = await h.anon.post('/api/v1/auth/forgot-password', { email: user.email });
    expect(again.status).toBe(429);
    expect(again.body.code).toBe('OTP_COOLDOWN');
  });

  it('validates the reset body', async () => {
    const res = await h.anon.post('/api/v1/auth/reset-password', { email: h.member.email, otp: '12', newPassword: NEW_PASSWORD });
    expect(res.status).toBe(422);
  });
});

describe('email verification', () => {
  it('resends a code to an unverified user and verifies with it', async () => {
    const user = await h.seedUser({ label: 'verify', roles: ['member'], emailVerified: false, login: false });
    expect((await h.anon.post('/api/v1/auth/resend-verification', { email: user.email })).status).toBe(202);
    const mail = h.lastMailTo(user.email);
    expect(mail?.subject).toMatch(/verification/i);

    const wrong = await h.anon.post('/api/v1/auth/verify-email', { email: user.email, otp: '000000' });
    expect(wrong.status).toBe(401);

    const res = await h.anon.post('/api/v1/auth/verify-email', { email: user.email, otp: otpFrom(mail) });
    expect(res.status).toBe(200);
    expect(res.body.user.emailVerified).toBe(true);
    expect((await h.as(res.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);
    expect((await h.login(user.email, user.password)).status).toBe(200);
  });

  it('does not send a code to already-verified or unknown emails', async () => {
    const before = h.mails.length;
    expect((await h.anon.post('/api/v1/auth/resend-verification', { email: h.member.email })).status).toBe(202);
    expect((await h.anon.post('/api/v1/auth/resend-verification', { email: h.uniqueEmail('ghost') })).status).toBe(202);
    expect(h.mails.length).toBe(before);
  });

  it('rejects verification for an unknown email', async () => {
    const res = await h.anon.post('/api/v1/auth/verify-email', { email: h.uniqueEmail('ghost'), otp: '123456' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_OTP');
  });
});
