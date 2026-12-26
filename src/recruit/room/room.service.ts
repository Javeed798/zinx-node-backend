import { randomUUID } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';

import type { Logger } from '../../common/logger.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { ObjectStore } from '../../storage/object-store.js';
import type { Actor } from '../../types/actor.js';
import type { CodeExecutionService, ExecutionSummary, RunRequest } from '../assessments/code-execution.service.js';
import { QUESTION_SELECT, type QuestionRow } from '../assessments/question-bank.service.js';
import { audit, json, RECRUIT_SLUGS, recordEvent } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import { GuestTokens } from '../ops/guest-token.js';
import type { RoomTokens } from '../scheduling/room-token.js';
import type { RoomFileRef } from './room-files.service.js';

export type RoomRole = 'host' | 'interviewer' | 'observer' | 'candidate';

export type RoomIdentity = { kind: 'staff'; actor: Actor } | { kind: 'candidate'; token: string };

export type RoomMember = {
  interviewId: string;
  workspaceId: string;
  organizationId: string;
  role: RoomRole;
  userId: string | null;
  candidateId: string;
  applicationId: string;
  name: string;
  avatarUrl: string | null;
  /** Set for external panelists who joined with a guest link (no workspace account). */
  guestId?: string | null;
};

/** One identity per person in a room: staff by user, guests by link, the candidate by record. */
export function memberKey(m: Pick<RoomMember, 'userId' | 'guestId' | 'candidateId'>): string {
  if (m.userId) return `user:${m.userId}`;
  if (m.guestId) return `guest:${m.guestId}`;
  return `candidate:${m.candidateId}`;
}

type InterviewCore = {
  id: string;
  workspaceId: string;
  organizationId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  jobTitle: string;
  companyName: string | null;
  companyLogo: string | null;
  title: string;
  type: string;
  format: string;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  timezone: string;
  durationMinutes: number;
  instructions: string | null;
  salt: string | null;
  organizerId: string;
  roomStatus: string;
  codingEnabled: boolean;
  codingQuestionIds: string[];
  recordingEnabled: boolean;
  candidateName: string;
  candidateEmail: string;
  scorecard: unknown[];
};

export type RoomSettings = {
  waitingRoom: boolean;
  allowRecording: boolean;
  recordingRetentionDays: number;
};

export type RoomMessage = {
  id: string;
  channel: 'all' | 'panel' | 'system';
  senderType: string;
  senderId: string | null;
  senderName: string;
  body: string;
  /** Set when the message shares a file (see `RoomFilesService`). */
  file?: RoomFileRef | null;
  createdAt: string;
};

const CANDIDATE_EARLY_MS = 30 * 60_000;
const CANDIDATE_LATE_MS = 3 * 3600_000;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_CHUNKS = 400;

