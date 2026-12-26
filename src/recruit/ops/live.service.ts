import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, escapeHtml, json, RECRUIT_SLUGS, recordEvent, userName } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import type { RoomPresence } from '../room/room.gateway.js';
import type { SchedulingService } from '../scheduling/scheduling.service.js';
import { GuestTokens } from './guest-token.js';
import type { guestFeedbackBody, guestLinkBody } from './ops.schemas.js';

/** Late-bound: the room gateway is attached after the HTTP module is built. */
export type PresenceSource = { presence(interviewIds?: readonly string[]): RoomPresence[] } | null;

type InterviewRef = {
  id: string;
  workspaceId: string;
  organizationId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  title: string;
  format: string;
  status: string;
  roomStatus: string;
  startsAt: string | null;
  endsAt: string | null;
  organizerId: string;
  joinSalt: string | null;
  scorecard: { id: string; label: string; description?: string | null }[];
  candidateName: string;
  jobTitle: string;
  companyName: string | null;
};

const INTERVIEW = `
  SELECT i.id, i.workspace_id AS "workspaceId", j.organization_id AS "organizationId", i.application_id AS "applicationId",
         i.candidate_id AS "candidateId", i.job_id AS "jobId", i.title, i.format, i.status, i.room_status AS "roomStatus", i.starts_at AS "startsAt",
         i.ends_at AS "endsAt", i.organizer_id AS "organizerId", i.join_token_hash AS "joinSalt", i.scorecard,
         trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", j.title AS "jobTitle", cp.name AS "companyName"
    FROM ats_interviews i
    JOIN ats_jobs j ON j.id = i.job_id
    JOIN ats_candidates c ON c.id = i.candidate_id
    LEFT JOIN ats_company_profiles cp ON cp.workspace_id = i.workspace_id`;

const GUEST_SELECT = `
  SELECT g.id, g.name, g.email, g.role, g.expires_at AS "expiresAt", g.revoked_at AS "revokedAt", g.created_at AS "createdAt",
         g.last_joined_at AS "lastJoinedAt", g.join_count AS "joinCount", g.recommendation, g.feedback_submitted_at AS "feedbackSubmittedAt",
         trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName"
    FROM ats_room_guest_links g LEFT JOIN core_users u ON u.id = g.created_by`;

/**
 * Live interviews: who is in which room right now, and how people outside the workspace are brought in.
 * Guest links are named, expiring and revocable; the token is shown once (only its hash is stored).
 */
