import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type TestUser } from './harness.js';

let h: Harness;
let agent: TestUser;

const svc = (rest: string) => `/api/v1/workspaces/${h.workspaceId}/service${rest}`;

beforeAll(async () => {
  h = await createHarness();
  agent = await h.seedUser({ label: 'svc-channels', roles: ['support'], memberships: [{ workspaceId: h.workspaceId, role: 'member' }] });
});

afterAll(async () => {
  await h?.close();
});

describe('service channels', () => {
  it('turns inbound email into a ticket and threads a reply', async () => {
    const from = h.uniqueEmail('inbound');
    const created = await h.as(agent).post(svc('/channels/inbound'), {
      fromEmail: from,
      fromName: 'Pat',
      subject: 'Printer is down',
      text: 'The office printer stopped.',
      messageId: '<msg-1@example.com>',
    });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('created');
    expect(created.body.ticketNumber).toMatch(/^TKT-/);

    const reply = await h.as(agent).post(svc('/channels/inbound'), {
      fromEmail: from,
      subject: `Re: [${created.body.ticketNumber}] Printer is down`,
      text: 'It is still down.',
      messageId: '<msg-2@example.com>',
      inReplyTo: '<msg-1@example.com>',
    });
    expect(reply.status).toBe(201);
    expect(reply.body.status).toBe('replied');
    expect(reply.body.ticketId).toBe(created.body.ticketId);

    const ticket = await h.as(agent).get(svc(`/tickets/${created.body.ticketId}`));
    expect(ticket.status).toBe(200);
    expect(ticket.body.channel).toBe('email');
    expect(ticket.body.events.some((event: { body: string | null }) => event.body === 'It is still down.')).toBe(true);
  });

  it('accepts a forwarded email with the inbound secret', async () => {
    const saved = await h.as(agent).put(svc('/channels'), {
      supportAddress: 'support-channels@example.com',
      inboundEnabled: true,
    });
    expect(saved.status).toBe(200);
    const rotated = await h.as(agent).post(svc('/channels/inbound-secret'), {});
    expect(rotated.status).toBe(200);

    const denied = await h.anon.post('/api/v1/public/service/inbound', {
      toAddress: 'support-channels@example.com',
      fromEmail: h.uniqueEmail('fwd'),
      subject: 'Need help',
      text: 'Please call me back.',
    });
    expect(denied.status).toBe(401);

    const accepted = await h.anon.post(
      '/api/v1/public/service/inbound',
      {
        toAddress: 'support-channels@example.com',
        fromEmail: h.uniqueEmail('fwd-ok'),
        subject: 'Need help',
        text: 'Please call me back.',
        messageId: '<fwd-1@example.com>',
      },
      { 'x-inbound-secret': rotated.body.secret },
    );
    expect(accepted.status).toBe(201);
    expect(accepted.body.status).toBe('created');
  });

  it('runs a chat from the widget through an agent reply', async () => {
    expect((await h.anon.get(`/api/v1/public/chat/${h.workspaceId}`)).status).toBe(404);
    expect((await h.as(agent).put(svc('/chat/settings'), { chatEnabled: true, chatGreeting: 'Hello from support' })).status).toBe(200);

    const home = await h.anon.get(`/api/v1/public/chat/${h.workspaceId}`);
    expect(home.status).toBe(200);
    expect(home.body.greeting).toBe('Hello from support');

    const started = await h.anon.post(`/api/v1/public/chat/${h.workspaceId}`, {
      name: 'Visitor',
      email: h.uniqueEmail('chat'),
      message: 'Can someone help?',
    });
    expect(started.status).toBe(201);

    const desk = await h.as(agent).get(svc('/chat'));
    const session = desk.body.items.find((item: { visitorName: string }) => item.visitorName === 'Visitor');
    expect(session).toBeTruthy();

    const answered = await h.as(agent).post(svc(`/chat/${session.id}/replies`), { message: 'Yes, I am here.' });
    expect(answered.status).toBe(200);

    const visitor = await h.anon.get(`/api/v1/public/chat/${h.workspaceId}/${started.body.token}`);
    expect(visitor.status).toBe(200);
    expect(visitor.body.messages.some((row: { body: string }) => row.body === 'Yes, I am here.')).toBe(true);

    const opened = await h.as(agent).post(svc(`/chat/${session.id}/ticket`), {});
    expect(opened.status).toBe(201);
    expect(opened.body.ticketNumber).toMatch(/^TKT-/);
  });

  it('emails a satisfaction survey when a ticket is resolved and records the score', async () => {
    const email = h.uniqueEmail('csat');
    const ticket = await h.as(agent).post(svc('/tickets'), {
      subject: 'Resolved for survey',
      requesterEmail: email,
      requesterName: 'Casey',
      channel: 'email',
    });
    expect(ticket.status).toBe(201);

    const resolved = await h.as(agent).post(svc(`/tickets/${ticket.body.id}/status`), { status: 'resolved' });
    expect(resolved.status).toBe(200);

    const mail = h.mails.find((item) => item.to === email && item.subject.includes(ticket.body.number));
    expect(mail).toBeTruthy();
    const link = mail!.text.match(/\/csat\/(\S+)/);
    expect(link).toBeTruthy();

    const view = await h.anon.get(`/api/v1/public/csat/${link![1]}`);
    expect(view.status).toBe(200);
    expect(view.body.responded).toBe(false);

    const rated = await h.anon.post(`/api/v1/public/csat/${link![1]}`, { score: 5, comment: 'Fast help' });
    expect(rated.status).toBe(200);

    const detail = await h.as(agent).get(svc(`/tickets/${ticket.body.id}`));
    expect(detail.body.satisfaction).toBe(5);

    const desk = await h.as(agent).get(svc('/csat'));
    expect(desk.body.items.some((item: { ticketId: string; score: number | null }) => item.ticketId === ticket.body.id && item.score === 5)).toBe(true);
  });
});