export class InterviewRoomService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly tokens: RoomTokens,
    private readonly code: CodeExecutionService,
    private readonly objects: ObjectStore | null,
    private readonly logger: Logger,
  ) {}

  private async interview(tx: SqlExecutor, id: string): Promise<InterviewCore> {
    const [row] = await tx.query<InterviewCore>(
      `SELECT i.id, i.workspace_id AS "workspaceId", j.organization_id AS "organizationId", i.application_id AS "applicationId",
              i.candidate_id AS "candidateId", i.job_id AS "jobId", j.title AS "jobTitle", cp.name AS "companyName", cp.logo_url AS "companyLogo",
              i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone,
              i.duration_minutes AS "durationMinutes", i.instructions, i.join_token_hash AS salt, i.organizer_id AS "organizerId",
              i.room_status AS "roomStatus", i.coding_enabled AS "codingEnabled", i.coding_question_ids AS "codingQuestionIds",
              i.recording_enabled AS "recordingEnabled", i.scorecard,
              trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", c.email AS "candidateEmail"
         FROM ats_interviews i
         JOIN ats_jobs j ON j.id = i.job_id
         JOIN ats_candidates c ON c.id = i.candidate_id
         LEFT JOIN ats_company_profiles cp ON cp.workspace_id = i.workspace_id
        WHERE i.id = $1`,
      [id],
    );
    if (!row) throw new NotFoundError('Interview', id);
    return row;
  }

  async settings(tx: SqlExecutor, workspaceId: string): Promise<RoomSettings> {
    const [row] = await tx.query<RoomSettings>(
      `SELECT waiting_room AS "waitingRoom", allow_recording AS "allowRecording", recording_retention_days AS "recordingRetentionDays"
         FROM ats_workspace_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    return row ?? { waitingRoom: true, allowRecording: true, recordingRetentionDays: 90 };
  }

  async workspaceSettings(workspaceId: string): Promise<RoomSettings> {
    return this.sql.read((tx) => this.settings(tx, workspaceId));
  }

  /** Authorises a socket/REST caller for a room and works out their role. */
  async resolve(identity: RoomIdentity, interviewId: string): Promise<RoomMember> {
    return this.sql.read(async (tx) => {
      const iv = await this.interview(tx, interviewId);
      if (iv.status === 'cancelled') throw new ConflictError('INTERVIEW_CANCELLED', 'This interview was cancelled');
      const base = { interviewId: iv.id, workspaceId: iv.workspaceId, organizationId: iv.organizationId, candidateId: iv.candidateId, applicationId: iv.applicationId };

      if (identity.kind === 'candidate' && GuestTokens.is(identity.token)) {
        if (iv.format !== 'video') throw new ConflictError('NOT_A_VIDEO_INTERVIEW', 'This interview does not use the video room');
        if (iv.roomStatus === 'ended' || iv.status === 'completed') throw new ConflictError('ROOM_CLOSED', 'This interview has ended');
        const [guest] = await tx.query<{ id: string; name: string; role: 'interviewer' | 'observer' }>(
          `SELECT id, name, role FROM ats_room_guest_links
            WHERE token_hash = $1 AND interview_id = $2 AND revoked_at IS NULL AND expires_at > now()`,
          [GuestTokens.hash(identity.token), iv.id],
        );
        if (!guest) throw new AuthorizationError('ROOM_LINK_INVALID', 'This guest link is invalid, expired or was revoked');
        return { ...base, role: guest.role, userId: null, guestId: guest.id, name: guest.name, avatarUrl: null };
      }

      if (identity.kind === 'candidate') {
        if (iv.format !== 'video') throw new ConflictError('NOT_A_VIDEO_INTERVIEW', 'This interview does not use the video room');
        if (!this.tokens.verify(iv.id, iv.salt, identity.token)) throw new AuthorizationError('ROOM_LINK_INVALID', 'This interview link is invalid or has been replaced');
        const start = iv.startsAt ? new Date(iv.startsAt).getTime() : null;
        const end = iv.endsAt ? new Date(iv.endsAt).getTime() : null;
        if (start !== null && Date.now() < start - CANDIDATE_EARLY_MS) {
          throw new ConflictError('ROOM_NOT_OPEN', 'The room opens 30 minutes before the interview', { startsAt: iv.startsAt });
        }
        if ((end !== null && Date.now() > end + CANDIDATE_LATE_MS) || iv.roomStatus === 'ended' || iv.status === 'completed') {
          throw new ConflictError('ROOM_CLOSED', 'This interview has ended');
        }
        return { ...base, role: 'candidate', userId: null, name: iv.candidateName || 'Candidate', avatarUrl: null };
      }

      const userId = identity.actor.userId;
      const [member] = await tx.query<{ ok: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL) AS ok`,
        [iv.workspaceId, userId],
      );
      if (!member?.ok && !identity.actor.isSuper) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You are not a member of this workspace');
      const [participant] = await tx.query<{ role: string }>(`SELECT role FROM ats_interview_participants WHERE interview_id = $1 AND user_id = $2`, [iv.id, userId]);
      let role: RoomRole | null = null;
      if (iv.organizerId === userId || participant?.role === 'lead') role = 'host';
      else if (participant?.role === 'interviewer' || participant?.role === 'shadow') role = 'interviewer';
      else if (participant?.role === 'observer') role = 'observer';
      if (!role) {
        const scope = await this.access.scope(tx, identity.actor, iv.workspaceId, RECRUIT_SLUGS.interviews);
        if (this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.UPDATE)) role = 'host';
        else if (this.access.isRecruiter(scope)) role = 'observer';
      }
      if (!role) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You are not on the panel for this interview');
      const [person] = await tx.query<{ name: string; avatarUrl: string | null }>(
        `SELECT trim(concat_ws(' ', u.first_name, u.last_name)) AS name, e.avatar_url AS "avatarUrl"
           FROM core_users u LEFT JOIN peo_employees e ON e.user_id = u.id AND e.workspace_id = $2 AND e.deleted_at IS NULL
          WHERE u.id = $1 LIMIT 1`,
        [userId, iv.workspaceId],
      );
      return { ...base, role, userId, name: person?.name || 'Interviewer', avatarUrl: person?.avatarUrl ?? null };
    });
  }

  /** Everything the room UI needs on first paint; candidates get a reduced view. */
  async info(member: RoomMember) {
    return this.sql.read(async (tx) => {
      const iv = await this.interview(tx, member.interviewId);
      const settings = await this.settings(tx, iv.workspaceId);
      const panel = await tx.query<{ userId: string; name: string; role: string; avatarUrl: string | null }>(
        `SELECT p.user_id AS "userId", trim(concat_ws(' ', u.first_name, u.last_name)) AS name, p.role, e.avatar_url AS "avatarUrl"
           FROM ats_interview_participants p
           JOIN core_users u ON u.id = p.user_id
           LEFT JOIN peo_employees e ON e.user_id = p.user_id AND e.workspace_id = $2 AND e.deleted_at IS NULL
          WHERE p.interview_id = $1 ORDER BY p.role, name`,
        [iv.id, iv.workspaceId],
      );
      const staff = member.role !== 'candidate';
      // External guests see the panel's view of the interview, but no candidate contact details or internal ids.
      const internal = staff && !member.guestId;
      const kit = staff ? await this.kitFor(tx, iv.id) : null;
      const questions = iv.codingQuestionIds.length
        ? await tx.query<QuestionRow>(`${QUESTION_SELECT} WHERE q.id = ANY($1::uuid[]) AND q.workspace_id = $2 AND q.deleted_at IS NULL`, [iv.codingQuestionIds, iv.workspaceId])
        : [];
      return {
        self: { role: member.role, name: member.name, userId: member.userId, avatarUrl: member.avatarUrl },
        interview: {
          id: iv.id,
          title: iv.title,
          type: iv.type,
          status: iv.status,
          roomStatus: iv.roomStatus,
          startsAt: iv.startsAt,
          endsAt: iv.endsAt,
          timezone: iv.timezone,
          durationMinutes: iv.durationMinutes,
          instructions: iv.instructions,
          jobTitle: iv.jobTitle,
          companyName: iv.companyName,
          companyLogo: iv.companyLogo,
          candidateName: iv.candidateName,
          codingEnabled: iv.codingEnabled,
          recordingEnabled: iv.recordingEnabled && settings.allowRecording,
          applicationId: internal ? iv.applicationId : null,
          workspaceId: internal ? iv.workspaceId : null,
          organizationId: internal ? iv.organizationId : null,
          candidateEmail: internal ? iv.candidateEmail : null,
          scorecard: staff ? iv.scorecard : [],
          guest: Boolean(member.guestId),
        },
        kit,
        panel: panel.map((p) => (internal ? p : { name: p.name, role: p.role === 'observer' ? 'observer' : 'interviewer', avatarUrl: p.avatarUrl })),
        settings: { waitingRoom: settings.waitingRoom, allowRecording: settings.allowRecording },
        codingQuestions: questions.map((q) =>
          staff
            ? q
            : {
                id: q.id,
                title: q.title,
                prompt: q.prompt,
                difficulty: q.difficulty,
                coding: q.coding
                  ? {
                      examples: q.coding.examples ?? [],
                      constraints: q.coding.constraints ?? null,
                      inputFormat: q.coding.inputFormat ?? null,
                      outputFormat: q.coding.outputFormat ?? null,
                      starterCode: q.coding.starterCode ?? {},
                      allowedLanguages: q.coding.allowedLanguages ?? [],
                    }
                  : null,
              },
        ),
      };
    });
  }

  /** The interview kit (questions + the panel's progress) shown to the panel in the room. */
  private async kitFor(tx: SqlExecutor, interviewId: string) {
    const [row] = await tx.query<{ id: string; name: string; questions: unknown[]; progress: Record<string, unknown> }>(
      `SELECT k.id, k.name, k.questions, i.kit_progress AS progress
         FROM ats_interviews i JOIN ats_interview_kits k ON k.id = i.kit_id
        WHERE i.id = $1`,
      [interviewId],
    );
    return row ?? null;
  }

  /** Counts guest joins (best effort; never blocks the join). */
  async touchGuest(guestId: string): Promise<void> {
    await this.sql
      .run((tx) => tx.query(`UPDATE ats_room_guest_links SET last_joined_at = now(), join_count = join_count + 1 WHERE id = $1`, [guestId]))
      .catch((err: unknown) => this.logger.warn({ err, guestId }, 'guest join not recorded'));
  }

  async setRoomStatus(interviewId: string, status: 'waiting' | 'live' | 'ended', by?: RoomMember) {
    await this.sql.run(async (tx) => {
      if (status === 'live') {
        const updated = await tx.query<{ id: string; workspaceId: string; applicationId: string; candidateId: string }>(
          `UPDATE ats_interviews
              SET room_status = 'live', room_started_at = COALESCE(room_started_at, now()),
                  status = CASE WHEN status = 'scheduled' THEN 'in_progress' ELSE status END, updated_at = now()
            WHERE id = $1 AND room_status <> 'live'
          RETURNING id, workspace_id AS "workspaceId", application_id AS "applicationId", candidate_id AS "candidateId"`,
          [interviewId],
        );
        const row = updated[0];
        if (row) {
          await recordEvent(tx, {
            workspaceId: row.workspaceId,
            applicationId: row.applicationId,
            candidateId: row.candidateId,
            actor: { type: by?.userId ? 'user' : 'system', id: by?.userId ?? null, name: by?.name ?? null },
            type: 'interview_started',
            data: { interviewId },
          });
        }
      } else if (status === 'ended') {
        const updated = await tx.query<{ workspaceId: string; applicationId: string; candidateId: string }>(
          `UPDATE ats_interviews
              SET room_status = 'ended', room_ended_at = now(),
                  status = CASE WHEN status IN ('scheduled','in_progress') THEN 'completed' ELSE status END, updated_at = now()
            WHERE id = $1 AND room_status <> 'ended'
          RETURNING workspace_id AS "workspaceId", application_id AS "applicationId", candidate_id AS "candidateId"`,
          [interviewId],
        );
        const row = updated[0];
        if (row) {
          await recordEvent(tx, {
            workspaceId: row.workspaceId,
            applicationId: row.applicationId,
            candidateId: row.candidateId,
            actor: { type: by?.userId ? 'user' : 'system', id: by?.userId ?? null, name: by?.name ?? null },
            type: 'interview_completed',
            data: { interviewId },
          });
        }
      } else {
        await tx.query(`UPDATE ats_interviews SET room_status = 'waiting', updated_at = now() WHERE id = $1 AND room_status = 'idle'`, [interviewId]);
      }
    });
  }

  // --- Chat --------------------------------------------------------------------

  async addMessage(member: RoomMember, channel: 'all' | 'panel' | 'system', body: string): Promise<RoomMessage> {
    const text = body.trim().slice(0, 4000);
    if (!text) throw new ValidationError({ body: 'Message is empty' });
    if (channel === 'panel' && member.role === 'candidate') throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Panel chat is for interviewers only');
    const id = randomUUID();
    const kind = channel === 'all' ? 'chat' : channel;
    const senderType = member.role === 'candidate' ? 'candidate' : channel === 'system' ? 'system' : 'user';
    const [row] = await this.sql.run((tx) =>
      tx.query<{ createdAt: string }>(
        `INSERT INTO ats_room_messages (id, interview_id, sender_type, sender_id, sender_name, kind, body)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING created_at AS "createdAt"`,
        [id, member.interviewId, senderType, member.userId, member.name, kind, text],
      ),
    );
    return { id, channel, senderType, senderId: member.userId, senderName: member.name, body: text, createdAt: row?.createdAt ?? new Date().toISOString() };
  }

  async messages(interviewId: string, role: RoomRole): Promise<RoomMessage[]> {
    const rows = await this.sql.read((tx) =>
      tx.query<RoomMessage & { kind: string }>(
        `SELECT id, kind, sender_type AS "senderType", sender_id AS "senderId", COALESCE(sender_name, 'Candidate') AS "senderName", body, file, created_at AS "createdAt"
           FROM ats_room_messages WHERE interview_id = $1 ${role === 'candidate' ? `AND kind IN ('chat','system')` : ''}
          ORDER BY created_at ASC LIMIT 500`,
        [interviewId],
      ),
    );
    return rows.map(({ kind, ...m }) => ({ ...m, channel: kind === 'chat' ? 'all' : (kind as 'panel' | 'system') }));
  }

  // --- Private notes ---------------------------------------------------------------

  async note(member: RoomMember) {
    if (!member.userId) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Notes are for interviewers only');
    const [row] = await this.sql.read((tx) =>
      tx.query<{ body: string; updatedAt: string }>(
        `SELECT body, updated_at AS "updatedAt" FROM ats_interview_notes WHERE interview_id = $1 AND author_id = $2`,
        [member.interviewId, member.userId],
      ),
    );
    return row ?? { body: '', updatedAt: null };
  }

  async saveNote(member: RoomMember, body: string) {
    if (!member.userId) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Notes are for interviewers only');
    const [row] = await this.sql.run((tx) =>
      tx.query<{ updatedAt: string }>(
        `INSERT INTO ats_interview_notes (interview_id, author_id, body) VALUES ($1,$2,$3)
         ON CONFLICT (interview_id, author_id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
         RETURNING updated_at AS "updatedAt"`,
        [member.interviewId, member.userId, body.slice(0, 100_000)],
      ),
    );
    return { updatedAt: row?.updatedAt ?? new Date().toISOString() };
  }

  // --- Collaborative code ------------------------------------------------------------

  async codeSession(interviewId: string) {
    return this.sql.run(async (tx) => {
      const iv = await this.interview(tx, interviewId);
      await tx.query(
        `INSERT INTO ats_code_sessions (id, workspace_id, interview_id, question_id, language)
         VALUES ($1,$2,$3,$4,'javascript')
         ON CONFLICT (interview_id) WHERE interview_id IS NOT NULL DO NOTHING`,
        [randomUUID(), iv.workspaceId, interviewId, iv.codingQuestionIds[0] ?? null],
      );
      const [row] = await tx.query<{ id: string; workspaceId: string; language: string; questionId: string | null; ydoc: Buffer | null; files: { path: string; content: string }[] }>(
        `SELECT id, workspace_id AS "workspaceId", language, question_id AS "questionId", ydoc, files FROM ats_code_sessions WHERE interview_id = $1`,
        [interviewId],
      );
      if (!row) throw new NotFoundError('Code session');
      return row;
    });
  }

  async persistCode(sessionId: string, state: { ydoc: Uint8Array; files: { path: string; content: string }[]; language: string | null; questionId: string | null }) {
    await this.sql.run((tx) =>
      tx.query(
        `UPDATE ats_code_sessions
            SET ydoc = $2, files = $3, language = COALESCE($4, language), question_id = COALESCE($5::uuid, question_id), updated_at = now()
          WHERE id = $1`,
        [sessionId, Buffer.from(state.ydoc), json(state.files), state.language, state.questionId],
      ),
    );
  }

  async snapshot(sessionId: string, label: string, files: { path: string; content: string }[], by: RoomMember) {
    const id = randomUUID();
    await this.sql.run((tx) =>
      tx.query(`INSERT INTO ats_code_snapshots (id, session_id, label, files, created_by) VALUES ($1,$2,$3,$4,$5)`, [
        id,
        sessionId,
        label.trim().slice(0, 120) || 'Snapshot',
        json(files),
        by.name,
      ]),
    );
    return { id, label, createdAt: new Date().toISOString(), createdBy: by.name };
  }

  async codeHistory(member: RoomMember) {
    if (member.role === 'candidate') throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Not available');
    return this.sql.read(async (tx) => {
      const [session] = await tx.query<{ id: string; language: string; files: unknown; questionId: string | null; updatedAt: string }>(
        `SELECT id, language, files, question_id AS "questionId", updated_at AS "updatedAt" FROM ats_code_sessions WHERE interview_id = $1`,
        [member.interviewId],
      );
      if (!session) return { session: null, snapshots: [], executions: [] };
      const snapshots = await tx.query(
        `SELECT id, label, files, created_by AS "createdBy", created_at AS "createdAt" FROM ats_code_snapshots WHERE session_id = $1 ORDER BY created_at DESC LIMIT 100`,
        [session.id],
      );
      const executions = await tx.query(
        `SELECT id, language, mode, status, passed, total, time_ms AS "timeMs", memory_kb AS "memoryKb", actor_type AS "actorType", created_at AS "createdAt"
           FROM ats_code_executions WHERE interview_id = $1 ORDER BY created_at DESC LIMIT 100`,
        [member.interviewId],
      );
      return { session, snapshots, executions };
    });
  }

  async runCode(member: RoomMember, sessionId: string, questionId: string | null, req: RunRequest): Promise<ExecutionSummary> {
    const question = questionId
      ? (await this.sql.read((tx) => tx.query<QuestionRow>(`${QUESTION_SELECT} WHERE q.id = $1 AND q.workspace_id = $2`, [questionId, member.workspaceId])))[0] ?? null
      : null;
    return this.code.execute(
      {
        workspaceId: member.workspaceId,
        actorType: member.role === 'candidate' ? 'candidate' : 'user',
        actorId: member.userId,
        interviewId: member.interviewId,
        sessionId,
        audience: 'staff',
      },
      req,
      question,
    );
  }

  // --- Recordings --------------------------------------------------------------------

  async requestRecording(member: RoomMember) {
    if (member.role !== 'host') throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the host can record');
    if (!this.objects) throw new ConflictError('RECORDING_UNAVAILABLE', 'Recording storage is not configured');
    return this.sql.run(async (tx) => {
      const iv = await this.interview(tx, member.interviewId);
      const settings = await this.settings(tx, iv.workspaceId);
      if (!settings.allowRecording || !iv.recordingEnabled) throw new ConflictError('RECORDING_DISABLED', 'Recording is turned off for this interview');
      const [active] = await tx.query<{ id: string }>(
        `SELECT id FROM ats_recordings WHERE interview_id = $1 AND status IN ('pending_consent','recording') LIMIT 1`,
        [iv.id],
      );
      if (active) return { id: active.id, existing: true };
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_recordings (id, workspace_id, interview_id, started_by, retention_until)
         VALUES ($1,$2,$3,$4, current_date + $5::int)`,
        [id, iv.workspaceId, iv.id, member.userId, settings.recordingRetentionDays],
      );
      await audit(tx, { workspaceId: iv.workspaceId, actor: { type: 'user', id: member.userId, name: member.name }, entity: 'recording', entityId: id, action: 'requested', data: { interviewId: iv.id } });
      return { id, existing: false };
    });
  }

  /** Stores a participant's answer; returns the new status once everyone required has answered. */
  async consent(member: RoomMember, recordingId: string, accept: boolean, required: number) {
    return this.sql.run(async (tx) => {
      const [rec] = await tx.query<{ id: string; status: string; consents: { key: string; name: string; role: string; accept: boolean; at: string }[] }>(
        `SELECT id, status, consents FROM ats_recordings WHERE id = $1 AND interview_id = $2 FOR UPDATE`,
        [recordingId, member.interviewId],
      );
      if (!rec) throw new NotFoundError('Recording', recordingId);
      if (rec.status !== 'pending_consent') return { status: rec.status, consents: rec.consents };
      const key = memberKey(member);
      const consents = [...rec.consents.filter((c) => c.key !== key), { key, name: member.name, role: member.role, accept, at: new Date().toISOString() }];
      let status = 'pending_consent';
      if (!accept) status = 'declined';
      else if (consents.filter((c) => c.accept).length >= required && consents.some((c) => c.role === 'candidate' && c.accept)) status = 'recording';
      await tx.query(
        `UPDATE ats_recordings SET consents = $2, status = $3, started_at = CASE WHEN $3 = 'recording' THEN now() ELSE started_at END WHERE id = $1`,
        [rec.id, json(consents), status],
      );
      return { status, consents };
    });
  }

  async stopRecording(member: RoomMember, recordingId: string) {
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_recordings SET ended_at = COALESCE(ended_at, now()) WHERE id = $1 AND interview_id = $2`, [recordingId, member.interviewId]),
    );
  }

  private async staffRecording(tx: SqlExecutor, actor: Actor, workspaceId: string, recordingId: string, level: number) {
    const [rec] = await tx.query<{
      id: string;
      interviewId: string;
      status: string;
      chunks: { index: number; objectKey: string; size: number }[];
      startedBy: string;
      mimeType: string | null;
      applicationId: string;
    }>(
      `SELECT r.id, r.interview_id AS "interviewId", r.status, r.chunks, r.started_by AS "startedBy", r.mime_type AS "mimeType", i.application_id AS "applicationId"
         FROM ats_recordings r JOIN ats_interviews i ON i.id = r.interview_id
        WHERE r.id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL`,
      [recordingId, workspaceId],
    );
    if (!rec) throw new NotFoundError('Recording', recordingId);
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
    this.access.require(scope, RECRUIT_SLUGS.interviews, level);
    await this.access.requireApplication(tx, scope, rec.applicationId);
    return rec;
  }

  async uploadChunk(actor: Actor, workspaceId: string, recordingId: string, index: number, body: Buffer, mimeType: string) {
    if (!this.objects) throw new ConflictError('RECORDING_UNAVAILABLE', 'Recording storage is not configured');
    if (!Buffer.isBuffer(body) || body.length === 0) throw new ValidationError({ body: 'Empty chunk' });
    if (body.length > MAX_CHUNK_BYTES) throw new ValidationError({ body: 'Chunk is too large' });
    if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNKS) throw new ValidationError({ index: 'Invalid chunk index' });
    const rec = await this.sql.read((tx) => this.staffRecording(tx, actor, workspaceId, recordingId, AccessLevel.READ));
    if (rec.startedBy !== actor.userId) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the person recording can upload it');
    if (rec.status !== 'recording') throw new ConflictError('RECORDING_NOT_ACTIVE', 'This recording is not active');
    const stored = await this.objects.put({
      namespace: 'recruit-recordings',
      workspaceId,
      fileName: `${recordingId}-${String(index).padStart(4, '0')}.bin`,
      mimeType: 'application/octet-stream',
      body,
    });
    await this.sql.run((tx) =>
      tx.query(
        `UPDATE ats_recordings
            SET chunks = (SELECT COALESCE(jsonb_agg(c), '[]'::jsonb) FROM jsonb_array_elements(chunks) c WHERE (c->>'index')::int <> $2) || jsonb_build_array($3::jsonb),
                mime_type = COALESCE(mime_type, $4), size_bytes = COALESCE(size_bytes, 0) + $5
          WHERE id = $1`,
        [recordingId, index, json({ index, objectKey: stored.objectKey, size: body.length }), mimeType.startsWith('video/') || mimeType.startsWith('audio/') ? mimeType.split(';')[0] : 'video/webm', body.length],
      ),
    );
    return { ok: true, index };
  }

  async completeRecording(actor: Actor, workspaceId: string, recordingId: string, durationSeconds: number | null) {
    return this.sql.run(async (tx) => {
      const rec = await this.staffRecording(tx, actor, workspaceId, recordingId, AccessLevel.READ);
      if (rec.startedBy !== actor.userId) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the person recording can finish it');
      const status = rec.chunks.length ? 'uploaded' : 'failed';
      await tx.query(
        `UPDATE ats_recordings SET status = $2, ended_at = COALESCE(ended_at, now()), duration_seconds = $3, storage_key = $4 WHERE id = $1`,
        [recordingId, status, durationSeconds, rec.chunks.length ? `chunks:${rec.chunks.length}` : null],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'recording', entityId: recordingId, action: status, data: { chunks: rec.chunks.length } });
      return { status };
    });
  }

  async listRecordings(actor: Actor, workspaceId: string, interviewId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const iv = await this.interview(tx, interviewId);
      if (iv.workspaceId !== workspaceId) throw new NotFoundError('Interview', interviewId);
      await this.access.requireApplication(tx, scope, iv.applicationId);
      return tx.query(
        `SELECT r.id, r.status, r.mime_type AS "mimeType", r.size_bytes::float AS "sizeBytes", r.duration_seconds AS "durationSeconds",
                r.consents, r.retention_until AS "retentionUntil", r.started_at AS "startedAt", r.ended_at AS "endedAt",
                trim(concat_ws(' ', u.first_name, u.last_name)) AS "startedByName"
           FROM ats_recordings r JOIN core_users u ON u.id = r.started_by
          WHERE r.interview_id = $1 AND r.deleted_at IS NULL ORDER BY r.created_at DESC`,
        [interviewId],
      );
    });
  }

  /** Streams the chunks in order as a single media file; every view is logged. */
  async openRecording(actor: Actor, workspaceId: string, recordingId: string): Promise<{ stream: Readable; contentType: string; fileName: string }> {
    if (!this.objects) throw new ConflictError('RECORDING_UNAVAILABLE', 'Recording storage is not configured');
    const rec = await this.sql.run(async (tx) => {
      const rec = await this.staffRecording(tx, actor, workspaceId, recordingId, AccessLevel.READ);
      if (rec.status !== 'uploaded') throw new ConflictError('RECORDING_NOT_READY', 'This recording is not available');
      await tx.query(`INSERT INTO ats_recording_access_log (id, recording_id, user_id, action) VALUES ($1,$2,$3,'viewed')`, [randomUUID(), recordingId, actor.userId]);
      return rec;
    });
    const objects = this.objects;
    const chunks = [...rec.chunks].sort((a, b) => a.index - b.index);
    const out = new PassThrough();
    void (async () => {
      try {
        for (const chunk of chunks) {
          const part = await objects.getStream(chunk.objectKey);
          if (!part) continue;
          for await (const data of part.stream) {
            if (!out.write(data)) await new Promise((r) => out.once('drain', r));
          }
        }
        out.end();
      } catch (error) {
        this.logger.error({ err: error, recordingId }, 'recording stream failed');
        out.destroy(error instanceof Error ? error : new Error('stream failed'));
      }
    })();
    const ext = (rec.mimeType ?? 'video/webm').includes('mp4') ? 'mp4' : 'webm';
    return { stream: out, contentType: rec.mimeType ?? 'video/webm', fileName: `interview-recording-${recordingId.slice(0, 8)}.${ext}` };
  }

  async deleteRecording(actor: Actor, workspaceId: string, recordingId: string) {
    const rec = await this.sql.run(async (tx) => {
      const rec = await this.staffRecording(tx, actor, workspaceId, recordingId, AccessLevel.DELETE);
      await tx.query(`UPDATE ats_recordings SET status = 'deleted', deleted_at = now() WHERE id = $1`, [recordingId]);
      await tx.query(`INSERT INTO ats_recording_access_log (id, recording_id, user_id, action) VALUES ($1,$2,$3,'deleted')`, [randomUUID(), recordingId, actor.userId]);
      return rec;
    });
    await this.purgeChunks(rec.chunks);
    return { ok: true };
  }

  private async purgeChunks(chunks: { objectKey: string }[]) {
    if (!this.objects) return;
    for (const c of chunks) await this.objects.remove(c.objectKey).catch(() => undefined);
  }

  /** Enforces the workspace retention policy. */
  async retentionTick() {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; chunks: { objectKey: string }[] }>(
        `SELECT id, chunks FROM ats_recordings WHERE deleted_at IS NULL AND retention_until IS NOT NULL AND retention_until < current_date LIMIT 50`,
      ),
    );
    for (const rec of due) {
      await this.purgeChunks(rec.chunks);
      await this.sql.run((tx) => tx.query(`UPDATE ats_recordings SET status = 'deleted', deleted_at = now(), chunks = '[]'::jsonb WHERE id = $1`, [rec.id]));
    }
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_recordings SET status = 'failed' WHERE status IN ('pending_consent','recording') AND created_at < now() - interval '12 hours'`),
    );
  }
}
