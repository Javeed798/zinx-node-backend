import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import {
  CrmBioLinkRecord,
  CrmBioPageRecord,
  CrmListingRecord,
  CrmLoyaltyMemberRecord,
  CrmLoyaltyProgramRecord,
  FinCheckoutPageRecord,
  FinCheckoutPaymentRecord,
  FinPracticeClientRecord,
  FinPracticeEngagementRecord,
  SlsRoutePlanRecord,
  SlsRouteStopRecord,
  WrkCommunityReplyRecord,
  WrkCommunitySpaceRecord,
  WrkCommunityThreadRecord,
  WrkDeckRecord,
  WrkDeckSlideRecord,
} from '../persistence/suite-growth.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';

type Actor = { userId: string };

const slug = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const loyaltyProgramBody = z.object({
  name: z.string().trim().min(1).max(120),
  pointsPerCurrency: z.coerce.number().positive().max(1000).default(1),
});
export const loyaltyMemberBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(160),
});
export const loyaltyPointsBody = z.object({
  points: z.coerce.number().int(),
});
export const listingBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  address: z.string().trim().min(1).max(240),
  phone: z.string().trim().max(40).nullable().optional(),
  hours: z.string().trim().max(160).nullable().optional(),
  published: z.boolean().default(false),
});
export const bioBody = z.object({
  title: z.string().trim().min(1).max(120),
  slug,
  headline: z.string().trim().min(1).max(200),
  published: z.boolean().default(false),
});
export const bioLinkBody = z.object({
  label: z.string().trim().min(1).max(80),
  href: z.string().trim().url().max(500),
});
export const spaceBody = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
});
export const threadBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(8000),
});
export const replyBody = z.object({
  body: z.string().trim().min(1).max(4000),
});
export const routeBody = z.object({
  name: z.string().trim().min(1).max(120),
  visitOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const stopBody = z.object({
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().min(1).max(240),
});
export const checkoutBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  amount: z.coerce.number().positive().max(10_000_000),
  currency: z.string().trim().min(3).max(8).default('INR'),
  published: z.boolean().default(false),
});
export const checkoutPayBody = z.object({
  payerName: z.string().trim().min(1).max(120),
  payerEmail: z.string().trim().email().max(160),
});
export const practiceClientBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(160).nullable().optional(),
});
export const engagementBody = z.object({
  name: z.string().trim().min(1).max(120),
});
export const hoursBody = z.object({
  hours: z.coerce.number().min(0).max(10_000),
});
export const deckBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .optional(),
});
export const slideBody = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(8000),
});

function money(value: string | number): string {
  return Number(value).toFixed(2);
}

function slugify(value: string): string {
  const next = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return next || 'deck';
}

function deckView(row: WrkDeckRecord, workspaceId: string, slides: WrkDeckSlideRecord[] = []) {
  return {
    ...row,
    publicPath: row.slug ? `/deck/${workspaceId}/${row.slug}` : null,
    slides,
  };
}

