import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { LinkSigner } from '../recruit/programs/link-signer.js';
import type { Actor } from '../types/actor.js';

const UNSUB_PURPOSE = 'crm-marketing-unsub';
const SEND_BATCH = 100;

export const emailCampaignBody = z.object({
  name: z.string().trim().min(1).max(160),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20000),
  fromName: z.string().trim().max(120).optional().nullable(),
  listId: z.string().uuid(),
});
export const emailCampaignPatch = emailCampaignBody.partial();
export const scheduleBody = z.object({
  scheduledAt: z.string().datetime({ offset: true }),
});
export const journeyBody = z.object({
  name: z.string().trim().min(1).max(160),
  steps: z
    .array(
      z.object({
        delayDays: z.number().int().min(0).max(365).default(0),
        subject: z.string().trim().min(1).max(200),
        body: z.string().trim().min(1).max(20000),
        fromName: z.string().trim().max(120).optional().nullable(),
        branchContains: z.string().trim().max(120).optional().nullable(),
      }),
    )
    .min(1)
    .max(20),
});
export const journeyPatch = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  steps: journeyBody.shape.steps.optional(),
});
export const enrollBody = z.object({ listId: z.string().uuid() });
export const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  status: z.string().trim().max(40).optional(),
});
export const unsubToken = z.string().trim().min(10).max(200);

type ContactMail = {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  doNotEmail: boolean;
  emailOptIn: boolean;
  companyName: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
};

