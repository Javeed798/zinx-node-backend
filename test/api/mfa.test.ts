import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { totpCode, totpStep } from '../../src/security/totp.js';
import { createHarness, TEST_PASSWORD, type Harness, type TestUser } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h?.close();
});

const now = () => totpStep(new Date());
const codeAt = (secret: string, offset = 0) => totpCode(secret, now() + offset);

async function enrolled(label: string): Promise<{ user: TestUser; secret: string; recoveryCodes: string[] }> {
  const user = await h.seedUser({ label, roles: ['member'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
  const setup = await h.as(user).post('/api/v1/auth/mfa/setup', { password: user.password });
  expect(setup.status).toBe(200);
  expect(setup.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
  const confirm = await h.as(user).post('/api/v1/auth/mfa/confirm', { code: codeAt(setup.body.secret, -1) });
  expect(confirm.status).toBe(200);
  expect(confirm.body.recoveryCodes).toHaveLength(10);
  return { user, secret: setup.body.secret, recoveryCodes: confirm.body.recoveryCodes };
}

describe('two-factor setup', () => {
  it('needs the password to start and a valid code to finish', async () => {
    const user = await h.seedUser({ label: 'mfa-setup', roles: ['member'] });
    expect((await h.as(user).post('/api/v1/auth/mfa/setup', { password: 'wrong-password' })).status).toBe(401);
    const setup = await h.as(user).post('/api/v1/auth/mfa/setup', { password: user.password });
    expect((await h.as(user).post('/api/v1/auth/mfa/confirm', { code: '000000' === codeAt(setup.body.secret) ? '111111' : '000000' })).status).toBe(401);
    const status = await h.as(user).get('/api/v1/auth/mfa');
    expect(status.body).toMatchObject({ enabled: false, pendingSetup: true });
  });

  it('reports status once enabled', async () => {
    const { user } = await enrolled('mfa-status');
    const status = await h.as(user).get('/api/v1/auth/mfa');
    expect(status.body).toMatchObject({ enabled: true, recoveryCodesRemaining: 10, required: false });
    expect((await h.as(user).post('/api/v1/auth/mfa/setup', { password: user.password })).status).toBe(409);
  });
});

describe('signing in with two-factor', () => {
  it('asks for a code after the password, then opens a session', async () => {
    const { user, secret } = await enrolled('mfa-login');
    const first = await h.login(user.email, user.password);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ mfaRequired: true, enrollmentRequired: false });
    expect(first.body.accessToken).toBeUndefined();

    const done = await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: first.body.challengeToken, code: codeAt(secret) });
    expect(done.status).toBe(200);
    expect(done.body.accessToken).toEqual(expect.any(String));
    expect((await h.as(done.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);

    const reused = await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: first.body.challengeToken, code: codeAt(secret) });
    expect(reused.status).toBe(401);
  });

  it('refuses a replayed code', async () => {
    const { user, secret } = await enrolled('mfa-replay');
    const code = codeAt(secret);
    const a = await h.login(user.email, user.password);
    expect((await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: a.body.challengeToken, code })).status).toBe(200);
    const b = await h.login(user.email, user.password);
    expect((await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: b.body.challengeToken, code })).status).toBe(401);
  });

  it('accepts each recovery code once', async () => {
    const { user, recoveryCodes } = await enrolled('mfa-recovery');
    const a = await h.login(user.email, user.password);
    const used = await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: a.body.challengeToken, recoveryCode: recoveryCodes[0] });
    expect(used.status).toBe(200);
    expect(used.body.usedRecoveryCode).toBe(true);
    const b = await h.login(user.email, user.password);
    expect((await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: b.body.challengeToken, recoveryCode: recoveryCodes[0] })).status).toBe(401);
    expect((await h.as(used.body.accessToken).get('/api/v1/auth/mfa')).body.recoveryCodesRemaining).toBe(9);
  });

  it('locks the challenge after repeated wrong codes', async () => {
    const { user, secret } = await enrolled('mfa-lock');
    const a = await h.login(user.email, user.password);
    const wrong = codeAt(secret) === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i += 1) {
      expect((await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: a.body.challengeToken, code: wrong })).status).toBe(401);
    }
    expect((await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: a.body.challengeToken, code: codeAt(secret) })).status).toBe(429);
  });
});

describe('turning two-factor off', () => {
  it('needs the password and a current code', async () => {
    const { user, secret } = await enrolled('mfa-off');
    const session = await h.anon.post('/api/v1/auth/mfa/login', {
      challengeToken: (await h.login(user.email, user.password)).body.challengeToken,
      code: codeAt(secret),
    });
    const token = session.body.accessToken;
    expect((await h.as(token).post('/api/v1/auth/mfa/disable', { password: 'nope', code: codeAt(secret, 1) })).status).toBe(401);
    expect((await h.as(token).post('/api/v1/auth/mfa/disable', { password: user.password, code: codeAt(secret, 1) })).status).toBe(204);
    const plain = await h.login(user.email, user.password);
    expect(plain.body.accessToken).toEqual(expect.any(String));
  });

  it('lets an org admin reset a colleague, but not an employee', async () => {
    const { user } = await enrolled('mfa-reset');
    expect((await h.as(h.member).delete(`/api/v1/auth/mfa/users/${user.id}`)).status).toBe(403);
    expect((await h.as(h.admin).delete(`/api/v1/auth/mfa/users/${user.id}`)).status).toBe(204);
    expect((await h.login(user.email, user.password)).body.accessToken).toEqual(expect.any(String));
  });
});

describe('organization policy', () => {
  it('walks an unenrolled user through setup during sign-in', async () => {
    const wid = await h.seedWorkspace('mfa-policy');
    const policy = await h.as(h.admin).patch(`/api/v1/workspaces/${wid}/settings/security`, { requireMfa: true });
    expect(policy.status).toBe(200);
    const user = await h.seedUser({ label: 'mfa-policy', roles: ['member'], memberships: [{ workspaceId: wid, role: 'member' }], login: false });
    await h.db.query(`UPDATE core_users SET last_workspace_id = $2 WHERE id = $1`, [user.id, wid]);

    const first = await h.login(user.email, TEST_PASSWORD);
    expect(first.body).toMatchObject({ mfaRequired: true, enrollmentRequired: true });
    const token = first.body.challengeToken;
    expect((await h.anon.post('/api/v1/auth/mfa/login', { challengeToken: token, code: '123456' })).status).toBe(409);

    const start = await h.anon.post('/api/v1/auth/mfa/enroll/start', { challengeToken: token });
    expect(start.status).toBe(200);
    const finish = await h.anon.post('/api/v1/auth/mfa/enroll/finish', { challengeToken: token, code: codeAt(start.body.secret) });
    expect(finish.status).toBe(200);
    expect(finish.body.accessToken).toEqual(expect.any(String));
    expect(finish.body.recoveryCodes).toHaveLength(10);

    const off = await h.as(finish.body.accessToken).post('/api/v1/auth/mfa/disable', { password: TEST_PASSWORD, code: codeAt(start.body.secret, 1) });
    expect(off.status).toBe(409);
    expect(off.body.code).toBe('MFA_REQUIRED_BY_POLICY');
  });
});