export class SuiteGrowthService {
  constructor(private readonly orm: OrmUnitOfWork) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  async listLoyalty(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const programs = await tx.em.find(CrmLoyaltyProgramRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const program of programs) {
        const members = await tx.em.find(CrmLoyaltyMemberRecord, { where: { programId: program.id }, order: { createdAt: 'ASC' } });
        items.push({
          ...program,
          pointsPerCurrency: money(program.pointsPerCurrency),
          members,
        });
      }
      return { items };
    });
  }

  async createLoyalty(actor: Actor, workspaceId: string, body: z.infer<typeof loyaltyProgramBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(CrmLoyaltyProgramRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        pointsPerCurrency: money(body.pointsPerCurrency),
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, pointsPerCurrency: money(row.pointsPerCurrency), members: [] };
    });
  }

  async addLoyaltyMember(actor: Actor, workspaceId: string, programId: string, body: z.infer<typeof loyaltyMemberBody>) {
    return this.orm.run(async (tx) => {
      const program = await tx.em.findOne(CrmLoyaltyProgramRecord, { where: { id: programId, workspaceId, deletedAt: IsNull() } });
      if (!program) throw new NotFoundError('Loyalty program', programId);
      const existing = await tx.em.findOne(CrmLoyaltyMemberRecord, { where: { programId, email: body.email.toLowerCase() } });
      if (existing) throw new ConflictError('LOYALTY_MEMBER', 'That email is already enrolled');
      const row = tx.em.create(CrmLoyaltyMemberRecord, {
        id: randomUUID(),
        programId,
        name: body.name,
        email: body.email.toLowerCase(),
        points: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async adjustLoyaltyPoints(actor: Actor, workspaceId: string, memberId: string, body: z.infer<typeof loyaltyPointsBody>) {
    return this.orm.run(async (tx) => {
      const member = await tx.em.findOne(CrmLoyaltyMemberRecord, { where: { id: memberId } });
      if (!member) throw new NotFoundError('Loyalty member', memberId);
      const program = await tx.em.findOne(CrmLoyaltyProgramRecord, { where: { id: member.programId, workspaceId, deletedAt: IsNull() } });
      if (!program) throw new NotFoundError('Loyalty program');
      const next = member.points + body.points;
      if (next < 0) throw new ConflictError('LOYALTY_POINTS', 'Points cannot go below zero');
      member.points = next;
      member.updatedAt = new Date();
      await tx.em.save(member);
      return member;
    });
  }

  async listListings(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const items = await tx.em.find(CrmListingRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      return { items: items.map((item) => ({ ...item, publicPath: `/listing/${workspaceId}/${item.slug}` })) };
    });
  }

  async createListing(actor: Actor, workspaceId: string, body: z.infer<typeof listingBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(CrmListingRecord, { where: { workspaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('LISTING_SLUG', 'That listing slug is already used');
      const row = tx.em.create(CrmListingRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        address: body.address,
        phone: body.phone ?? null,
        hours: body.hours ?? null,
        published: body.published,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, publicPath: `/listing/${workspaceId}/${row.slug}` };
    });
  }

  async publishListing(actor: Actor, workspaceId: string, listingId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmListingRecord, { where: { id: listingId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Listing', listingId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, publicPath: `/listing/${workspaceId}/${row.slug}` };
    });
  }

  async publicListing(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(CrmListingRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Listing');
      return { name: row.name, address: row.address, phone: row.phone, hours: row.hours };
    });
  }

  async listBios(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const pages = await tx.em.find(CrmBioPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const page of pages) {
        const links = await tx.em.find(CrmBioLinkRecord, { where: { pageId: page.id }, order: { position: 'ASC' } });
        items.push({ ...page, links, publicPath: `/bio/${workspaceId}/${page.slug}` });
      }
      return { items };
    });
  }

  async createBio(actor: Actor, workspaceId: string, body: z.infer<typeof bioBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(CrmBioPageRecord, { where: { workspaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('BIO_SLUG', 'That bio slug is already used');
      const row = tx.em.create(CrmBioPageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        slug: body.slug,
        headline: body.headline,
        published: body.published,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, links: [], publicPath: `/bio/${workspaceId}/${row.slug}` };
    });
  }

  async addBioLink(actor: Actor, workspaceId: string, pageId: string, body: z.infer<typeof bioLinkBody>) {
    return this.orm.run(async (tx) => {
      const page = await tx.em.findOne(CrmBioPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Bio page', pageId);
      const count = await tx.em.count(CrmBioLinkRecord, { where: { pageId } });
      const row = tx.em.create(CrmBioLinkRecord, {
        id: randomUUID(),
        pageId,
        label: body.label,
        href: body.href,
        position: count,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async publishBio(actor: Actor, workspaceId: string, pageId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmBioPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Bio page', pageId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, publicPath: `/bio/${workspaceId}/${row.slug}` };
    });
  }

  async publicBio(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const page = await tx.em.findOne(CrmBioPageRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Bio page');
      const links = await tx.em.find(CrmBioLinkRecord, { where: { pageId: page.id }, order: { position: 'ASC' } });
      return { title: page.title, headline: page.headline, links: links.map((link) => ({ label: link.label, href: link.href })) };
    });
  }

  async listSpaces(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const spaces = await tx.em.find(WrkCommunitySpaceRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const space of spaces) {
        const threads = await tx.em.find(WrkCommunityThreadRecord, { where: { spaceId: space.id }, order: { createdAt: 'DESC' } });
        const detailed = [];
        for (const thread of threads) {
          const replies = await tx.em.find(WrkCommunityReplyRecord, { where: { threadId: thread.id }, order: { createdAt: 'ASC' } });
          detailed.push({ ...thread, replies });
        }
        items.push({ ...space, threads: detailed });
      }
      return { items };
    });
  }

  async createSpace(actor: Actor, workspaceId: string, body: z.infer<typeof spaceBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(WrkCommunitySpaceRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        description: body.description ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, threads: [] };
    });
  }

  async createThread(actor: Actor, workspaceId: string, spaceId: string, body: z.infer<typeof threadBody>) {
    return this.orm.run(async (tx) => {
      const space = await tx.em.findOne(WrkCommunitySpaceRecord, { where: { id: spaceId, workspaceId, deletedAt: IsNull() } });
      if (!space) throw new NotFoundError('Community space', spaceId);
      const row = tx.em.create(WrkCommunityThreadRecord, {
        id: randomUUID(),
        spaceId,
        title: body.title,
        body: body.body,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { ...row, replies: [] };
    });
  }

  async addReply(actor: Actor, workspaceId: string, threadId: string, body: z.infer<typeof replyBody>) {
    return this.orm.run(async (tx) => {
      const thread = await tx.em.findOne(WrkCommunityThreadRecord, { where: { id: threadId } });
      if (!thread) throw new NotFoundError('Thread', threadId);
      const space = await tx.em.findOne(WrkCommunitySpaceRecord, { where: { id: thread.spaceId, workspaceId, deletedAt: IsNull() } });
      if (!space) throw new NotFoundError('Community space');
      const row = tx.em.create(WrkCommunityReplyRecord, {
        id: randomUUID(),
        threadId,
        body: body.body,
        createdBy: actor.userId,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async listRoutes(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const plans = await tx.em.find(SlsRoutePlanRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { visitOn: 'DESC' } });
      const items = [];
      for (const plan of plans) {
        const stops = await tx.em.find(SlsRouteStopRecord, { where: { planId: plan.id }, order: { position: 'ASC' } });
        items.push({ ...plan, stops });
      }
      return { items };
    });
  }

  async createRoute(actor: Actor, workspaceId: string, body: z.infer<typeof routeBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(SlsRoutePlanRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        visitOn: body.visitOn,
        status: 'planned',
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, stops: [] };
    });
  }

  async addStop(actor: Actor, workspaceId: string, planId: string, body: z.infer<typeof stopBody>) {
    return this.orm.run(async (tx) => {
      const plan = await tx.em.findOne(SlsRoutePlanRecord, { where: { id: planId, workspaceId, deletedAt: IsNull() } });
      if (!plan) throw new NotFoundError('Route plan', planId);
      const count = await tx.em.count(SlsRouteStopRecord, { where: { planId } });
      const row = tx.em.create(SlsRouteStopRecord, {
        id: randomUUID(),
        planId,
        name: body.name,
        address: body.address,
        position: count,
        visited: false,
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return row;
    });
  }

  async markStop(actor: Actor, workspaceId: string, stopId: string, visited: boolean) {
    return this.orm.run(async (tx) => {
      const stop = await tx.em.findOne(SlsRouteStopRecord, { where: { id: stopId } });
      if (!stop) throw new NotFoundError('Route stop', stopId);
      const plan = await tx.em.findOne(SlsRoutePlanRecord, { where: { id: stop.planId, workspaceId, deletedAt: IsNull() } });
      if (!plan) throw new NotFoundError('Route plan');
      stop.visited = visited;
      await tx.em.save(stop);
      return stop;
    });
  }

  async listCheckout(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const pages = await tx.em.find(FinCheckoutPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const page of pages) {
        const payments = await tx.em.find(FinCheckoutPaymentRecord, { where: { pageId: page.id }, order: { createdAt: 'DESC' } });
        items.push({
          ...page,
          amount: money(page.amount),
          publicPath: `/checkout/${workspaceId}/${page.slug}`,
          payments: payments.map((payment) => ({ ...payment, amount: money(payment.amount) })),
        });
      }
      return { items };
    });
  }

  async createCheckout(actor: Actor, workspaceId: string, body: z.infer<typeof checkoutBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em.findOne(FinCheckoutPageRecord, { where: { workspaceId, slug: body.slug, deletedAt: IsNull() } });
      if (existing) throw new ConflictError('CHECKOUT_SLUG', 'That checkout slug is already used');
      const row = tx.em.create(FinCheckoutPageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        amount: money(body.amount),
        currency: body.currency.toUpperCase(),
        published: body.published,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, amount: money(row.amount), publicPath: `/checkout/${workspaceId}/${row.slug}`, payments: [] };
    });
  }

  async publishCheckout(actor: Actor, workspaceId: string, pageId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(FinCheckoutPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Checkout page', pageId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { ...row, amount: money(row.amount), publicPath: `/checkout/${workspaceId}/${row.slug}` };
    });
  }

  async publicCheckout(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(FinCheckoutPageRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Checkout page');
      return { name: row.name, amount: money(row.amount), currency: row.currency };
    });
  }

  async payCheckout(workspaceId: string, slugValue: string, body: z.infer<typeof checkoutPayBody>) {
    return this.orm.run(async (tx) => {
      const page = await tx.em.findOne(FinCheckoutPageRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!page) throw new NotFoundError('Checkout page');
      const row = tx.em.create(FinCheckoutPaymentRecord, {
        id: randomUUID(),
        pageId: page.id,
        payerName: body.payerName,
        payerEmail: body.payerEmail.toLowerCase(),
        amount: money(page.amount),
        status: 'recorded',
        createdAt: new Date(),
      });
      await tx.em.save(row);
      return { id: row.id, status: row.status, amount: money(row.amount), currency: page.currency };
    });
  }

  async listPractice(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const clients = await tx.em.find(FinPracticeClientRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const client of clients) {
        const engagements = await tx.em.find(FinPracticeEngagementRecord, { where: { clientId: client.id }, order: { createdAt: 'DESC' } });
        items.push({
          ...client,
          engagements: engagements.map((item) => ({ ...item, hours: money(item.hours) })),
        });
      }
      return { items };
    });
  }

  async createPracticeClient(actor: Actor, workspaceId: string, body: z.infer<typeof practiceClientBody>) {
    return this.orm.run(async (tx) => {
      const row = tx.em.create(FinPracticeClientRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        email: body.email?.toLowerCase() ?? null,
        createdBy: actor.userId,
        createdAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return { ...row, engagements: [] };
    });
  }

  async createEngagement(actor: Actor, workspaceId: string, clientId: string, body: z.infer<typeof engagementBody>) {
    return this.orm.run(async (tx) => {
      const client = await tx.em.findOne(FinPracticeClientRecord, { where: { id: clientId, workspaceId, deletedAt: IsNull() } });
      if (!client) throw new NotFoundError('Practice client', clientId);
      const row = tx.em.create(FinPracticeEngagementRecord, {
        id: randomUUID(),
        clientId,
        name: body.name,
        status: 'open',
        hours: '0.00',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      return { ...row, hours: money(row.hours) };
    });
  }

  async addEngagementHours(actor: Actor, workspaceId: string, engagementId: string, body: z.infer<typeof hoursBody>) {
    return this.orm.run(async (tx) => {
      const engagement = await tx.em.findOne(FinPracticeEngagementRecord, { where: { id: engagementId } });
      if (!engagement) throw new NotFoundError('Engagement', engagementId);
      const client = await tx.em.findOne(FinPracticeClientRecord, { where: { id: engagement.clientId, workspaceId, deletedAt: IsNull() } });
      if (!client) throw new NotFoundError('Practice client');
      engagement.hours = money(Number(engagement.hours) + body.hours);
      engagement.updatedAt = new Date();
      await tx.em.save(engagement);
      return { ...engagement, hours: money(engagement.hours) };
    });
  }

  async listDecks(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const decks = await tx.em.find(WrkDeckRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      const items = [];
      for (const deck of decks) {
        const slides = await tx.em.find(WrkDeckSlideRecord, { where: { deckId: deck.id }, order: { position: 'ASC' } });
        items.push(deckView(deck, workspaceId, slides));
      }
      return { items };
    });
  }

  async createDeck(actor: Actor, workspaceId: string, body: z.infer<typeof deckBody>) {
    return this.orm.run(async (tx) => {
      const base = body.slug ?? slugify(body.name);
      let nextSlug = base;
      if (body.slug) {
        const existing = await tx.em.findOne(WrkDeckRecord, { where: { workspaceId, slug: nextSlug, deletedAt: IsNull() } });
        if (existing) throw new ConflictError('DECK_SLUG', 'That presentation slug is already used');
      } else {
        for (let n = 2; n < 80; n += 1) {
          const existing = await tx.em.findOne(WrkDeckRecord, { where: { workspaceId, slug: nextSlug, deletedAt: IsNull() } });
          if (!existing) break;
          nextSlug = `${base.slice(0, 76)}-${n}`;
        }
      }
      const row = tx.em.create(WrkDeckRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: nextSlug,
        published: false,
        createdBy: actor.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
      await tx.em.save(row);
      return deckView(row, workspaceId);
    });
  }

  async publishDeck(actor: Actor, workspaceId: string, deckId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(WrkDeckRecord, { where: { id: deckId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Presentation', deckId);
      if (!row.slug) row.slug = slugify(row.name);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      const slides = await tx.em.find(WrkDeckSlideRecord, { where: { deckId }, order: { position: 'ASC' } });
      return deckView(row, workspaceId, slides);
    });
  }

  async publicDeck(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em.findOne(WrkDeckRecord, { where: { workspaceId, slug: slugValue, published: true, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Presentation');
      const slides = await tx.em.find(WrkDeckSlideRecord, { where: { deckId: row.id }, order: { position: 'ASC' } });
      return { name: row.name, slides: slides.map((slide) => ({ title: slide.title, body: slide.body })) };
    });
  }

  async addSlide(actor: Actor, workspaceId: string, deckId: string, body: z.infer<typeof slideBody>) {
    return this.orm.run(async (tx) => {
      const deck = await tx.em.findOne(WrkDeckRecord, { where: { id: deckId, workspaceId, deletedAt: IsNull() } });
      if (!deck) throw new NotFoundError('Presentation', deckId);
      const count = await tx.em.count(WrkDeckSlideRecord, { where: { deckId } });
      const row = tx.em.create(WrkDeckSlideRecord, {
        id: randomUUID(),
        deckId,
        title: body.title,
        body: body.body,
        position: count,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await tx.em.save(row);
      deck.updatedAt = new Date();
      await tx.em.save(deck);
      return row;
    });
  }
}