export class LiveInterviewsService {
  private presenceSource: PresenceSource = null;

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly scheduling: SchedulingService,
    private readonly comms: RecruitComms,
  ) {}

  bindPresence(source: PresenceSource): void {
    this.presenceSource = source;
  }

  private async interview(tx: SqlExecutor, workspaceId: string, interviewId: string): Promise<InterviewRef> {
    const [row] = await tx.query<InterviewRef>(`${INTERVIEW} WHERE i.id = $1 AND i.workspace_id = $2`, [interviewId, workspaceId]);
    if (!row) throw new NotFoundError('Interview', interviewId);
    return row;
  }

  /** The organizer, the lead interviewer, or anyone who manages interviews. */
  private async requireManager(tx: SqlExecutor, scope: RecruitScope, iv: InterviewRef): Promise<void> {
    if (iv.organizerId === scope.userId || this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.UPDATE) || this.access.isRecruiter(scope)) return;
    const [p] = await tx.query<{ role: string }>(`SELECT role FROM ats_interview_participants WHERE interview_id = $1 AND user_id = $2`, [iv.id, scope.userId]);
    if (p?.role === 'lead') return;
    throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the organizer or lead interviewer can share this interview');
  }

  private guestUrl(interviewId: string, token: string): string {
    return this.comms.link(`/interview/${interviewId}?t=${encodeURIComponent(token)}`);
  }

  // --- Board ------------------------------------------------------------------------------------------

  /** Interviews live now or starting within 30 minutes, with room presence where this instance owns the room. */
  async board(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const all = this.access.isRecruiter(scope) || this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.UPDATE);
      const jobIds = all ? null : await this.access.visibleJobIds(tx, scope);
      const occupied = (this.presenceSource?.presence() ?? []).map((p) => p.interviewId);
      const rows = await tx.query<{
        id: string;
        title: string;
        type: string;
        format: string;
        status: string;
        roomStatus: string;
        startsAt: string | null;
        endsAt: string | null;
        roomStartedAt: string | null;
        applicationId: string;
        candidateName: string;
        jobId: string;
        jobTitle: string;
        codingEnabled: boolean;
        recordingEnabled: boolean;
        panel: { userId: string; name: string; role: string }[];
        guests: number;
      }>(
        `SELECT i.id, i.title, i.type, i.format, i.status, i.room_status AS "roomStatus", i.starts_at AS "startsAt", i.ends_at AS "endsAt",
                i.room_started_at AS "roomStartedAt", i.application_id AS "applicationId",
                trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", i.job_id AS "jobId", j.title AS "jobTitle",
                i.coding_enabled AS "codingEnabled", i.recording_enabled AS "recordingEnabled",
                COALESCE((SELECT jsonb_agg(jsonb_build_object('userId', p.user_id, 'name', trim(concat_ws(' ', u.first_name, u.last_name)), 'role', p.role) ORDER BY p.role)
                            FROM ats_interview_participants p JOIN core_users u ON u.id = p.user_id WHERE p.interview_id = i.id), '[]'::jsonb) AS panel,
                (SELECT count(*)::int FROM ats_room_guest_links g WHERE g.interview_id = i.id AND g.revoked_at IS NULL AND g.expires_at > now()) AS guests
           FROM ats_interviews i
           JOIN ats_jobs j ON j.id = i.job_id
           JOIN ats_candidates c ON c.id = i.candidate_id
          WHERE i.workspace_id = $1 AND i.status IN ('scheduled','in_progress')
            AND (i.id = ANY($4::uuid[])
                 -- A room left 'live' (nobody closed it) stops counting two hours after its slot.
                 OR (i.room_status IN ('waiting','live')
                     AND COALESCE(i.ends_at, i.starts_at + make_interval(mins => i.duration_minutes), i.room_started_at + interval '4 hours') > now() - interval '2 hours')
                 OR (i.starts_at BETWEEN now() - make_interval(mins => GREATEST(i.duration_minutes, 30)) AND now() + interval '30 minutes'))
            AND ($2::uuid[] IS NULL OR i.job_id = ANY($2::uuid[])
                 OR EXISTS (SELECT 1 FROM ats_interview_participants pp WHERE pp.interview_id = i.id AND pp.user_id = $3))
          ORDER BY (i.id = ANY($4::uuid[])) DESC, (i.room_status = 'live') DESC, i.starts_at NULLS LAST
          LIMIT 100`,
        [workspaceId, jobIds, scope.userId, occupied],
      );
      const presence = new Map((this.presenceSource?.presence(rows.map((r) => r.id)) ?? []).map((p) => [p.interviewId, p]));
      const items = rows.map((r) => {
        const p = presence.get(r.id) ?? null;
        const admitted = p?.peers.filter((x) => x.admitted) ?? [];
        return {
          ...r,
          state: r.roomStatus === 'live' ? 'live' : r.startsAt && new Date(r.startsAt).getTime() <= Date.now() ? 'late' : 'starting_soon',
          canJoin: all || r.panel.some((m) => m.userId === scope.userId),
          presence: p
            ? {
                inRoom: admitted.length,
                waiting: p.peers.length - admitted.length,
                candidateIn: admitted.some((x) => x.role === 'candidate'),
                codingOpen: p.codingOpen,
                recording: p.recording,
                locked: p.locked,
                peers: p.peers,
              }
            : null,
        };
      });
      return {
        items,
        summary: {
          live: items.filter((i) => i.state === 'live').length,
          late: items.filter((i) => i.state === 'late').length,
          startingSoon: items.filter((i) => i.state === 'starting_soon').length,
          candidatesWaiting: items.filter((i) => (i.presence?.waiting ?? 0) > 0).length,
        },
        /** Presence comes from the room server this API instance runs; other instances report room status only. */
        presenceAvailable: this.presenceSource !== null,
      };
    });
  }

  // --- Share & guest links ------------------------------------------------------------------------

  async share(actor: Actor, workspaceId: string, interviewId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const iv = await this.interview(tx, workspaceId, interviewId);
      await this.requireManager(tx, scope, iv);
      const guests = await tx.query(`${GUEST_SELECT} WHERE g.interview_id = $1 ORDER BY g.created_at DESC`, [iv.id]);
      return {
        interviewId: iv.id,
        format: iv.format,
        candidateLink: iv.format === 'video' && iv.joinSalt ? this.scheduling.candidateRoomLink({ id: iv.id, joinSalt: iv.joinSalt }) : null,
        panelLink: this.scheduling.staffRoomLink({ id: iv.id }),
        guests,
      };
    });
  }

  async createGuest(actor: Actor, workspaceId: string, interviewId: string, body: z.infer<typeof guestLinkBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const iv = await this.interview(tx, workspaceId, interviewId);
      await this.requireManager(tx, scope, iv);
      if (iv.format !== 'video') throw new ConflictError('NOT_A_VIDEO_INTERVIEW', 'Guest links are for video interviews');
      if (['cancelled', 'completed'].includes(iv.status)) throw new ConflictError('INTERVIEW_CLOSED', 'This interview is no longer open');
      const anchor = iv.endsAt ? Math.max(new Date(iv.endsAt).getTime(), Date.now()) : Date.now();
      const expiresAt = new Date(anchor + body.validHours * 3_600_000);
      const { token, hash } = GuestTokens.generate();
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_room_guest_links (id, workspace_id, interview_id, name, email, role, token_hash, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, workspaceId, iv.id, body.name, body.email ?? null, body.role, hash, expiresAt, scope.userId],
      );
      const url = this.guestUrl(iv.id, token);
      const by = await userName(tx, scope.userId);
      await audit(tx, { workspaceId, actor: { type: 'user', id: scope.userId, name: by }, entity: 'interview_guest', entityId: id, action: 'created', data: { interviewId: iv.id, role: body.role } });
      let emailed = false;
      if (body.notify && body.email) {
        await this.sendInvite(tx, iv, { name: body.name, email: body.email, role: body.role, url, expiresAt, by });
        emailed = true;
      }
      return { id, url, token, expiresAt: expiresAt.toISOString(), emailed };
    });
  }

  /** Rotates the token (the old link stops working) and optionally emails the new one. */
  async reissueGuest(actor: Actor, workspaceId: string, guestId: string, notify: boolean) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const [g] = await tx.query<{ id: string; interviewId: string; name: string; email: string | null; role: string; expiresAt: Date }>(
        `SELECT id, interview_id AS "interviewId", name, email, role, expires_at AS "expiresAt" FROM ats_room_guest_links
          WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL FOR UPDATE`,
        [guestId, workspaceId],
      );
      if (!g) throw new NotFoundError('Guest link', guestId);
      const iv = await this.interview(tx, workspaceId, g.interviewId);
      await this.requireManager(tx, scope, iv);
      const { token, hash } = GuestTokens.generate();
      const expiresAt = new Date(Math.max(new Date(g.expiresAt).getTime(), Date.now() + 24 * 3_600_000));
      await tx.query(`UPDATE ats_room_guest_links SET token_hash = $2, expires_at = $3 WHERE id = $1`, [g.id, hash, expiresAt]);
      const url = this.guestUrl(iv.id, token);
      if (notify && g.email) await this.sendInvite(tx, iv, { name: g.name, email: g.email, role: g.role, url, expiresAt, by: await userName(tx, scope.userId) });
      return { id: g.id, url, token, expiresAt: expiresAt.toISOString(), emailed: Boolean(notify && g.email) };
    });
  }

  async revokeGuest(actor: Actor, workspaceId: string, guestId: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const [g] = await tx.query<{ interviewId: string }>(`SELECT interview_id AS "interviewId" FROM ats_room_guest_links WHERE id = $1 AND workspace_id = $2`, [guestId, workspaceId]);
      if (!g) throw new NotFoundError('Guest link', guestId);
      await this.requireManager(tx, scope, await this.interview(tx, workspaceId, g.interviewId));
      await tx.query(`UPDATE ats_room_guest_links SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1`, [guestId]);
      await audit(tx, { workspaceId, actor: { type: 'user', id: scope.userId }, entity: 'interview_guest', entityId: guestId, action: 'revoked' });
    });
    return { ok: true };
  }

  private async sendInvite(
    tx: SqlExecutor,
    iv: InterviewRef,
    g: { name: string; email: string; role: string; url: string; expiresAt: Date; by: string },
  ): Promise<void> {
    const when = iv.startsAt ? new Date(iv.startsAt).toUTCString() : 'the agreed time';
    const what = g.role === 'observer' ? 'observe' : 'join the panel for';
    const subject = `You're invited to ${what} an interview: ${iv.title}`;
    const text = [
      `Hi ${g.name},`,
      '',
      `${g.by} invited you to ${what} "${iv.title}" (${iv.jobTitle}${iv.companyName ? `, ${iv.companyName}` : ''}) on ${when}.`,
      '',
      `Join in your browser — no account needed: ${g.url}`,
      g.role === 'interviewer' ? `After the interview you can leave your scorecard from the same link.` : '',
      '',
      `The link is personal and stops working on ${g.expiresAt.toUTCString()}.`,
    ]
      .filter((line) => line !== null)
      .join('\n');
    const html = `<p>Hi ${escapeHtml(g.name)},</p><p>${escapeHtml(g.by)} invited you to ${what} <strong>${escapeHtml(iv.title)}</strong> (${escapeHtml(iv.jobTitle)}) on ${escapeHtml(when)}.</p><p><a href="${escapeHtml(g.url)}">Join the interview</a> — in your browser, no account needed.</p><p style="color:#666">This link is personal and stops working on ${escapeHtml(g.expiresAt.toUTCString())}.</p>`;
    await this.comms.outbox.enqueue(tx, { to: g.email, subject, text, html, workspaceId: iv.workspaceId, applicationId: iv.applicationId, category: 'interview_guest', fromName: iv.companyName });
  }

  // --- Guest scorecard (public, by token) ------------------------------------------------------------

  private async guestByToken(tx: SqlExecutor, token: string, lock = false) {
    if (!GuestTokens.is(token)) throw new AuthorizationError('ROOM_LINK_INVALID', 'This guest link is invalid');
    const [g] = await tx.query<{ id: string; workspaceId: string; interviewId: string; name: string; role: string; feedback: unknown; recommendation: string | null; feedbackSubmittedAt: string | null }>(
      `SELECT id, workspace_id AS "workspaceId", interview_id AS "interviewId", name, role, feedback, recommendation, feedback_submitted_at AS "feedbackSubmittedAt"
         FROM ats_room_guest_links
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()${lock ? ' FOR UPDATE' : ''}`,
      [GuestTokens.hash(token)],
    );
    if (!g) throw new AuthorizationError('ROOM_LINK_INVALID', 'This guest link is invalid, expired or was revoked');
    return g;
  }

  async guestForm(token: string) {
    return this.sql.read(async (tx) => {
      const g = await this.guestByToken(tx, token);
      const iv = await this.interview(tx, g.workspaceId, g.interviewId);
      return {
        guest: { name: g.name, role: g.role },
        interview: {
          id: iv.id,
          title: iv.title,
          jobTitle: iv.jobTitle,
          companyName: iv.companyName,
          startsAt: iv.startsAt,
          candidateFirstName: iv.candidateName.split(' ')[0] ?? 'the candidate',
          scorecard: (iv.scorecard ?? []).map((c) => ({ id: c.id, label: c.label, description: c.description ?? null })),
        },
        roomLink: iv.format === 'video' && !['completed', 'cancelled'].includes(iv.status) ? this.guestUrl(iv.id, token) : null,
        submitted: g.feedbackSubmittedAt ? { at: g.feedbackSubmittedAt, recommendation: g.recommendation, feedback: g.feedback } : null,
      };
    });
  }

  async submitGuestFeedback(token: string, body: z.infer<typeof guestFeedbackBody>) {
    return this.sql.run(async (tx) => {
      const g = await this.guestByToken(tx, token, true);
      if (g.role !== 'interviewer') throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Observers do not leave scorecards');
      const iv = await this.interview(tx, g.workspaceId, g.interviewId);
      const feedback = { ratings: body.ratings, summary: body.summary ?? null };
      await tx.query(
        `UPDATE ats_room_guest_links SET feedback = $2::jsonb, recommendation = $3, feedback_submitted_at = now() WHERE id = $1`,
        [g.id, json(feedback), body.recommendation],
      );
      await recordEvent(tx, {
        workspaceId: iv.workspaceId,
        applicationId: iv.applicationId,
        candidateId: iv.candidateId,
        actor: { type: 'system', id: null, name: `${g.name} (guest)` },
        type: 'guest_feedback_submitted',
        data: { interviewId: iv.id, guestId: g.id, recommendation: body.recommendation },
      });
      return { ok: true };
    });
  }
}