type ListFilter = {
  lifecycle?: string;
  leadSource?: string;
  department?: string;
  countryCode?: string;
  tag?: string;
  minScore?: number;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fill(template: string, contact: ContactMail, html: boolean): string {
  const values: Record<string, string> = {
    firstName: contact.firstName,
    lastName: contact.lastName,
    email: contact.email ?? '',
    company: contact.companyName ?? '',
  };
  return template.replace(/\{\{\s*(firstName|lastName|email|company)\s*\}\}/g, (_m, key: string) => {
    const raw = values[key] ?? '';
    return html ? escapeHtml(raw) : raw;
  });
}

function skipReason(contact: ContactMail | null): string | null {
  if (!contact || contact.deletedAt || contact.archivedAt) return 'missing';
  if (!contact.email) return 'no_email';
  if (contact.doNotEmail || !contact.emailOptIn) return 'opted_out';
  return null;
}

/**
 * Email campaigns and multi-step journeys. Sends go through the workspace mailer,
 * skip contacts who opted out, and every message carries a signed unsubscribe link.
 */
export class CrmMarketingService {
  private readonly signer: LinkSigner;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly mailer: Mailer,
    private readonly frontendUrl: string,
    secret: string,
  ) {
    this.signer = new LinkSigner(secret);
  }

  async listCampaigns(actor: Actor, workspaceId: string, query: z.output<typeof listQuery>) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const params: unknown[] = [workspaceId];
      let where = `c.workspace_id = $1 AND c.deleted_at IS NULL`;
      if (query.status) {
        params.push(query.status);
        where += ` AND c.status = $${params.length}`;
      }
      const total = await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM crm_email_campaigns c WHERE ${where}`, params);
      params.push(query.pageSize, (query.page - 1) * query.pageSize);
      const items = await tx.query(
        `SELECT ${CAMPAIGN_COLS}
           FROM crm_email_campaigns c
           LEFT JOIN crm_contact_lists l ON l.id = c.list_id
          WHERE ${where}
          ORDER BY c.updated_at DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return { items, total: Number(total[0]?.n ?? 0), page: query.page, pageSize: query.pageSize };
    });
  }

  async getCampaign(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.campaign(tx, workspaceId, id);
    });
  }

  async createCampaign(actor: Actor, workspaceId: string, body: z.output<typeof emailCampaignBody>) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.requireList(tx, workspaceId, body.listId);
      await tx.query(
        `INSERT INTO crm_email_campaigns (id, workspace_id, name, subject, body, from_name, list_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, body.name, body.subject, body.body, body.fromName ?? null, body.listId, actor.userId],
      );
    });
    return this.getCampaign(actor, workspaceId, id);
  }

  async updateCampaign(actor: Actor, workspaceId: string, id: string, body: z.output<typeof emailCampaignPatch>) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const current = await this.campaign(tx, workspaceId, id);
      if (current.status !== 'draft' && current.status !== 'scheduled' && current.status !== 'paused') {
        throw new ConflictError('CAMPAIGN_LOCKED', 'Only draft, scheduled, or paused campaigns can be edited');
      }
      if (body.listId) await this.requireList(tx, workspaceId, body.listId);
      await tx.query(
        `UPDATE crm_email_campaigns SET
            name = COALESCE($3, name),
            subject = COALESCE($4, subject),
            body = COALESCE($5, body),
            from_name = CASE WHEN $6::boolean THEN $7 ELSE from_name END,
            list_id = COALESCE($8, list_id),
            updated_at = now()
          WHERE workspace_id = $1 AND id = $2`,
        [
          workspaceId,
          id,
          body.name ?? null,
          body.subject ?? null,
          body.body ?? null,
          body.fromName !== undefined,
          body.fromName ?? null,
          body.listId ?? null,
        ],
      );
    });
    return this.getCampaign(actor, workspaceId, id);
  }

  async scheduleCampaign(actor: Actor, workspaceId: string, id: string, scheduledAt: string) {
    const when = new Date(scheduledAt);
    if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) {
      throw new DomainError('SCHEDULE_IN_PAST', 'Pick a send time in the future');
    }
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const current = await this.campaign(tx, workspaceId, id);
      if (current.status !== 'draft' && current.status !== 'scheduled' && current.status !== 'paused') {
        throw new ConflictError('CAMPAIGN_LOCKED', 'This campaign can no longer be scheduled');
      }
      await tx.query(
        `UPDATE crm_email_campaigns SET status = 'scheduled', scheduled_at = $3, updated_at = now()
          WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id, when.toISOString()],
      );
    });
    return this.getCampaign(actor, workspaceId, id);
  }

  async sendCampaign(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.beginCampaign(tx, workspaceId, id);
    });
    await this.flushCampaign(id);
    return this.getCampaign(actor, workspaceId, id);
  }

  async pauseCampaign(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const current = await this.campaign(tx, workspaceId, id);
      if (current.status !== 'sending' && current.status !== 'scheduled') {
        throw new ConflictError('CAMPAIGN_NOT_RUNNING', 'Only a scheduled or sending campaign can be paused');
      }
      await tx.query(
        `UPDATE crm_email_campaigns SET status = 'paused', updated_at = now() WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id],
      );
    });
    return this.getCampaign(actor, workspaceId, id);
  }

  async resumeCampaign(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const current = await this.campaign(tx, workspaceId, id);
      if (current.status !== 'paused') throw new ConflictError('CAMPAIGN_NOT_PAUSED', 'This campaign is not paused');
      const queued = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM crm_email_campaign_recipients WHERE campaign_id = $1 AND status = 'queued'`,
        [id],
      );
      if (Number(queued[0]?.n ?? 0) > 0) {
        await tx.query(`UPDATE crm_email_campaigns SET status = 'sending', updated_at = now() WHERE id = $1`, [id]);
      } else if (current.scheduledAt && new Date(current.scheduledAt).getTime() > Date.now()) {
        await tx.query(`UPDATE crm_email_campaigns SET status = 'scheduled', updated_at = now() WHERE id = $1`, [id]);
      } else {
        await this.beginCampaign(tx, workspaceId, id);
      }
    });
    await this.flushCampaign(id);
    return this.getCampaign(actor, workspaceId, id);
  }

  async listRecipients(actor: Actor, workspaceId: string, id: string, query: z.output<typeof listQuery>) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.campaign(tx, workspaceId, id);
      const total = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM crm_email_campaign_recipients WHERE workspace_id = $1 AND campaign_id = $2`,
        [workspaceId, id],
      );
      const items = await tx.query(
        `SELECT r.id, r.contact_id AS "contactId", r.email, r.status, r.skip_reason AS "skipReason", r.error,
                r.sent_at AS "sentAt", c.first_name AS "firstName", c.last_name AS "lastName"
           FROM crm_email_campaign_recipients r
           JOIN crm_contacts c ON c.id = r.contact_id
          WHERE r.workspace_id = $1 AND r.campaign_id = $2
          ORDER BY r.created_at
          LIMIT $3 OFFSET $4`,
        [workspaceId, id, query.pageSize, (query.page - 1) * query.pageSize],
      );
      return { items, total: Number(total[0]?.n ?? 0), page: query.page, pageSize: query.pageSize };
    });
  }

  async listJourneys(actor: Actor, workspaceId: string, query: z.output<typeof listQuery>) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const params: unknown[] = [workspaceId];
      let where = `j.workspace_id = $1 AND j.deleted_at IS NULL`;
      if (query.status) {
        params.push(query.status);
        where += ` AND j.status = $${params.length}`;
      }
      const total = await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM crm_journeys j WHERE ${where}`, params);
      params.push(query.pageSize, (query.page - 1) * query.pageSize);
      const items = await tx.query(
        `SELECT ${JOURNEY_COLS}
           FROM crm_journeys j
          WHERE ${where}
          ORDER BY j.updated_at DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return { items, total: Number(total[0]?.n ?? 0), page: query.page, pageSize: query.pageSize };
    });
  }

  async getJourney(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.journey(tx, workspaceId, id);
    });
  }

  async createJourney(actor: Actor, workspaceId: string, body: z.output<typeof journeyBody>) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await tx.query(
        `INSERT INTO crm_journeys (id, workspace_id, name, created_by) VALUES ($1,$2,$3,$4)`,
        [id, workspaceId, body.name, actor.userId],
      );
      await this.replaceSteps(tx, workspaceId, id, body.steps);
    });
    return this.getJourney(actor, workspaceId, id);
  }

  async updateJourney(actor: Actor, workspaceId: string, id: string, body: z.output<typeof journeyPatch>) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const current = await this.journey(tx, workspaceId, id);
      if (current.status === 'archived') throw new ConflictError('JOURNEY_ARCHIVED', 'Archived journeys cannot be edited');
      if (body.steps && current.status !== 'draft' && current.status !== 'paused') {
        throw new ConflictError('JOURNEY_LOCKED', 'Pause the journey before changing its steps');
      }
      if (body.name) {
        await tx.query(`UPDATE crm_journeys SET name = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
          workspaceId,
          id,
          body.name,
        ]);
      }
      if (body.steps) await this.replaceSteps(tx, workspaceId, id, body.steps);
    });
    return this.getJourney(actor, workspaceId, id);
  }

  async setJourneyStatus(actor: Actor, workspaceId: string, id: string, status: 'active' | 'paused' | 'archived') {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const current = await this.journey(tx, workspaceId, id);
      if (status === 'active' && current.steps.length === 0) {
        throw new DomainError('JOURNEY_EMPTY', 'Add at least one email step before activating');
      }
      if (current.status === 'archived') throw new ConflictError('JOURNEY_ARCHIVED', 'This journey is archived');
      await tx.query(`UPDATE crm_journeys SET status = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
        workspaceId,
        id,
        status,
      ]);
      if (status !== 'active') {
        await tx.query(
          `UPDATE crm_journey_enrollments SET status = 'exited', updated_at = now()
            WHERE journey_id = $1 AND status = 'active' AND $2 = 'archived'`,
          [id, status],
        );
      }
    });
    if (status === 'active') await this.flushJourneys();
    return this.getJourney(actor, workspaceId, id);
  }

  async enrollJourney(actor: Actor, workspaceId: string, id: string, listId: string) {
    let added = 0;
    let skipped = 0;
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const journey = await this.journey(tx, workspaceId, id);
      if (journey.status !== 'active') throw new ConflictError('JOURNEY_INACTIVE', 'Activate the journey before enrolling contacts');
      const first = journey.steps[0];
      if (!first) throw new DomainError('JOURNEY_EMPTY', 'This journey has no steps');
      const contacts = await this.audience(tx, workspaceId, listId);
      for (const contact of contacts) {
        const reason = skipReason(contact);
        if (reason) {
          skipped += 1;
          continue;
        }
        const existing = await tx.query<{ status: string }>(
          `SELECT status FROM crm_journey_enrollments WHERE journey_id = $1 AND contact_id = $2`,
          [id, contact.id],
        );
        if (existing[0]?.status === 'active' || existing[0]?.status === 'completed') {
          skipped += 1;
          continue;
        }
        const next = new Date(Date.now() + first.delayDays * 86_400_000).toISOString();
        if (existing[0]) {
          await tx.query(
            `UPDATE crm_journey_enrollments
                SET status = 'active', step_index = 0, next_send_at = $3, enrolled_at = now(), updated_at = now()
              WHERE journey_id = $1 AND contact_id = $2`,
            [id, contact.id, next],
          );
        } else {
          await tx.query(
            `INSERT INTO crm_journey_enrollments (id, workspace_id, journey_id, contact_id, next_send_at)
             VALUES ($1,$2,$3,$4,$5)`,
            [randomUUID(), workspaceId, id, contact.id, next],
          );
        }
        added += 1;
      }
    });
    await this.flushJourneys();
    return { added, skipped, journey: await this.getJourney(actor, workspaceId, id) };
  }

  async listEnrollments(actor: Actor, workspaceId: string, id: string, query: z.output<typeof listQuery>) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.journey(tx, workspaceId, id);
      const total = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM crm_journey_enrollments WHERE workspace_id = $1 AND journey_id = $2`,
        [workspaceId, id],
      );
      const items = await tx.query(
        `SELECT e.id, e.contact_id AS "contactId", e.status, e.step_index AS "stepIndex", e.next_send_at AS "nextSendAt",
                e.enrolled_at AS "enrolledAt", c.first_name AS "firstName", c.last_name AS "lastName", c.email
           FROM crm_journey_enrollments e
           JOIN crm_contacts c ON c.id = e.contact_id
          WHERE e.workspace_id = $1 AND e.journey_id = $2
          ORDER BY e.enrolled_at DESC
          LIMIT $3 OFFSET $4`,
        [workspaceId, id, query.pageSize, (query.page - 1) * query.pageSize],
      );
      return { items, total: Number(total[0]?.n ?? 0), page: query.page, pageSize: query.pageSize };
    });
  }

  /** Sends due campaign mail and journey steps. Safe to call from the scheduler and from tests via dispatch. */
  async tick(): Promise<{ campaigns: number; journeys: number }> {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string }>(
        `SELECT id FROM crm_email_campaigns
          WHERE deleted_at IS NULL AND (
            (status = 'scheduled' AND scheduled_at <= now())
            OR status = 'sending'
          )
          LIMIT 20`,
      ),
    );
    for (const row of due) {
      await this.sql.run(async (tx) => {
        const current = await tx.query<{ status: string; workspaceId: string }>(
          `SELECT status, workspace_id AS "workspaceId" FROM crm_email_campaigns WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [row.id],
        );
        const campaign = current[0];
        if (!campaign) return;
        if (campaign.status === 'scheduled') await this.beginCampaign(tx, campaign.workspaceId, row.id);
      });
      await this.flushCampaign(row.id);
    }
    const journeys = await this.flushJourneys();
    return { campaigns: due.length, journeys };
  }

  async dispatch(actor: Actor, workspaceId: string) {
    await this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
    });
    return this.tick();
  }

  async publicUnsubscribe(token: string) {
    const contact = await this.contactForToken(token);
    return {
      firstName: contact.firstName,
      email: maskEmail(contact.email),
      unsubscribed: contact.doNotEmail || !contact.emailOptIn,
    };
  }

  async confirmUnsubscribe(token: string) {
    const contactId = this.signer.verify(UNSUB_PURPOSE, token);
    if (!contactId) throw new NotFoundError('Unsubscribe link');
    await this.sql.run(async (tx) => {
      const rows = await tx.query<{ id: string; doNotEmail: boolean; emailOptIn: boolean }>(
        `SELECT id, do_not_email AS "doNotEmail", email_opt_in AS "emailOptIn"
           FROM crm_contacts WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [contactId],
      );
      const contact = rows[0];
      if (!contact) throw new NotFoundError('Unsubscribe link');
      if (!contact.doNotEmail || contact.emailOptIn) {
        await tx.query(
          `UPDATE crm_contacts SET do_not_email = true, email_opt_in = false, updated_at = now() WHERE id = $1`,
          [contactId],
        );
        await tx.query(
          `INSERT INTO crm_contact_consents (id, contact_id, channel, purpose, consent_status, recorded_by, withdrawn_at)
           VALUES ($1,$2,'email','marketing','withdrawn',NULL,now())`,
          [randomUUID(), contactId],
        );
      }
      await tx.query(
        `UPDATE crm_email_campaign_recipients SET status = 'unsubscribed', skip_reason = 'opted_out', updated_at = now()
          WHERE contact_id = $1 AND status IN ('queued','sending')`,
        [contactId],
      );
      await tx.query(
        `UPDATE crm_journey_enrollments SET status = 'unsubscribed', next_send_at = NULL, updated_at = now()
          WHERE contact_id = $1 AND status = 'active'`,
        [contactId],
      );
    });
    return this.publicUnsubscribe(this.signer.sign(UNSUB_PURPOSE, contactId));
  }

  private async beginCampaign(tx: SqlExecutor, workspaceId: string, id: string) {
    const current = await this.campaign(tx, workspaceId, id);
    if (current.status === 'sent' || current.status === 'cancelled') {
      throw new ConflictError('CAMPAIGN_DONE', 'This campaign has already finished');
    }
    if (current.status === 'sending') return;
    const contacts = await this.audience(tx, workspaceId, current.listId);
    if (contacts.length === 0) throw new DomainError('AUDIENCE_EMPTY', 'This list has no contacts to email');
    for (const contact of contacts) {
      const reason = skipReason(contact);
      await tx.query(
        `INSERT INTO crm_email_campaign_recipients (id, workspace_id, campaign_id, contact_id, email, status, skip_reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (campaign_id, contact_id) DO NOTHING`,
        [
          randomUUID(),
          workspaceId,
          id,
          contact.id,
          contact.email ?? '',
          reason ? 'skipped' : 'queued',
          reason,
        ],
      );
    }
    await tx.query(
      `UPDATE crm_email_campaigns SET status = 'sending', scheduled_at = COALESCE(scheduled_at, now()), updated_at = now()
        WHERE id = $1`,
      [id],
    );
    await this.refreshCounts(tx, id);
  }

  private async flushCampaign(campaignId: string) {
    for (;;) {
      const claimed = await this.sql.run(async (tx) => {
        const campaign = await tx.query<{ status: string; subject: string; body: string; fromName: string | null }>(
          `SELECT status, subject, body, from_name AS "fromName" FROM crm_email_campaigns WHERE id = $1`,
          [campaignId],
        );
        if (campaign[0]?.status !== 'sending') return [];
        return tx.query<{ id: string; contactId: string }>(
          `UPDATE crm_email_campaign_recipients
              SET status = 'sending', attempts = attempts + 1, updated_at = now()
            WHERE id IN (
              SELECT id FROM crm_email_campaign_recipients
               WHERE campaign_id = $1 AND status = 'queued'
               ORDER BY created_at
               LIMIT $2
               FOR UPDATE SKIP LOCKED
            )
            RETURNING id, contact_id AS "contactId"`,
          [campaignId, SEND_BATCH],
        );
      });
      if (claimed.length === 0) break;
      const meta = await this.sql.read((tx) =>
        tx.query<{ subject: string; body: string; fromName: string | null }>(
          `SELECT subject, body, from_name AS "fromName" FROM crm_email_campaigns WHERE id = $1`,
          [campaignId],
        ),
      );
      const mail = meta[0];
      if (!mail) break;
      for (const row of claimed) {
        await this.deliverRecipient(row.id, row.contactId, mail);
      }
    }
    await this.sql.run(async (tx) => {
      await this.refreshCounts(tx, campaignId);
      const left = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM crm_email_campaign_recipients
          WHERE campaign_id = $1 AND status IN ('queued','sending')`,
        [campaignId],
      );
      const status = await tx.query<{ status: string }>(`SELECT status FROM crm_email_campaigns WHERE id = $1`, [campaignId]);
      if (status[0]?.status === 'sending' && Number(left[0]?.n ?? 0) === 0) {
        await tx.query(
          `UPDATE crm_email_campaigns SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`,
          [campaignId],
        );
      }
    });
  }

  private async deliverRecipient(
    recipientId: string,
    contactId: string,
    mail: { subject: string; body: string; fromName: string | null },
  ) {
    const contact = await this.loadContact(contactId);
    const reason = skipReason(contact);
    if (reason || !contact) {
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE crm_email_campaign_recipients
              SET status = $2, skip_reason = $3, updated_at = now()
            WHERE id = $1 AND status = 'sending'`,
          [recipientId, reason === 'opted_out' ? 'unsubscribed' : 'skipped', reason ?? 'missing'],
        ),
      );
      return;
    }
    try {
      await this.mailer.send(this.message(contact, mail.subject, mail.body, mail.fromName));
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE crm_email_campaign_recipients SET status = 'sent', sent_at = now(), error = NULL, updated_at = now()
            WHERE id = $1 AND status = 'sending'`,
          [recipientId],
        ),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'Send failed';
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE crm_email_campaign_recipients
              SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'queued' END,
                  error = $2, updated_at = now()
            WHERE id = $1 AND status = 'sending'`,
          [recipientId, message],
        ),
      );
    }
  }

  private async flushJourneys(): Promise<number> {
    let sent = 0;
    for (;;) {
      const due = await this.sql.run((tx) =>
        tx.query<{
          id: string;
          workspaceId: string;
          journeyId: string;
          contactId: string;
          stepIndex: number;
        }>(
          `UPDATE crm_journey_enrollments
              SET next_send_at = now() + interval '10 minutes', updated_at = now()
            WHERE id IN (
              SELECT e.id
                FROM crm_journey_enrollments e
                JOIN crm_journeys j ON j.id = e.journey_id
               WHERE e.status = 'active' AND e.next_send_at <= now()
                 AND j.status = 'active' AND j.deleted_at IS NULL
               ORDER BY e.next_send_at
               LIMIT $1
               FOR UPDATE OF e SKIP LOCKED
            )
            RETURNING id, workspace_id AS "workspaceId", journey_id AS "journeyId",
                      contact_id AS "contactId", step_index AS "stepIndex"`,
          [SEND_BATCH],
        ),
      );
      if (due.length === 0) break;
      for (const enrollment of due) {
        const outcome = await this.deliverJourneyStep(enrollment);
        if (outcome) sent += 1;
      }
      if (due.length < SEND_BATCH) break;
    }
    return sent;
  }

  private async deliverJourneyStep(enrollment: {
    id: string;
    workspaceId: string;
    journeyId: string;
    contactId: string;
    stepIndex: number;
  }): Promise<boolean> {
    const step = await this.sql.read((tx) =>
      tx.query<{ id: string; subject: string; body: string; fromName: string | null; delayDays: number; branchContains: string | null }>(
        `SELECT id, subject, body, from_name AS "fromName", delay_days AS "delayDays", branch_contains AS "branchContains"
           FROM crm_journey_steps WHERE journey_id = $1 AND position = $2`,
        [enrollment.journeyId, enrollment.stepIndex],
      ),
    );
    const current = step[0];
    if (!current) {
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE crm_journey_enrollments SET status = 'completed', next_send_at = NULL, updated_at = now() WHERE id = $1 AND status = 'active'`,
          [enrollment.id],
        ),
      );
      return false;
    }
    const already = await this.sql.read((tx) =>
      tx.query<{ status: string }>(`SELECT status FROM crm_journey_sends WHERE enrollment_id = $1 AND step_id = $2`, [
        enrollment.id,
        current.id,
      ]),
    );
    if (already[0]?.status === 'sent' || already[0]?.status === 'skipped' || already[0]?.status === 'unsubscribed') {
      await this.advanceEnrollment(enrollment, current.id);
      return false;
    }
    if (already[0]?.status === 'failed') {
      await this.sql.run((tx) =>
        tx.query(`DELETE FROM crm_journey_sends WHERE enrollment_id = $1 AND step_id = $2 AND status = 'failed'`, [
          enrollment.id,
          current.id,
        ]),
      );
    }
    const contact = await this.loadContact(enrollment.contactId);
    const branch = current.branchContains?.trim().toLowerCase();
    if (branch && contact) {
      const haystack = `${contact.email ?? ''} ${contact.companyName ?? ''}`.toLowerCase();
      if (!haystack.includes(branch)) {
        await this.sql.run((tx) =>
          tx.query(
            `INSERT INTO crm_journey_sends (id, workspace_id, enrollment_id, step_id, contact_id, email, status)
             VALUES ($1,$2,$3,$4,$5,$6,'skipped')
             ON CONFLICT (enrollment_id, step_id) DO NOTHING`,
            [randomUUID(), enrollment.workspaceId, enrollment.id, current.id, enrollment.contactId, contact.email ?? ''],
          ),
        );
        await this.advanceEnrollment(enrollment, current.id);
        return false;
      }
    }
    const reason = skipReason(contact);
    if (reason || !contact) {
      await this.sql.run(async (tx) => {
        await tx.query(
          `INSERT INTO crm_journey_sends (id, workspace_id, enrollment_id, step_id, contact_id, email, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (enrollment_id, step_id) DO NOTHING`,
          [
            randomUUID(),
            enrollment.workspaceId,
            enrollment.id,
            current.id,
            enrollment.contactId,
            contact?.email ?? '',
            reason === 'opted_out' ? 'unsubscribed' : 'skipped',
          ],
        );
        await tx.query(
          `UPDATE crm_journey_enrollments
              SET status = $2, next_send_at = NULL, updated_at = now()
            WHERE id = $1 AND status = 'active'`,
          [enrollment.id, reason === 'opted_out' ? 'unsubscribed' : 'exited'],
        );
      });
      return false;
    }
    try {
      await this.mailer.send(this.message(contact, current.subject, current.body, current.fromName));
      await this.sql.run((tx) =>
        tx.query(
          `INSERT INTO crm_journey_sends (id, workspace_id, enrollment_id, step_id, contact_id, email, status, sent_at)
           VALUES ($1,$2,$3,$4,$5,$6,'sent',now())
           ON CONFLICT (enrollment_id, step_id) DO NOTHING`,
          [randomUUID(), enrollment.workspaceId, enrollment.id, current.id, contact.id, contact.email],
        ),
      );
      await this.advanceEnrollment(enrollment, current.id);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'Send failed';
      await this.sql.run((tx) =>
        tx.query(
          `INSERT INTO crm_journey_sends (id, workspace_id, enrollment_id, step_id, contact_id, email, status, error)
           VALUES ($1,$2,$3,$4,$5,$6,'failed',$7)
           ON CONFLICT (enrollment_id, step_id) DO UPDATE SET status = 'failed', error = EXCLUDED.error`,
          [randomUUID(), enrollment.workspaceId, enrollment.id, current.id, contact.id, contact.email, message],
        ),
      );
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE crm_journey_enrollments SET next_send_at = now() + interval '15 minutes', updated_at = now()
            WHERE id = $1 AND status = 'active'`,
          [enrollment.id],
        ),
      );
      return false;
    }
  }

  private async advanceEnrollment(
    enrollment: { id: string; journeyId: string; stepIndex: number },
    _stepId: string,
  ) {
    const next = await this.sql.read((tx) =>
      tx.query<{ delayDays: number }>(
        `SELECT delay_days AS "delayDays" FROM crm_journey_steps WHERE journey_id = $1 AND position = $2`,
        [enrollment.journeyId, enrollment.stepIndex + 1],
      ),
    );
    if (!next[0]) {
      await this.sql.run((tx) =>
        tx.query(
          `UPDATE crm_journey_enrollments
              SET status = 'completed', step_index = step_index + 1, next_send_at = NULL, updated_at = now()
            WHERE id = $1 AND status = 'active'`,
          [enrollment.id],
        ),
      );
      return;
    }
    const when = new Date(Date.now() + next[0].delayDays * 86_400_000).toISOString();
    await this.sql.run((tx) =>
      tx.query(
        `UPDATE crm_journey_enrollments
            SET step_index = step_index + 1, next_send_at = $2, updated_at = now()
          WHERE id = $1 AND status = 'active'`,
        [enrollment.id, when],
      ),
    );
  }

  private message(contact: ContactMail, subject: string, body: string, fromName: string | null) {
    const unsub = `${this.frontendUrl}/unsubscribe/${this.signer.sign(UNSUB_PURPOSE, contact.id)}`;
    const textBody = fill(body, contact, false);
    const htmlBody = fill(body, contact, true).replace(/\n/g, '<br>');
    const text = `${textBody}\n\nUnsubscribe: ${unsub}`;
    const html = `<div>${htmlBody}</div><p style="margin-top:24px;font-size:12px;color:#666"><a href="${escapeHtml(unsub)}">Unsubscribe</a></p>`;
    return {
      to: contact.email as string,
      subject: fill(subject, contact, false),
      text,
      html,
      fromName: fromName ?? undefined,
    };
  }

  private async audience(tx: SqlExecutor, workspaceId: string, listId: string): Promise<ContactMail[]> {
    const lists = await tx.query<{ kind: string; filter: ListFilter | null }>(
      `SELECT kind, filter FROM crm_contact_lists WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, listId],
    );
    const list = lists[0];
    if (!list) throw new NotFoundError('Contact list', listId);
    const params: unknown[] = [workspaceId];
    let where = `c.workspace_id = $1 AND c.deleted_at IS NULL AND c.archived_at IS NULL`;
    if (list.kind === 'dynamic') {
      const filter = list.filter ?? {};
      if (filter.lifecycle) {
        params.push(filter.lifecycle);
        where += ` AND c.lifecycle_status = $${params.length}`;
      }
      if (filter.leadSource) {
        params.push(filter.leadSource);
        where += ` AND c.lead_source = $${params.length}`;
      }
      if (filter.department) {
        params.push(filter.department);
        where += ` AND c.department = $${params.length}`;
      }
      if (filter.countryCode) {
        params.push(filter.countryCode);
        where += ` AND c.country_code = $${params.length}`;
      }
      if (filter.tag) {
        params.push(filter.tag);
        where += ` AND $${params.length} = ANY(c.tags)`;
      }
      if (filter.minScore !== undefined) {
        params.push(filter.minScore);
        where += ` AND c.lead_score >= $${params.length}`;
      }
    } else {
      params.push(listId);
      where += ` AND EXISTS (SELECT 1 FROM crm_contact_list_members m WHERE m.list_id = $${params.length} AND m.contact_id = c.id)`;
    }
    return tx.query<ContactMail>(
      `SELECT c.id, c.first_name AS "firstName", c.last_name AS "lastName", c.email,
              c.do_not_email AS "doNotEmail", c.email_opt_in AS "emailOptIn",
              co.name AS "companyName", c.archived_at AS "archivedAt", c.deleted_at AS "deletedAt"
         FROM crm_contacts c
         LEFT JOIN crm_companies co ON co.id = c.company_id
        WHERE ${where}
        ORDER BY c.created_at
        LIMIT 5000`,
      params,
    );
  }

  private async loadContact(contactId: string): Promise<ContactMail | null> {
    const rows = await this.sql.read((tx) =>
      tx.query<ContactMail>(
        `SELECT c.id, c.first_name AS "firstName", c.last_name AS "lastName", c.email,
                c.do_not_email AS "doNotEmail", c.email_opt_in AS "emailOptIn",
                co.name AS "companyName", c.archived_at AS "archivedAt", c.deleted_at AS "deletedAt"
           FROM crm_contacts c
           LEFT JOIN crm_companies co ON co.id = c.company_id
          WHERE c.id = $1`,
        [contactId],
      ),
    );
    return rows[0] ?? null;
  }

  private async contactForToken(token: string) {
    const contactId = this.signer.verify(UNSUB_PURPOSE, token);
    if (!contactId) throw new NotFoundError('Unsubscribe link');
    const contact = await this.loadContact(contactId);
    if (!contact || contact.deletedAt) throw new NotFoundError('Unsubscribe link');
    return contact;
  }

  private async campaign(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<CampaignRow>(
      `SELECT ${CAMPAIGN_COLS}
         FROM crm_email_campaigns c
         LEFT JOIN crm_contact_lists l ON l.id = c.list_id
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id],
    );
    if (!rows[0]) throw new NotFoundError('Email campaign', id);
    return rows[0];
  }

  private async journey(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<JourneyRow>(
      `SELECT ${JOURNEY_COLS} FROM crm_journeys j WHERE j.workspace_id = $1 AND j.id = $2 AND j.deleted_at IS NULL`,
      [workspaceId, id],
    );
    const journey = rows[0];
    if (!journey) throw new NotFoundError('Journey', id);
    const steps = await tx.query<JourneyStepRow>(
      `SELECT id, position, delay_days AS "delayDays", subject, body, from_name AS "fromName",
              branch_contains AS "branchContains"
         FROM crm_journey_steps WHERE journey_id = $1 ORDER BY position`,
      [id],
    );
    return { ...journey, steps };
  }

  private async replaceSteps(
    tx: SqlExecutor,
    workspaceId: string,
    journeyId: string,
    steps: z.output<typeof journeyBody>['steps'],
  ) {
    const used = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM crm_journey_sends s
         JOIN crm_journey_steps st ON st.id = s.step_id
        WHERE st.journey_id = $1`,
      [journeyId],
    );
    if (Number(used[0]?.n ?? 0) > 0) {
      throw new ConflictError('JOURNEY_STARTED', 'Steps cannot be replaced after mail has been sent');
    }
    await tx.query(`DELETE FROM crm_journey_steps WHERE journey_id = $1`, [journeyId]);
    for (const [index, step] of steps.entries()) {
      await tx.query(
        `INSERT INTO crm_journey_steps (id, workspace_id, journey_id, position, delay_days, subject, body, from_name, branch_contains)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [randomUUID(), workspaceId, journeyId, index, step.delayDays, step.subject, step.body, step.fromName ?? null, step.branchContains ?? null],
      );
    }
  }

  private async refreshCounts(tx: SqlExecutor, campaignId: string) {
    await tx.query(
      `UPDATE crm_email_campaigns SET
          queued_count = (SELECT count(*) FROM crm_email_campaign_recipients WHERE campaign_id = $1 AND status IN ('queued','sending')),
          sent_count = (SELECT count(*) FROM crm_email_campaign_recipients WHERE campaign_id = $1 AND status = 'sent'),
          skipped_count = (SELECT count(*) FROM crm_email_campaign_recipients WHERE campaign_id = $1 AND status IN ('skipped','unsubscribed')),
          failed_count = (SELECT count(*) FROM crm_email_campaign_recipients WHERE campaign_id = $1 AND status = 'failed'),
          updated_at = now()
        WHERE id = $1`,
      [campaignId],
    );
  }

  private async requireList(tx: SqlExecutor, workspaceId: string, listId: string) {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM crm_contact_lists WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, listId],
    );
    if (!rows[0]) throw new NotFoundError('Contact list', listId);
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const rows = await tx.query<{ memberRole: string | null; sameOrganization: boolean }>(
      `SELECT m.role AS "memberRole",
              ((u.organization_id IS NOT NULL AND u.organization_id = w.organization_id) OR m.user_id IS NOT NULL) AS "sameOrganization"
         FROM core_workspaces w
         JOIN core_users u ON u.id = $2 AND u.deleted_at IS NULL
         LEFT JOIN core_members m ON m.workspace_id = w.id AND m.user_id = u.id AND m.deleted_at IS NULL
        WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workspaceId, actor.userId],
    );
    const row = rows[0];
    if (!row?.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}

type CampaignRow = {
  id: string;
  name: string;
  subject: string;
  body: string;
  fromName: string | null;
  listId: string;
  listName: string | null;
  status: string;
  scheduledAt: string | null;
  sentAt: string | null;
  queuedCount: number;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
  createdAt: string;
  updatedAt: string;
};

type JourneyRow = {
  id: string;
  name: string;
  status: string;
  stepCount: number;
  activeCount: number;
  completedCount: number;
  createdAt: string;
  updatedAt: string;
};

type JourneyStepRow = {
  id: string;
  position: number;
  delayDays: number;
  subject: string;
  body: string;
  fromName: string | null;
  branchContains: string | null;
};

const CAMPAIGN_COLS = `
  c.id, c.name, c.subject, c.body, c.from_name AS "fromName", c.list_id AS "listId", l.name AS "listName",
  c.status, c.scheduled_at AS "scheduledAt", c.sent_at AS "sentAt",
  c.queued_count AS "queuedCount", c.sent_count AS "sentCount", c.skipped_count AS "skippedCount",
  c.failed_count AS "failedCount", c.created_at AS "createdAt", c.updated_at AS "updatedAt"`;

const JOURNEY_COLS = `
  j.id, j.name, j.status,
  (SELECT count(*)::int FROM crm_journey_steps s WHERE s.journey_id = j.id) AS "stepCount",
  (SELECT count(*)::int FROM crm_journey_enrollments e WHERE e.journey_id = j.id AND e.status = 'active') AS "activeCount",
  (SELECT count(*)::int FROM crm_journey_enrollments e WHERE e.journey_id = j.id AND e.status = 'completed') AS "completedCount",
  j.created_at AS "createdAt", j.updated_at AS "updatedAt"`;

function maskEmail(email: string | null): string {
  if (!email) return '';
  const [local, domain] = email.split('@');
  if (!domain || !local) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}
