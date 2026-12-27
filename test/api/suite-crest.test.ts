import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'sls'), ($1, 'svc'), ($1, 'pos'), ($1, 'shp'), ($1, 'scm'), ($1, 'mfg'), ($1, 'fin') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite crest', () => {
  it('runs testimonials, freight claims, callbacks, till comps, product questions, discrepancies, first-article inspections, and bank fees', async () => {
    const testimonial = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/testimonials`, {
      account: 'Northwind',
      quote: 'Close now takes a day',
    });
    expect(testimonial.status, JSON.stringify(testimonial.body)).toBe(201);
    const published = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/testimonials/${testimonial.body.id}/publish`);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const claim = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/claims`, {
      shipment: 'SH-19',
      carrier: 'Coastal Freight',
    });
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    const filed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/sales/claims/${claim.body.id}/file`);
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    expect(filed.body.status).toBe('filed');

    const callback = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/callbacks`, {
      ticket: 'TKT-25',
      contact: 'Priya Shah',
    });
    expect(callback.status, JSON.stringify(callback.body)).toBe(201);
    const scheduled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/service/callbacks/${callback.body.id}/schedule`);
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
    expect(scheduled.body.status).toBe('scheduled');

    const comp = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/comps`, {
      register: 'Till 2',
      receipt: 'R-443',
    });
    expect(comp.status, JSON.stringify(comp.body)).toBe(201);
    const comped = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/pos/comps/${comp.body.id}/comp`);
    expect(comped.status, JSON.stringify(comped.body)).toBe(200);
    expect(comped.body.status).toBe('comped');

    const question = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/questions`, {
      product: 'Oak shelf',
      question: 'Is this wall-mounted',
    });
    expect(question.status, JSON.stringify(question.body)).toBe(201);
    const answered = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/store/questions/${question.body.id}/answer`);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.status).toBe('answered');

    const discrepancy = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/discrepancies`, {
      receipt: 'GRN-23',
      variance: 'Short two cartons',
    });
    expect(discrepancy.status, JSON.stringify(discrepancy.body)).toBe(201);
    const logged = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/supply/discrepancies/${discrepancy.body.id}/log`);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    expect(logged.body.status).toBe('logged');

    const fai = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/fai`, {
      job: 'JOB-22',
      finding: 'First piece in spec',
    });
    expect(fai.status, JSON.stringify(fai.body)).toBe(201);
    const approved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/manufacturing/fai/${fai.body.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('approved');

    const fee = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/fees`, {
      account: 'HDFC current',
      amount: '120',
    });
    expect(fee.status, JSON.stringify(fee.body)).toBe(201);
    const posted = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/fees/${fee.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.status).toBe('posted');
  });
});
