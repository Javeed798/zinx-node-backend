import { randomUUID } from 'node:crypto';

import { In, IsNull } from 'typeorm';
import { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import {
  AptBookingRecord,
  AptTypeRecord,
  CrmLandingPageRecord,
  CrmSignEnvelopeRecord,
  CrmSignEventRecord,
  CrmSignRecipientRecord,
  CrmSurveyAnswerRecord,
  CrmSurveyQuestionRecord,
  CrmSurveyRecord,
  CrmSurveyResponseRecord,
} from '../persistence/growth.records.js';
import type { OrmTx, OrmUnitOfWork } from '../platform/sql/orm-unit-of-work.js';
import type { Actor } from '../types/actor.js';

const slug = z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const DEFAULT_HOURS = {
  mon: [{ start: '09:00', end: '17:00' }],
  tue: [{ start: '09:00', end: '17:00' }],
  wed: [{ start: '09:00', end: '17:00' }],
  thu: [{ start: '09:00', end: '17:00' }],
  fri: [{ start: '09:00', end: '17:00' }],
};

export const surveyBody = z.object({
  name: z.string().trim().min(1).max(160),
  intro: z.string().trim().max(2000).nullable().optional(),
  questions: z
    .array(
      z.object({
        prompt: z.string().trim().min(1).max(400),
        kind: z.enum(['text', 'choice', 'rating', 'nps']),
        options: z.array(z.string().trim().min(1).max(80)).max(12).default([]),
        required: z.boolean().default(true),
      }),
    )
    .min(1)
    .max(30),
});

export const surveyRespondBody = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  email: z.string().trim().email().max(200).nullable().optional(),
  answers: z.array(z.object({ questionId: z.string().uuid(), value: z.string().trim().min(1).max(2000) })).min(1).max(30),
});

export const bookingTypeBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  description: z.string().trim().max(1000).nullable().optional(),
  durationMinutes: z.coerce.number().int().min(5).max(480).default(30),
  bufferMinutes: z.coerce.number().int().min(0).max(240).default(0),
  location: z.string().trim().max(200).nullable().optional(),
});

export const bookingSlotsQuery = z.object({ date: isoDate });

export const publicBookBody = z.object({
  startAt: z.string().datetime({ offset: true }),
  guestName: z.string().trim().min(1).max(120),
  guestEmail: z.string().trim().email().max(200),
  guestPhone: z.string().trim().max(40).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export const landingBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug,
  headline: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20000),
  ctaLabel: z.string().trim().max(80).nullable().optional(),
  ctaHref: z.string().trim().max(400).nullable().optional(),
  published: z.boolean().optional(),
});

export const envelopeBody = z.object({
  title: z.string().trim().min(1).max(160),
  documentBody: z.string().trim().min(1).max(40000),
  recipients: z
    .array(z.object({ name: z.string().trim().min(1).max(120), email: z.string().trim().email().max(200) }))
    .min(1)
    .max(8),
});

export const signBody = z.object({
  signedName: z.string().trim().min(1).max(120),
});

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

function atMinutes(date: string, mins: number): Date {
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return new Date(`${date}T${String(hours).padStart(2, '0')}:${String(rest).padStart(2, '0')}:00.000Z`);
}

export class GrowthService {
  constructor(
    private readonly orm: OrmUnitOfWork,
    private readonly frontendUrl: string,
  ) {}

  private async orgId(tx: OrmTx, workspaceId: string): Promise<string> {
    const rows = await tx.sql.query<{ organization_id: string }>(`SELECT organization_id FROM core_workspaces WHERE id = $1`, [workspaceId]);
    const id = rows[0]?.organization_id;
    if (!id) throw new NotFoundError('Workspace', workspaceId);
    return id;
  }

