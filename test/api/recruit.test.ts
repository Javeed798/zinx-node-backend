import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, TEST_PASSWORD, type Harness } from './harness.js';

let h: Harness;
let previousRateBackend: string | undefined;

const recruit = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/people/recruit${rest}`;
const careers = (rest: string) => `/api/v1/careers${rest}`;

type Candidate = { email: string; token: string };

/** Careers routes read the candidate session from their own header, not `Authorization`. */
const cand = (c: Candidate) => {
  const headers = { 'x-candidate-authorization': `Bearer ${c.token}` };
  return {
    get: (url: string) => h.anon.get(url, headers),
    post: (url: string, body?: unknown) => h.anon.post(url, body, headers),
    delete: (url: string) => h.anon.delete(url, headers),
  };
};

async function candidate(label: string): Promise<Candidate> {
  const email = h.uniqueEmail(label);
  const res = await h.anon.post(careers('/auth/register'), { email, password: TEST_PASSWORD, firstName: 'E2E', lastName: label });
  expect(res.status).toBe(201);
  return { email, token: res.body.accessToken };
}

async function resume(c: Candidate) {
  const form = new FormData();
  form.append('file', new Blob(['%PDF-1.4\n% E2E resume\n'], { type: 'application/pdf' }), 'resume.pdf');
  const res = await cand(c).post(careers('/me/resumes'), form);
  expect(res.status).toBe(201);
  return (res.body.id ?? res.body.resume?.id) as string;
}

async function job(title: string, extra: Record<string, unknown> = {}, publish = true) {
  const created = await h.as(h.admin).post(recruit('/jobs'), { title, description: 'E2E role used by the API test suite.', ...extra });
  expect(created.status).toBe(201);
  const id: string = created.body.id ?? created.body.job?.id;
  if (publish) expect((await h.as(h.admin).post(recruit(`/jobs/${id}/publish`), {})).status).toBe(200);
  return id;
}

async function apply(c: Candidate, jobId: string, body: Record<string, unknown> = {}) {
  return cand(c).post(careers(`/me/jobs/${jobId}/apply`), body);
}

beforeAll(async () => {
  previousRateBackend = process.env.RATE_LIMIT_BACKEND;
  process.env.RATE_LIMIT_BACKEND = 'memory';
  h = await createHarness();
  const company = await h.as(h.admin).patch(recruit('/settings/company'), {
    slug: h.uniqueSlug('careers'),
    name: 'E2E Careers Co',
    careersEnabled: true,
  });
  expect(company.status).toBe(200);
});

afterAll(async () => {
  await h?.close();
  if (previousRateBackend === undefined) delete process.env.RATE_LIMIT_BACKEND;
  else process.env.RATE_LIMIT_BACKEND = previousRateBackend;
});

describe('staff job management', () => {
  it('keeps recruiting to people with recruit access', async () => {
    expect((await h.anon.get(recruit('/jobs'))).status).toBe(401);
    expect((await h.as(h.member).get(recruit('/jobs'))).status).toBe(403);
    expect((await h.as(h.member).post(recruit('/jobs'), { title: 'E2E nope' })).status).toBe(403);
  });

  it('only shows published public jobs on the careers site', async () => {
    const draft = await job('E2E Draft role', {}, false);
    expect((await h.anon.get(careers(`/jobs/${draft}`))).status).toBe(404);

    expect((await h.as(h.admin).post(recruit(`/jobs/${draft}/publish`), {})).status).toBe(200);
    expect((await h.anon.get(careers(`/jobs/${draft}`))).status).toBe(200);
    const listed = await h.anon.get(careers('/jobs?q=E2E%20Draft%20role'));
    expect(JSON.stringify(listed.body)).toContain(draft);

    expect((await h.as(h.admin).post(recruit(`/jobs/${draft}/unpublish`), {})).status).toBe(200);
    expect((await h.anon.get(careers(`/jobs/${draft}`))).status).toBe(404);

    const internal = await job('E2E Internal role', { visibility: 'internal' });
    expect((await h.anon.get(careers(`/jobs/${internal}`))).status).toBe(404);
    expect(JSON.stringify((await h.anon.get(careers('/jobs?q=E2E%20Internal%20role'))).body)).not.toContain(internal);
  });

  it('validates jobs', async () => {
    expect((await h.as(h.admin).post(recruit('/jobs'), { title: 'x' })).status).toBe(422);
    expect((await h.as(h.admin).post(recruit('/jobs'), { title: 'E2E bad', visibility: 'secret' })).status).toBe(422);
  });
});

describe('candidate accounts', () => {
  it('keeps candidate and staff sessions apart', async () => {
    const c = await candidate('sessions');
    expect((await cand(c).get(careers('/me'))).status).toBe(200);
    // A candidate JWT presented as a staff bearer token.
    expect((await h.as(c.token).get(recruit('/jobs'))).status).toBe(401);
    expect((await h.as(c.token).get('/api/v1/me/nav')).status).toBe(401);
    expect((await h.as(h.admin).get(careers('/me'))).status).toBe(401);
    expect((await h.anon.get(careers('/me'))).status).toBe(401);
  });

  it('logs in, refuses bad passwords and duplicate registrations', async () => {
    const c = await candidate('login');
    expect((await h.anon.post(careers('/auth/login'), { email: c.email, password: TEST_PASSWORD })).status).toBe(200);
    expect((await h.anon.post(careers('/auth/login'), { email: c.email, password: 'wrong-password' })).status).toBe(401);
    expect(
      (await h.anon.post(careers('/auth/register'), { email: c.email, password: TEST_PASSWORD, firstName: 'E2E' })).status,
    ).toBe(409);
    expect((await h.anon.post(careers('/auth/register'), { email: 'nope', password: 'short', firstName: '' })).status).toBe(422);
  });

  it('never sends real mail for candidate flows', async () => {
    const c = await candidate('mail');
    await h.anon.post(careers('/auth/forgot'), { email: c.email });
    const queued = await h.db.query(`SELECT count(*)::int AS n FROM ats_mail_outbox WHERE to_address = $1`, [c.email]);
    expect(queued.rows[0].n).toBe(0);
    expect(h.lastMailTo(c.email)).toBeDefined();
  });
});

describe('applying', () => {
  it('applies with a resume, once, and shows up for the hiring team', async () => {
    const jobId = await job('E2E Apply role');
    const c = await candidate('apply');
    expect((await apply(c, jobId)).status).toBe(422);

    const resumeId = await resume(c);
    const applied = await apply(c, jobId, { resumeId, coverLetter: 'E2E cover' });
    expect([200, 201]).toContain(applied.status);
    expect((await apply(c, jobId, { resumeId })).status).toBe(409);

    const mine = await cand(c).get(careers('/me/applications'));
    expect(mine.body.map((a: { jobId: string }) => a.jobId)).toContain(jobId);

    const staff = await h.as(h.admin).get(recruit(`/applications?jobId=${jobId}`));
    expect(staff.status).toBe(200);
    expect(JSON.stringify(staff.body)).toContain(c.email);
  });

  it('keeps applications private to the candidate', async () => {
    const jobId = await job('E2E Private application role');
    const owner = await candidate('owner');
    const other = await candidate('other');
    await apply(owner, jobId, { resumeId: await resume(owner) });
    const appId: string = (await cand(owner).get(careers('/me/applications'))).body[0].id;

    expect((await cand(other).get(careers(`/me/applications/${appId}`))).status).toBe(404);
    expect((await cand(other).post(careers(`/me/applications/${appId}/withdraw`), {})).status).toBe(404);
    expect((await cand(owner).get(careers(`/me/applications/${appId}`))).status).toBe(200);

    expect((await cand(owner).post(careers(`/me/applications/${appId}/withdraw`), {})).status).toBe(200);
    expect((await cand(owner).post(careers(`/me/applications/${appId}/withdraw`), {})).status).toBe(409);
  });

  it('refuses applications to closed, internal or unpublished jobs', async () => {
    const c = await candidate('closed');
    const resumeId = await resume(c);
    const closed = await job('E2E Closed role');
    expect((await h.as(h.admin).post(recruit(`/jobs/${closed}/close`), {})).status).toBe(200);
    expect((await apply(c, closed, { resumeId })).status).toBe(404);
    expect((await apply(c, await job('E2E Internal apply role', { visibility: 'internal' }), { resumeId })).status).toBe(404);
    expect((await apply(c, await job('E2E Unpublished role', {}, false), { resumeId })).status).toBe(404);
  });

  it('keeps applications and candidates inside their workspace', async () => {
    const jobId = await job('E2E Workspace isolation role');
    const c = await candidate('iso');
    await apply(c, jobId, { resumeId: await resume(c) });
    const appId: string = (await cand(c).get(careers('/me/applications'))).body[0].id;
    const candidateId = (await h.db.query<{ candidate_id: string }>(`SELECT candidate_id FROM ats_applications WHERE id = $1`, [appId]))
      .rows[0]!.candidate_id;

    const recruiter = await h.seedUser({ label: 'iso-recruiter', roles: ['recruiter'], memberships: [{ workspaceId: h.otherWorkspaceId, role: 'member' }] });
    const theirs = (p: string) => `/api/v1/workspaces/${h.otherWorkspaceId}/people/recruit${p}`;
    expect((await h.as(recruiter).get(theirs('/jobs'))).status).toBe(200);
    expect([403, 404]).toContain((await h.as(recruiter).get(theirs(`/applications/${appId}`))).status);
    expect([403, 404]).toContain((await h.as(recruiter).patch(theirs(`/applications/${appId}`), { rating: 1 })).status);
    expect([403, 404]).toContain((await h.as(recruiter).get(theirs(`/candidates/${candidateId}`))).status);
    expect([403, 404]).toContain((await h.as(recruiter).get(theirs(`/jobs/${jobId}`))).status);
    expect([403, 404]).toContain((await h.as(recruiter).get(recruit(`/applications/${appId}`))).status);
  });

  it('keeps candidates out of each other\'s resumes', async () => {
    const owner = await candidate('resume-owner');
    const other = await candidate('resume-other');
    const resumeId = await resume(owner);
    expect((await cand(other).get(careers(`/me/resumes/${resumeId}/file`))).status).toBe(404);
    expect((await cand(other).delete(careers(`/me/resumes/${resumeId}`))).status).toBe(404);
    const jobId = await job('E2E Resume theft role');
    expect((await apply(other, jobId, { resumeId })).status).toBe(422);
  });
});
