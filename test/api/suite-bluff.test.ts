import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'wrk'), ($1, 'svc'), ($1, 'fin'), ($1, 'peo'), ($1, 'ins') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite bluff', () => {
  it('runs test automation, patches, cloud cost, digital risk, SaaS inventory, SSL certificates, vulnerabilities, data quality, and sample data', async () => {
    const run = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/test-automation`, {
      suite: 'Checkout smoke',
      target: 'staging',
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const ran = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/test-automation/${run.body.id}/run`);
    expect(ran.status, JSON.stringify(ran.body)).toBe(200);
    expect(ran.body.status).toBe('ran');

    const patch = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/patches`, {
      asset: 'Till 2',
      patch: 'KB-441',
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(201);
    const applied = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/patches/${patch.body.id}/apply`);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.status).toBe('applied');

    const cost = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/cloud-cost`, {
      provider: 'Compute',
      amount: '18400',
    });
    expect(cost.status, JSON.stringify(cost.body)).toBe(201);
    const reviewed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/cloud-cost/${cost.body.id}/review`);
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
    expect(reviewed.body.status).toBe('reviewed');

    const risk = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/digital-risk`, {
      subject: 'oak.example',
      score: '72',
    });
    expect(risk.status, JSON.stringify(risk.body)).toBe(201);
    const assessed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/digital-risk/${risk.body.id}/assess`);
    expect(assessed.status, JSON.stringify(assessed.body)).toBe(200);
    expect(assessed.body.status).toBe('assessed');

    const inventory = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/saas-inventory`, {
      app: 'Holqen Mail',
      seats: '40',
    });
    expect(inventory.status, JSON.stringify(inventory.body)).toBe(201);
    const cataloged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/saas-inventory/${inventory.body.id}/catalog`);
    expect(cataloged.status, JSON.stringify(cataloged.body)).toBe(200);
    expect(cataloged.body.status).toBe('cataloged');

    const certificate = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/ssl-certificates`, {
      domain: 'oak.example',
      expiry: '2027-12-01',
    });
    expect(certificate.status, JSON.stringify(certificate.body)).toBe(201);
    const issued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/ssl-certificates/${certificate.body.id}/issue`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.body.status).toBe('issued');

    const finding = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/vulnerabilities`, {
      asset: 'Till 2',
      finding: 'Open admin port',
    });
    expect(finding.status, JSON.stringify(finding.body)).toBe(201);
    const triaged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/vulnerabilities/${finding.body.id}/triage`);
    expect(triaged.status, JSON.stringify(triaged.body)).toBe(200);
    expect(triaged.body.status).toBe('triaged');

    const quality = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/data-quality`, {
      dataset: 'Orders',
      rule: 'Required customer',
    });
    expect(quality.status, JSON.stringify(quality.body)).toBe(201);
    const checked = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/data-quality/${quality.body.id}/check`);
    expect(checked.status, JSON.stringify(checked.body)).toBe(200);
    expect(checked.body.status).toBe('checked');

    const sample = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/sample-data`, {
      dataset: 'Orders',
      volume: '200 rows',
    });
    expect(sample.status, JSON.stringify(sample.body)).toBe(201);
    const generated = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/insights/sample-data/${sample.body.id}/generate`);
    expect(generated.status, JSON.stringify(generated.body)).toBe(200);
    expect(generated.body.status).toBe('generated');
  });
});
