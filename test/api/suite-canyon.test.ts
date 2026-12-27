import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm'), ($1, 'wrk'), ($1, 'peo'), ($1, 'fin') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('suite canyon', () => {
  it('runs domain registrations, formulas, messaging, connections, secure coding, academic courses, formation, and mail archive', async () => {
    const registration = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/domain-registrations`, {
      domain: 'oak.example',
      registrar: 'Northwind DNS',
    });
    expect(registration.status, JSON.stringify(registration.body)).toBe(201);
    const registered = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/domain-registrations/${registration.body.id}/register`);
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    expect(registered.body.status).toBe('registered');

    const formula = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/formulas`, {
      compound: 'Caffeine',
      structure: 'C8H10N4O2',
    });
    expect(formula.status, JSON.stringify(formula.body)).toBe(201);
    const saved = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/formulas/${formula.body.id}/save`);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.status).toBe('saved');

    const message = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/messaging`, {
      channel: 'WhatsApp',
      recipient: 'Priya Shah',
    });
    expect(message.status, JSON.stringify(message.body)).toBe(201);
    const queued = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/messaging/${message.body.id}/queue`);
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    expect(queued.body.status).toBe('queued');

    const connection = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/connections`, {
      contact: 'Priya Shah',
      company: 'Northwind',
    });
    expect(connection.status, JSON.stringify(connection.body)).toBe(201);
    const connected = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/crm/connections/${connection.body.id}/connect`);
    expect(connected.status, JSON.stringify(connected.body)).toBe(200);
    expect(connected.body.status).toBe('connected');

    const coding = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/secure-coding`, {
      course: 'OWASP top 10',
      audience: 'Engineering',
    });
    expect(coding.status, JSON.stringify(coding.body)).toBe(201);
    const assigned = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/secure-coding/${coding.body.id}/assign`);
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    expect(assigned.body.status).toBe('assigned');

    const academic = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/academic`, {
      course: 'Intro biology',
      cohort: 'Fall 2026',
    });
    expect(academic.status, JSON.stringify(academic.body)).toBe(201);
    const enrolled = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/people/academic/${academic.body.id}/enroll`);
    expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
    expect(enrolled.body.status).toBe('enrolled');

    const formation = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/formation`, {
      entity: 'Oak mill Pvt Ltd',
      jurisdiction: 'Karnataka',
    });
    expect(formation.status, JSON.stringify(formation.body)).toBe(201);
    expect(formation.body.entity).toBe('Oak mill Pvt Ltd');
    const filed = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/finance/formation/${formation.body.id}/file`);
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    expect(filed.body.status).toBe('filed');

    const archive = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/mail-archive`, {
      mailbox: 'support@holqen.com',
      retention: '7 years',
    });
    expect(archive.status, JSON.stringify(archive.body)).toBe(201);
    const archived = await h.as(h.admin).post(`/api/v1/workspaces/${h.workspaceId}/work/mail-archive/${archive.body.id}/archive`);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body.status).toBe('archived');
  });
});