  async listSurveys(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const surveys = await tx.em.find(CrmSurveyRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const survey of surveys) {
        const questions = await tx.em.count(CrmSurveyQuestionRecord, { where: { surveyId: survey.id } });
        const responses = await tx.em.count(CrmSurveyResponseRecord, { where: { surveyId: survey.id } });
        items.push({
          id: survey.id,
          name: survey.name,
          intro: survey.intro,
          status: survey.status,
          publicToken: survey.publicToken,
          publicPath: `/survey/${survey.publicToken}`,
          questions,
          responses,
          createdAt: survey.createdAt,
        });
      }
      return { items };
    });
  }

  async createSurvey(actor: Actor, workspaceId: string, body: z.infer<typeof surveyBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const survey = tx.em.create(CrmSurveyRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        intro: body.intro ?? null,
        publicToken: randomUUID(),
        status: 'draft',
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(survey);
      await this.replaceQuestions(tx, survey.id, body.questions);
      return this.surveyDetail(tx, workspaceId, survey.id);
    });
  }

  async getSurvey(actor: Actor, workspaceId: string, surveyId: string) {
    return this.orm.read(async (tx) => this.surveyDetail(tx, workspaceId, surveyId));
  }

  async setSurveyStatus(actor: Actor, workspaceId: string, surveyId: string, status: 'draft' | 'live' | 'closed') {
    return this.orm.run(async (tx) => {
      const survey = await this.requireSurvey(tx, workspaceId, surveyId);
      survey.status = status;
      survey.updatedAt = new Date();
      await tx.em.save(survey);
      return this.surveyDetail(tx, workspaceId, surveyId);
    });
  }

  async publicSurvey(token: string) {
    return this.orm.read(async (tx) => {
      const survey = await tx.em.findOne(CrmSurveyRecord, { where: { publicToken: token, deletedAt: IsNull() } });
      if (!survey || survey.status !== 'live') throw new NotFoundError('Survey');
      const questions = await tx.em.find(CrmSurveyQuestionRecord, { where: { surveyId: survey.id }, order: { position: 'ASC' } });
      return {
        name: survey.name,
        intro: survey.intro,
        questions: questions.map((q) => ({ id: q.id, prompt: q.prompt, kind: q.kind, options: q.options, required: q.required })),
      };
    });
  }

  async submitSurvey(token: string, body: z.infer<typeof surveyRespondBody>) {
    return this.orm.run(async (tx) => {
      const survey = await tx.em.findOne(CrmSurveyRecord, { where: { publicToken: token, deletedAt: IsNull() } });
      if (!survey || survey.status !== 'live') throw new NotFoundError('Survey');
      const questions = await tx.em.find(CrmSurveyQuestionRecord, { where: { surveyId: survey.id } });
      const byId = new Map(questions.map((q) => [q.id, q]));
      for (const question of questions) {
        if (question.required && !body.answers.some((a) => a.questionId === question.id)) {
          throw new ValidationError({ answers: `Answer required: ${question.prompt}` });
        }
      }
      const response = tx.em.create(CrmSurveyResponseRecord, {
        id: randomUUID(),
        surveyId: survey.id,
        email: body.email ?? null,
        name: body.name ?? null,
        submittedAt: new Date(),
      });
      await tx.em.save(response);
      for (const answer of body.answers) {
        if (!byId.has(answer.questionId)) throw new ValidationError({ answers: 'Unknown question' });
        await tx.em.save(
          tx.em.create(CrmSurveyAnswerRecord, {
            id: randomUUID(),
            responseId: response.id,
            questionId: answer.questionId,
            value: answer.value,
          }),
        );
      }
      return { id: response.id };
    });
  }

  async listTypes(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(AptTypeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { name: 'ASC' } });
      return {
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          description: row.description,
          durationMinutes: row.durationMinutes,
          bufferMinutes: row.bufferMinutes,
          location: row.location,
          isActive: row.isActive,
          publicPath: `/book/${workspaceId}/${row.slug}`,
        })),
      };
    });
  }

  async createType(actor: Actor, workspaceId: string, body: z.infer<typeof bookingTypeBody>) {
    return this.orm.run(async (tx) => {
      const existing = await tx.em
        .createQueryBuilder(AptTypeRecord, 't')
        .where('t.workspace_id = :workspaceId AND lower(t.slug) = :slug AND t.deleted_at IS NULL', { workspaceId, slug: body.slug })
        .getOne();
      if (existing) throw new ConflictError('BOOKING_SLUG', 'A booking type already uses this slug');
      const now = new Date();
      const row = tx.em.create(AptTypeRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        description: body.description ?? null,
        durationMinutes: body.durationMinutes,
        bufferMinutes: body.bufferMinutes,
        location: body.location ?? null,
        hostUserId: actor.userId,
        hours: DEFAULT_HOURS,
        isActive: true,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id, slug: row.slug };
    });
  }

  async listBookings(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(AptBookingRecord, { where: { workspaceId }, order: { startAt: 'DESC' }, take: 100 });
      const types = await tx.em.find(AptTypeRecord, { where: { workspaceId } });
      const names = new Map(types.map((t) => [t.id, t.name]));
      return {
        items: rows.map((row) => ({
          id: row.id,
          typeId: row.typeId,
          typeName: names.get(row.typeId) ?? 'Booking',
          startAt: row.startAt,
          endAt: row.endAt,
          status: row.status,
          guestName: row.guestName,
          guestEmail: row.guestEmail,
        })),
      };
    });
  }

  async cancelBooking(actor: Actor, workspaceId: string, bookingId: string) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(AptBookingRecord, { where: { id: bookingId, workspaceId } });
      if (!row) throw new NotFoundError('Booking', bookingId);
      row.status = 'cancelled';
      row.cancelledAt = new Date();
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { id: row.id, status: row.status };
    });
  }

  async publicType(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const type = await this.requirePublicType(tx, workspaceId, slugValue);
      return {
        name: type.name,
        slug: type.slug,
        description: type.description,
        durationMinutes: type.durationMinutes,
        location: type.location,
      };
    });
  }

  async publicSlots(workspaceId: string, slugValue: string, date: string) {
    return this.orm.read(async (tx) => {
      const type = await this.requirePublicType(tx, workspaceId, slugValue);
      const slots = await this.openSlots(tx, type, date);
      return { date, slots };
    });
  }

  async publicBook(workspaceId: string, slugValue: string, body: z.infer<typeof publicBookBody>) {
    return this.orm.run(async (tx) => {
      const type = await this.requirePublicType(tx, workspaceId, slugValue);
      const start = new Date(body.startAt);
      if (Number.isNaN(start.getTime())) throw new ValidationError({ startAt: 'Invalid start time' });
      const date = start.toISOString().slice(0, 10);
      const slots = await this.openSlots(tx, type, date);
      if (!slots.includes(start.toISOString())) throw new ConflictError('SLOT_TAKEN', 'That time is no longer available');
      const end = new Date(start.getTime() + type.durationMinutes * 60_000);
      const now = new Date();
      const row = tx.em.create(AptBookingRecord, {
        id: randomUUID(),
        organizationId: type.organizationId,
        workspaceId,
        typeId: type.id,
        startAt: start,
        endAt: end,
        status: 'booked',
        guestName: body.guestName,
        guestEmail: body.guestEmail.toLowerCase(),
        guestPhone: body.guestPhone ?? null,
        notes: body.notes ?? null,
        companyId: null,
        createdBy: null,
        cancelledAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await tx.em.save(row);
      return { id: row.id, startAt: row.startAt, endAt: row.endAt, status: row.status };
    });
  }

  async listLandings(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmLandingPageRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { updatedAt: 'DESC' } });
      return {
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          headline: row.headline,
          published: row.published,
          publicPath: `/p/${workspaceId}/${row.slug}`,
        })),
      };
    });
  }

  async createLanding(actor: Actor, workspaceId: string, body: z.infer<typeof landingBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const row = tx.em.create(CrmLandingPageRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        name: body.name,
        slug: body.slug,
        headline: body.headline,
        body: body.body,
        ctaLabel: body.ctaLabel ?? null,
        ctaHref: body.ctaHref ?? null,
        published: body.published ?? false,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(row);
      return { id: row.id, slug: row.slug, published: row.published };
    });
  }

  async publishLanding(actor: Actor, workspaceId: string, pageId: string, published: boolean) {
    return this.orm.run(async (tx) => {
      const row = await tx.em.findOne(CrmLandingPageRecord, { where: { id: pageId, workspaceId, deletedAt: IsNull() } });
      if (!row) throw new NotFoundError('Landing page', pageId);
      row.published = published;
      row.updatedAt = new Date();
      await tx.em.save(row);
      return { id: row.id, published: row.published, publicPath: `/p/${workspaceId}/${row.slug}` };
    });
  }

  async publicLanding(workspaceId: string, slugValue: string) {
    return this.orm.read(async (tx) => {
      const row = await tx.em
        .createQueryBuilder(CrmLandingPageRecord, 'p')
        .where('p.workspace_id = :workspaceId AND lower(p.slug) = :slug AND p.deleted_at IS NULL AND p.published = true', {
          workspaceId,
          slug: slugValue.toLowerCase(),
        })
        .getOne();
      if (!row) throw new NotFoundError('Landing page');
      return { headline: row.headline, body: row.body, ctaLabel: row.ctaLabel, ctaHref: row.ctaHref };
    });
  }

  async listEnvelopes(actor: Actor, workspaceId: string) {
    return this.orm.read(async (tx) => {
      const rows = await tx.em.find(CrmSignEnvelopeRecord, { where: { workspaceId, deletedAt: IsNull() }, order: { createdAt: 'DESC' } });
      const items = [];
      for (const row of rows) {
        const recipients = await tx.em.find(CrmSignRecipientRecord, { where: { envelopeId: row.id } });
        items.push({
          id: row.id,
          title: row.title,
          status: row.status,
          signed: recipients.filter((r) => r.status === 'signed').length,
          recipients: recipients.length,
          createdAt: row.createdAt,
        });
      }
      return { items };
    });
  }

  async createEnvelope(actor: Actor, workspaceId: string, body: z.infer<typeof envelopeBody>) {
    return this.orm.run(async (tx) => {
      const now = new Date();
      const envelope = tx.em.create(CrmSignEnvelopeRecord, {
        id: randomUUID(),
        organizationId: await this.orgId(tx, workspaceId),
        workspaceId,
        title: body.title,
        documentBody: body.documentBody,
        status: 'draft',
        createdBy: actor.userId,
        sentAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
      await tx.em.save(envelope);
      for (const recipient of body.recipients) {
        await tx.em.save(
          tx.em.create(CrmSignRecipientRecord, {
            id: randomUUID(),
            envelopeId: envelope.id,
            name: recipient.name,
            email: recipient.email.toLowerCase(),
            publicToken: randomUUID(),
            status: 'pending',
            signedName: null,
            signedAt: null,
          }),
        );
      }
      await this.signEvent(tx, envelope.id, null, 'created', actor.userId);
      return this.envelopeDetail(tx, workspaceId, envelope.id);
    });
  }

  async getEnvelope(actor: Actor, workspaceId: string, envelopeId: string) {
    return this.orm.read(async (tx) => this.envelopeDetail(tx, workspaceId, envelopeId));
  }

  async sendEnvelope(actor: Actor, workspaceId: string, envelopeId: string) {
    return this.orm.run(async (tx) => {
      const envelope = await this.requireEnvelope(tx, workspaceId, envelopeId);
      if (envelope.status === 'void' || envelope.status === 'completed') {
        throw new ConflictError('ENVELOPE_CLOSED', 'This envelope can no longer be sent');
      }
      envelope.status = 'sent';
      envelope.sentAt = new Date();
      envelope.updatedAt = new Date();
      await tx.em.save(envelope);
      await this.signEvent(tx, envelope.id, null, 'sent', actor.userId);
      return this.envelopeDetail(tx, workspaceId, envelopeId);
    });
  }

  async publicSign(token: string) {
    return this.orm.read(async (tx) => {
      const recipient = await tx.em.findOne(CrmSignRecipientRecord, { where: { publicToken: token } });
      if (!recipient) throw new NotFoundError('Signature request');
      const envelope = await tx.em.findOne(CrmSignEnvelopeRecord, { where: { id: recipient.envelopeId, deletedAt: IsNull() } });
      if (!envelope || envelope.status === 'draft' || envelope.status === 'void') throw new NotFoundError('Signature request');
      return {
        title: envelope.title,
        documentBody: envelope.documentBody,
        recipientName: recipient.name,
        status: recipient.status,
        envelopeStatus: envelope.status,
      };
    });
  }

  async submitSign(token: string, body: z.infer<typeof signBody>) {
    return this.orm.run(async (tx) => {
      const recipient = await tx.em.findOne(CrmSignRecipientRecord, { where: { publicToken: token } });
      if (!recipient) throw new NotFoundError('Signature request');
      const envelope = await tx.em.findOne(CrmSignEnvelopeRecord, { where: { id: recipient.envelopeId, deletedAt: IsNull() } });
      if (!envelope || envelope.status !== 'sent') throw new ConflictError('ENVELOPE_CLOSED', 'This document is not open for signing');
      if (recipient.status === 'signed') return { status: 'signed' as const };
      recipient.status = 'signed';
      recipient.signedName = body.signedName;
      recipient.signedAt = new Date();
      await tx.em.save(recipient);
      await this.signEvent(tx, envelope.id, recipient.id, 'signed', body.signedName);
      const pending = await tx.em.count(CrmSignRecipientRecord, { where: { envelopeId: envelope.id, status: 'pending' } });
      if (pending === 0) {
        envelope.status = 'completed';
        envelope.completedAt = new Date();
        envelope.updatedAt = new Date();
        await tx.em.save(envelope);
        await this.signEvent(tx, envelope.id, null, 'completed', null);
      }
      return { status: 'signed' as const, envelopeStatus: pending === 0 ? 'completed' : 'sent' };
    });
  }

  frontendPath(path: string): string {
    return `${this.frontendUrl.replace(/\/$/, '')}${path}`;
  }

  private async surveyDetail(tx: OrmTx, workspaceId: string, surveyId: string) {
    const survey = await this.requireSurvey(tx, workspaceId, surveyId);
    const questions = await tx.em.find(CrmSurveyQuestionRecord, { where: { surveyId }, order: { position: 'ASC' } });
    const responses = await tx.em.find(CrmSurveyResponseRecord, { where: { surveyId }, order: { submittedAt: 'DESC' }, take: 50 });
    const answers = responses.length
      ? await tx.em.find(CrmSurveyAnswerRecord, { where: { responseId: In(responses.map((r) => r.id)) } })
      : [];
    const nps = answers.filter((a) => questions.find((q) => q.id === a.questionId)?.kind === 'nps').map((a) => Number(a.value));
    const promoters = nps.filter((n) => n >= 9).length;
    const detractors = nps.filter((n) => n <= 6).length;
    return {
      id: survey.id,
      name: survey.name,
      intro: survey.intro,
      status: survey.status,
      publicToken: survey.publicToken,
      publicPath: `/survey/${survey.publicToken}`,
      questions: questions.map((q) => ({ id: q.id, prompt: q.prompt, kind: q.kind, options: q.options, required: q.required })),
      responses: responses.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        submittedAt: r.submittedAt,
        answers: answers.filter((a) => a.responseId === r.id).map((a) => ({ questionId: a.questionId, value: a.value })),
      })),
      nps: nps.length ? Math.round(((promoters - detractors) / nps.length) * 100) : null,
    };
  }

  private async replaceQuestions(tx: OrmTx, surveyId: string, questions: z.infer<typeof surveyBody>['questions']) {
    await tx.em.delete(CrmSurveyQuestionRecord, { surveyId });
    for (const [index, question] of questions.entries()) {
      await tx.em.save(
        tx.em.create(CrmSurveyQuestionRecord, {
          id: randomUUID(),
          surveyId,
          position: index + 1,
          prompt: question.prompt,
          kind: question.kind,
          options: question.options,
          required: question.required,
        }),
      );
    }
  }

  private async requireSurvey(tx: OrmTx, workspaceId: string, surveyId: string) {
    const survey = await tx.em.findOne(CrmSurveyRecord, { where: { id: surveyId, workspaceId, deletedAt: IsNull() } });
    if (!survey) throw new NotFoundError('Survey', surveyId);
    return survey;
  }

  private async requirePublicType(tx: OrmTx, workspaceId: string, slugValue: string) {
    const type = await tx.em
      .createQueryBuilder(AptTypeRecord, 't')
      .where('t.workspace_id = :workspaceId AND lower(t.slug) = :slug AND t.deleted_at IS NULL AND t.is_active = true', {
        workspaceId,
        slug: slugValue.toLowerCase(),
      })
      .getOne();
    if (!type) throw new NotFoundError('Booking type');
    return type;
  }

  private async openSlots(tx: OrmTx, type: AptTypeRecord, date: string): Promise<string[]> {
    const weekday = WEEKDAYS[new Date(`${date}T00:00:00.000Z`).getUTCDay()] ?? 'sun';
    const windows = type.hours[weekday] ?? [];
    const dayStart = new Date(`${date}T00:00:00.000Z`);
    const dayEnd = new Date(`${date}T23:59:59.999Z`);
    const booked = await tx.em
      .createQueryBuilder(AptBookingRecord, 'b')
      .where('b.type_id = :typeId AND b.status = :status AND b.start_at >= :dayStart AND b.start_at <= :dayEnd', {
        typeId: type.id,
        status: 'booked',
        dayStart,
        dayEnd,
      })
      .getMany();
    const step = type.durationMinutes + type.bufferMinutes;
    const slots: string[] = [];
    for (const window of windows) {
      for (let start = minutes(window.start); start + type.durationMinutes <= minutes(window.end); start += step) {
        const startAt = atMinutes(date, start);
        const endAt = new Date(startAt.getTime() + type.durationMinutes * 60_000);
        const clash = booked.some((row) => row.startAt < endAt && row.endAt > startAt);
        if (!clash && startAt.getTime() > Date.now() - 60_000) slots.push(startAt.toISOString());
      }
    }
    return slots;
  }

  private async requireEnvelope(tx: OrmTx, workspaceId: string, envelopeId: string) {
    const envelope = await tx.em.findOne(CrmSignEnvelopeRecord, { where: { id: envelopeId, workspaceId, deletedAt: IsNull() } });
    if (!envelope) throw new NotFoundError('Envelope', envelopeId);
    return envelope;
  }

  private async envelopeDetail(tx: OrmTx, workspaceId: string, envelopeId: string) {
    const envelope = await this.requireEnvelope(tx, workspaceId, envelopeId);
    const recipients = await tx.em.find(CrmSignRecipientRecord, { where: { envelopeId } });
    const events = await tx.em.find(CrmSignEventRecord, { where: { envelopeId }, order: { createdAt: 'ASC' } });
    return {
      id: envelope.id,
      title: envelope.title,
      documentBody: envelope.documentBody,
      status: envelope.status,
      sentAt: envelope.sentAt,
      completedAt: envelope.completedAt,
      recipients: recipients.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        status: r.status,
        signedName: r.signedName,
        signedAt: r.signedAt,
        publicPath: `/sign/${r.publicToken}`,
      })),
      events: events.map((e) => ({ id: e.id, action: e.action, detail: e.detail, createdAt: e.createdAt })),
    };
  }

  private async signEvent(tx: OrmTx, envelopeId: string, recipientId: string | null, action: string, detail: string | null) {
    await tx.em.save(
      tx.em.create(CrmSignEventRecord, {
        id: randomUUID(),
        envelopeId,
        recipientId,
        action,
        detail,
        createdAt: new Date(),
      }),
    );
  }
}
