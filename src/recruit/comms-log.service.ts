import type { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import { json, RECRUIT_SLUGS, recordEvent, userName } from './common.js';
import type { RecruitComms } from './comms.service.js';
import type { RecruitAccess } from './recruit-access.js';
import type { emailBody } from './schemas.js';

export type WorkspaceRecruitSettings = {
  recordingRetentionDays: number;
  waitingRoom: boolean;
  allowRecording: boolean;
  feedbackDueHours: number;
  hideFeedbackUntilSubmitted: boolean;
  offerApprovalRequired: boolean;
  /** Text candidates who opted in (interview, assessment and offer updates). */
  smsEnabled: boolean;
  /** An SMS provider is configured on this deployment (read-only). */
  smsAvailable?: boolean;
  comms: { replyTo?: string | null; fromName?: string | null; signature?: string | null; autoAcknowledge?: boolean; quietHours?: { start: string; end: string } | null };
};

const DEFAULTS: WorkspaceRecruitSettings = {
  recordingRetentionDays: 90,
  waitingRoom: true,
  allowRecording: true,
  feedbackDueHours: 24,
  hideFeedbackUntilSubmitted: true,
  offerApprovalRequired: true,
  smsEnabled: false,
  comms: { autoAcknowledge: true },
};

export class CommsLogService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
  ) {}

  async list(actor: Actor, workspaceId: string, query: { applicationId?: string; candidateId?: string; category?: string; status?: string; q?: string; page?: number; pageSize?: number }) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      if (query.applicationId) await this.access.requireApplication(tx, scope, query.applicationId);
      else if (!this.access.isRecruiter(scope)) throw new ConflictError('APPLICATION_REQUIRED', 'Choose an application to see its messages');
      const where = ['m.workspace_id = $1'];
      const params: unknown[] = [workspaceId];
      const add = (clause: string, value: unknown) => {
        params.push(value);
        where.push(clause.replaceAll('$?', `$${params.length}`));
      };
      if (query.applicationId) add('m.application_id = $?', query.applicationId);
      if (query.candidateId) add('m.candidate_id = $?', query.candidateId);
      if (query.category) add('m.category = $?', query.category);
      if (query.status) add('m.status = $?', query.status);
      if (query.q) add('(m.subject ILIKE $? OR m.to_address ILIKE $?)', `%${query.q}%`);
      const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 200);
      const page = query.page ?? 1;
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_communications m WHERE ${where.join(' AND ')}`, params);
      const items = await tx.query(
        `SELECT m.id, m.application_id AS "applicationId", m.candidate_id AS "candidateId", m.channel, m.category, m.to_address AS "toAddress",
                m.subject, m.body, m.status, m.error, m.sent_at AS "sentAt", m.created_at AS "createdAt",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "sentByName",
                trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName"
           FROM ats_communications m
           LEFT JOIN core_users u ON u.id = m.sent_by
           LEFT JOIN ats_candidates c ON c.id = m.candidate_id
          WHERE ${where.join(' AND ')}
          ORDER BY m.created_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        params,
      );
      const stats = await tx.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM ats_communications WHERE workspace_id = $1 AND created_at > now() - interval '30 days' GROUP BY status`,
        [workspaceId],
      );
      return { items, total: count?.n ?? 0, page, pageSize, last30Days: Object.fromEntries(stats.map((s) => [s.status, s.n])) };
    });
  }

  async send(actor: Actor, workspaceId: string, body: z.infer<typeof emailBody>) {
    if (!body.applicationId && !body.candidateId) throw new ValidationError({ applicationId: 'Choose who to email' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE, 'You cannot email candidates');
      let candidateId = body.candidateId ?? null;
      if (body.applicationId) candidateId = (await this.access.requireApplication(tx, scope, body.applicationId)).candidateId;
      else if (!this.access.isRecruiter(scope)) throw new ConflictError('APPLICATION_REQUIRED', 'Email candidates from one of their applications');
      const id = await this.comms.send(tx, {
        workspaceId,
        category: 'manual',
        applicationId: body.applicationId ?? null,
        candidateId,
        templateId: body.templateId ?? null,
        subject: body.subject,
        body: body.body,
        sentBy: actor.userId,
        inApp: { title: body.subject, kind: 'message' },
      });
      if (body.applicationId) {
        await recordEvent(tx, {
          workspaceId,
          applicationId: body.applicationId,
          candidateId,
          actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
          type: 'email',
          data: { subject: body.subject, communicationId: id },
        });
      }
      return { id };
    });
  }

  async retry(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE);
      const [row] = await tx.query<{ status: string; channel: string; applicationId: string | null; candidateId: string | null; subject: string; body: string; category: string | null }>(
        `SELECT status, channel, application_id AS "applicationId", candidate_id AS "candidateId", subject, body, category FROM ats_communications WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
      );
      if (!row) throw new NotFoundError('Message', id);
      if (row.status !== 'failed') throw new ConflictError('NOT_FAILED', 'Only failed messages can be retried');
      if (row.applicationId) await this.access.requireApplication(tx, scope, row.applicationId);
      if (row.channel === 'sms') {
        // A text is only ever re-sent as itself: falling through to `send` would email the candidate too.
        if (this.comms.texts && (await this.comms.texts.retry(tx, workspaceId, id))) return { id };
        throw new ConflictError('TEXT_NOT_RETRYABLE', 'This text can no longer be retried');
      }
      // Prefer re-queuing the original delivery (keeps calendar invites and the audit link); legacy rows are re-sent.
      if (await this.comms.outbox.retry(tx, workspaceId, id)) return { id };
      const newId = await this.comms.send(tx, {
        workspaceId,
        category: row.category ?? 'manual',
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        subject: row.subject,
        body: row.body,
        sentBy: actor.userId,
        inApp: null,
      });
      return { id: newId };
    });
  }

  // --- Workspace recruiting settings --------------------------------------------------

  async settings(actor: Actor, workspaceId: string): Promise<WorkspaceRecruitSettings> {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      const [row] = await tx.query<WorkspaceRecruitSettings>(
        `SELECT recording_retention_days AS "recordingRetentionDays", waiting_room AS "waitingRoom", allow_recording AS "allowRecording",
                feedback_due_hours AS "feedbackDueHours", hide_feedback_until_submitted AS "hideFeedbackUntilSubmitted",
                offer_approval_required AS "offerApprovalRequired", sms_enabled AS "smsEnabled", comms
           FROM ats_workspace_settings WHERE workspace_id = $1`,
        [workspaceId],
      );
      const smsAvailable = this.comms.texts !== null;
      return row ? { ...DEFAULTS, ...row, comms: { ...DEFAULTS.comms, ...row.comms }, smsAvailable } : { ...DEFAULTS, smsAvailable };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: Partial<WorkspaceRecruitSettings>) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'You cannot change recruiting settings');
      const current = await tx.query<{ comms: Record<string, unknown> }>(`SELECT comms FROM ats_workspace_settings WHERE workspace_id = $1`, [workspaceId]);
      const merged = { ...DEFAULTS, ...body };
      if (body.smsEnabled && !this.comms.texts) throw new ConflictError('SMS_UNAVAILABLE', 'No SMS provider is configured on this deployment');
      await tx.query(
        `INSERT INTO ats_workspace_settings
           (workspace_id, recording_retention_days, waiting_room, allow_recording, feedback_due_hours, hide_feedback_until_submitted, offer_approval_required, comms, updated_by, updated_at, sms_enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), $16)
         ON CONFLICT (workspace_id) DO UPDATE SET
           recording_retention_days = COALESCE($10, ats_workspace_settings.recording_retention_days),
           waiting_room = COALESCE($11, ats_workspace_settings.waiting_room),
           allow_recording = COALESCE($12, ats_workspace_settings.allow_recording),
           feedback_due_hours = COALESCE($13, ats_workspace_settings.feedback_due_hours),
           hide_feedback_until_submitted = COALESCE($14, ats_workspace_settings.hide_feedback_until_submitted),
           offer_approval_required = COALESCE($15, ats_workspace_settings.offer_approval_required),
           sms_enabled = COALESCE($17, ats_workspace_settings.sms_enabled),
           comms = ats_workspace_settings.comms || $8::jsonb,
           updated_by = $9, updated_at = now()`,
        [
          workspaceId, merged.recordingRetentionDays, merged.waitingRoom, merged.allowRecording, merged.feedbackDueHours,
          merged.hideFeedbackUntilSubmitted, merged.offerApprovalRequired, json({ ...(current[0]?.comms ?? {}), ...(body.comms ?? {}) }), actor.userId,
          body.recordingRetentionDays ?? null, body.waitingRoom ?? null, body.allowRecording ?? null, body.feedbackDueHours ?? null,
          body.hideFeedbackUntilSubmitted ?? null, body.offerApprovalRequired ?? null, merged.smsEnabled, body.smsEnabled ?? null,
        ],
      );
      if (body.smsEnabled === false) {
        const cancelled = await tx.query<{ communicationId: string | null }>(
          `UPDATE ats_text_outbox SET status = 'cancelled', last_error = 'Text messages turned off for this workspace', locked_until = NULL
            WHERE workspace_id = $1 AND status = 'pending' RETURNING communication_id AS "communicationId"`,
          [workspaceId],
        );
        const ids = cancelled.map((c) => c.communicationId).filter((v): v is string => Boolean(v));
        if (ids.length) await tx.query(`UPDATE ats_communications SET status = 'skipped', error = 'Text messages turned off' WHERE id = ANY($1::uuid[])`, [ids]);
      }
      if (body.recordingRetentionDays) {
        await tx.query(
          `UPDATE ats_recordings SET retention_until = (COALESCE(ended_at, created_at))::date + $2::int WHERE workspace_id = $1 AND deleted_at IS NULL`,
          [workspaceId, body.recordingRetentionDays],
        );
      }
    });
    return this.settings(actor, workspaceId);
  }
}
