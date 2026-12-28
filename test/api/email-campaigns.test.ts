import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

let h: Harness;

const crm = (path: string) => `/api/v1/workspaces/${h.workspaceId}/crm${path}`;

async function contact(firstName: string, email: string, extra: Record<string, unknown> = {}) {
  const created = await h.as(h.admin).post(crm('/contacts'), {
    firstName,
    lastName: 'Mail',
    email,
    emailOptIn: true,
    ...extra,
  });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

beforeAll(async () => {
  h = await createHarness();
  await h.db.query(
    `INSERT INTO core_workspace_products (workspace_id, product_key) VALUES ($1, 'crm') ON CONFLICT DO NOTHING`,
    [h.workspaceId],
  );
});

afterAll(async () => {
  await h?.close();
});

describe('email campaigns', () => {
  it('sends a campaign, skips opted-out contacts, and unsubscribe stops later mail', async () => {
    const okEmail = h.uniqueEmail('camp-ok');
    const skipEmail = h.uniqueEmail('camp-skip');
    const okId = await contact('Ada', okEmail);
    const skipId = await contact('Noel', skipEmail, { doNotEmail: true, emailOptIn: false });

    const list = await h.as(h.admin).post(crm('/contacts/segments'), {
      name: 'Launch list',
      kind: 'static',
      contactIds: [okId, skipId],
    });
    expect(list.status).toBe(201);

    const campaign = await h.as(h.admin).post(crm('/email-campaigns'), {
      name: 'Launch',
      subject: 'Hello {{firstName}}',
      body: 'Welcome {{firstName}} from {{company}}',
      listId: list.body.id,
      fromName: 'Holqen',
    });
    expect(campaign.status).toBe(201);

    const before = h.mails.length;
    const sent = await h.as(h.admin).post(crm(`/email-campaigns/${campaign.body.id}/send`), {});
    expect(sent.status).toBe(200);
    expect(sent.body.status).toBe('sent');
    expect(sent.body.sentCount).toBe(1);
    expect(sent.body.skippedCount).toBe(1);

    const delivered = h.mails.slice(before).filter((mail) => mail.to === okEmail);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.subject).toBe('Hello Ada');
    expect(delivered[0]?.text).toContain('Welcome Ada');
    expect(delivered[0]?.text).toContain('/unsubscribe/');
    expect(h.mails.slice(before).some((mail) => mail.to === skipEmail)).toBe(false);

    const link = delivered[0]?.text?.split('/unsubscribe/')[1]?.trim();
    expect(link).toBeTruthy();
    const view = await h.anon.get(`/api/v1/public/marketing/unsubscribe/${link}`);
    expect(view.status).toBe(200);
    expect(view.body.unsubscribed).toBe(false);

    const confirmed = await h.anon.post(`/api/v1/public/marketing/unsubscribe/${link}`, {});
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.unsubscribed).toBe(true);

    const again = await h.as(h.admin).post(crm('/email-campaigns'), {
      name: 'Follow up',
      subject: 'Still here {{firstName}}',
      body: 'Second note',
      listId: list.body.id,
    });
    const second = await h.as(h.admin).post(crm(`/email-campaigns/${again.body.id}/send`), {});
    expect(second.status).toBe(200);
    expect(second.body.sentCount).toBe(0);
    expect(h.mails.filter((mail) => mail.to === okEmail && mail.subject.startsWith('Still here'))).toHaveLength(0);
  });

  it('holds a scheduled campaign until dispatch after the send time', async () => {
    const email = h.uniqueEmail('sched');
    const contactId = await contact('Sam', email);
    const list = await h.as(h.admin).post(crm('/contacts/segments'), {
      name: 'Scheduled list',
      kind: 'static',
      contactIds: [contactId],
    });
    const campaign = await h.as(h.admin).post(crm('/email-campaigns'), {
      name: 'Later',
      subject: 'Scheduled hello',
      body: 'See you soon',
      listId: list.body.id,
    });
    const when = new Date(Date.now() + 60_000).toISOString();
    const scheduled = await h.as(h.admin).post(crm(`/email-campaigns/${campaign.body.id}/schedule`), { scheduledAt: when });
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.status).toBe('scheduled');

    const early = await h.as(h.admin).post(crm('/marketing/dispatch'), {});
    expect(early.status).toBe(200);
    expect(h.mails.some((mail) => mail.to === email && mail.subject === 'Scheduled hello')).toBe(false);

    await h.db.query(`UPDATE crm_email_campaigns SET scheduled_at = now() - interval '1 minute' WHERE id = $1`, [campaign.body.id]);
    const due = await h.as(h.admin).post(crm('/marketing/dispatch'), {});
    expect(due.status).toBe(200);
    expect(h.mails.some((mail) => mail.to === email && mail.subject === 'Scheduled hello')).toBe(true);
    const done = await h.as(h.admin).get(crm(`/email-campaigns/${campaign.body.id}`));
    expect(done.body.status).toBe('sent');
  });
});
