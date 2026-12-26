import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, TEST_PASSWORD, type Harness } from './harness.js';

let h: Harness;
let key: string;
let previousEnv: Record<string, string | undefined> = {};
let ipCounter = 0;
/** A distinct client address per call so per-IP portal limits only bite where a test wants them to. */
const fromIp = (ip = `198.51.100.${++ipCounter}`) => ({ 'x-forwarded-for': ip });

const supply = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/supply${rest}`;
const pub = (rest: string) => `/api/v1/public/supply${rest}`;
const portal = (rest: string) => `/api/v1/vendor-portal${rest}`;

const tokenFrom = (email: string) => {
  const mail = h.lastMailTo(email);
  expect(mail, `mail to ${email}`).toBeDefined();
  return /token=([A-Za-z0-9_-]+)/.exec(mail!.text ?? '')![1]!;
};

async function registerVendor(label: string) {
  const email = h.uniqueEmail(label);
  const res = await h.anon.post(pub(`/register/${key}`), { name: `E2E ${label} Supplies`, email, contactName: `E2E ${label}` }, fromIp());
  expect(res.status).toBe(201);
  const vendorId: string = res.body.vendorId;
  const accepted = await h.anon.post(pub('/invites/accept'), { token: tokenFrom(email), password: TEST_PASSWORD }, fromIp());
  expect(accepted.status).toBe(200);
  return { email, vendorId, token: accepted.body.accessToken as string };
}

beforeAll(async () => {
  // Registration limits live in Redis per IP and would trip across repeated runs.
  previousEnv = { RATE_LIMIT_BACKEND: process.env.RATE_LIMIT_BACKEND, TRUST_PROXY: process.env.TRUST_PROXY };
  process.env.RATE_LIMIT_BACKEND = 'memory';
  process.env.TRUST_PROXY = '1';
  h = await createHarness();
  await h.db.query(`INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'scm') ON CONFLICT DO NOTHING`, [h.workspaceId]);
  expect((await h.as(h.admin).get(supply('/settings'))).status).toBe(200);
  expect((await h.as(h.admin).patch(supply('/settings'), { vendorRegistrationOpen: true })).status).toBe(200);
  const rotated = await h.as(h.admin).post(supply('/settings/registration-key'));
  expect(rotated.status).toBe(200);
  key = rotated.body.vendorRegistrationKey;
});

afterAll(async () => {
  await h?.close();
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('supplier self-registration', () => {
  it('shows the registration page for a valid key only', async () => {
    const info = await h.anon.get(pub(`/register/${key}`));
    expect(info.status).toBe(200);
    expect(info.body).toHaveProperty('organizationName');
    expect((await h.anon.get(pub('/register/not-a-real-key-123456'))).status).toBe(404);
  });

  it('registers a supplier, emails a set-password link and opens a portal session', async () => {
    const vendor = await registerVendor('reg');
    const row = (await h.db.query(`SELECT status, workspace_id FROM scm_vendors WHERE id = $1`, [vendor.vendorId])).rows[0];
    expect(row.workspace_id).toBe(h.workspaceId);

    const accounts = await h.as(vendor.token).get(portal('/accounts'));
    expect(accounts.status).toBe(200);
    expect(accounts.body.map((a: { vendorId: string }) => a.vendorId)).toEqual([vendor.vendorId]);
    expect((await h.as(vendor.token).get(portal(`/${vendor.vendorId}/profile`))).status).toBe(200);
  });

  it('refuses reused tokens, duplicate suppliers and internal emails', async () => {
    const email = h.uniqueEmail('dup');
    await h.anon.post(pub(`/register/${key}`), { name: 'E2E Dup Supplies', email, contactName: 'E2E Dup' }, fromIp());
    const token = tokenFrom(email);
    expect((await h.anon.get(pub(`/invites?token=${token}`))).body).toMatchObject({ email, hasAccount: false });
    expect((await h.anon.post(pub('/invites/accept'), { token, password: TEST_PASSWORD }, fromIp())).status).toBe(200);
    expect((await h.anon.post(pub('/invites/accept'), { token, password: TEST_PASSWORD }, fromIp())).status).toBe(404);
    expect((await h.anon.post(pub(`/register/${key}`), { name: 'E2E Dup again', email, contactName: 'E2E Dup' }, fromIp())).status).toBe(409);

    const internal = await h.anon.post(pub(`/register/${key}`), { name: 'E2E Insider', email: h.member.email, contactName: 'E2E Insider' }, fromIp());
    expect(internal.status).toBe(409);
    expect(internal.body.code).toBe('EMAIL_IS_INTERNAL');
  });

  it('validates registrations', async () => {
    expect((await h.anon.post(pub(`/register/${key}`), { name: 'E2E', email: 'nope', contactName: 'x' }, fromIp())).status).toBe(422);
  });
});

describe('supplier portal isolation', () => {
  it('keeps suppliers out of each other\'s accounts', async () => {
    const a = await registerVendor('iso-a');
    const b = await registerVendor('iso-b');
    expect((await h.as(b.token).get(portal(`/${a.vendorId}/profile`))).status).toBe(404);
    expect((await h.as(b.token).patch(portal(`/${a.vendorId}/profile`), { website: 'https://evil.example' })).status).toBe(404);
    expect((await h.as(b.token).get(portal(`/${a.vendorId}/invoices`))).status).toBe(404);
  });

  it('keeps suppliers out of the staff APIs', async () => {
    const v = await registerVendor('staff');
    expect([403, 404]).toContain((await h.as(v.token).get(supply('/dashboard'))).status);
    expect([403, 404]).toContain((await h.as(v.token).get(supply('/vendors'))).status);
    expect([403, 404]).toContain((await h.as(v.token).get(`/api/v1/workspaces/${h.workspaceId}/crm/leads`)).status);
    expect([403, 404]).toContain((await h.as(v.token).get(`/api/v1/workspaces/${h.workspaceId}/people/employees`)).status);
  });

  it('holds commercial features until the supplier is approved', async () => {
    const v = await registerVendor('pending');
    expect((await h.as(v.token).patch(portal(`/${v.vendorId}/profile`), { website: 'https://e2e.example' })).status).toBe(200);
    expect([403, 409]).toContain((await h.as(v.token).get(portal(`/${v.vendorId}/rfqs`))).status);
  });

  it('lets a supplier admin manage colleagues with limited roles', async () => {
    const v = await registerVendor('team');
    const colleagueEmail = h.uniqueEmail('team-finance');
    const invited = await h.as(v.token).post(portal(`/${v.vendorId}/team`), { email: colleagueEmail, name: 'E2E Finance', role: 'finance' });
    expect(invited.status).toBe(201);
    const accepted = await h.anon.post(pub('/invites/accept'), { token: tokenFrom(colleagueEmail), password: TEST_PASSWORD }, fromIp());
    expect(accepted.status).toBe(200);
    const colleague: string = accepted.body.accessToken;

    expect((await h.as(colleague).patch(portal(`/${v.vendorId}/profile`), { website: 'https://x.example' })).status).toBe(403);
    expect((await h.as(colleague).post(portal(`/${v.vendorId}/team`), { email: h.uniqueEmail('x'), name: 'x', role: 'admin' })).status).toBe(403);
    expect(
      (await h.as(v.token).post(portal(`/${v.vendorId}/team`), { email: h.admin.email, name: 'E2E Admin', role: 'admin' })).status,
    ).toBe(409);

    const vendorUserId = (
      await h.db.query<{ id: string }>(`SELECT id FROM scm_vendor_users WHERE lower(email) = lower($1)`, [colleagueEmail])
    ).rows[0]!.id;
    expect((await h.as(v.token).delete(portal(`/${v.vendorId}/team/${vendorUserId}`))).status).toBe(200);
    expect((await h.as(colleague).get(portal(`/${v.vendorId}/invoices`))).status).toBe(404);
  });
});

describe('registration controls', () => {
  it('limits settings and key rotation to supply admins', async () => {
    expect([403, 404]).toContain((await h.as(h.member).post(supply('/settings/registration-key'))).status);
    expect([403, 404]).toContain((await h.as(h.member).patch(supply('/settings'), { vendorRegistrationOpen: true })).status);
    expect((await h.as(h.member).get(supply('/settings'))).body?.vendorRegistrationKey ?? null).toBeNull();
  });

  it('retires old keys and closes registration', async () => {
    const rotated = await h.as(h.admin).post(supply('/settings/registration-key'));
    const fresh: string = rotated.body.vendorRegistrationKey;
    expect((await h.anon.get(pub(`/register/${key}`))).status).toBe(404);
    expect((await h.anon.get(pub(`/register/${fresh}`))).status).toBe(200);
    key = fresh;

    await h.as(h.admin).patch(supply('/settings'), { vendorRegistrationOpen: false });
    expect((await h.anon.get(pub(`/register/${key}`))).status).toBe(404);
    expect((await h.anon.post(pub(`/register/${key}`), { name: 'E2E Closed', email: h.uniqueEmail('closed'), contactName: 'x' }, fromIp())).status).toBe(404);
  });

  it('rate-limits self-registration per address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await h.anon.post(pub(`/register/${key}`), { name: 'E2E Flood', email: h.uniqueEmail(`flood${i}`), contactName: 'x' }, fromIp('203.0.113.9'));
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });
});
