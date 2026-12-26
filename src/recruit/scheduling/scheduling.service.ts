import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import type { AppConfig } from '../../config/app-config.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { staffPageUrl } from '../application-core.js';
import { type ActorRef, escapeHtml, hashToken, json, RECRUIT_SLUGS, randomToken, recordEvent, uniqueStrings, userName } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import type { availabilityBody, cancelBody, interviewBody, interviewListQuery, rescheduleBody, schedulingLinkBody, slotQuery } from '../schemas.js';
import type { RoomTokens } from './room-token.js';
import { DEFAULT_WEEKLY, findSlots, type InterviewerCalendar, type Slot, suggestSlots, type WeeklyWindow } from './slots.js';
import { addDaysYmd, buildIcs, calendarLinks, formatWhen, isValidTimezone, localParts, overlaps, safeTimezone, zonedToUtc } from './time.js';

const EXTERNAL_CALENDAR_LABELS: Record<string, string> = { google: 'Google Calendar', microsoft: 'Microsoft Outlook' };
const STAGE_ORDER = ['applied', 'screening', 'review', 'shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer', 'hired'];

type InterviewRow = {
  id: string;
  workspaceId: string;
  organizationId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  jobTitle: string;
  title: string;
  type: string;
  format: string;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  timezone: string;
  durationMinutes: number;
  bufferMinutes: number;
  location: string | null;
  instructions: string | null;
  candidateResponse: string;
  allowReschedule: boolean;
  recordingEnabled: boolean;
  codingEnabled: boolean;
  codingQuestionIds: string[];
  scorecard: unknown[];
  joinSalt: string | null;
  roomStatus: string;
  organizerId: string;
  organizerName: string;
  cancelReason: string | null;
  remindersSent: Record<string, string>;
  updatedAt: string;
  candidateName: string;
  candidateEmail: string;
  candidateAccountId: string | null;
  roundKey: string | null;
  kitId: string | null;
};

export const INTERVIEW_SELECT = `
  SELECT i.id, i.workspace_id AS "workspaceId", j.organization_id AS "organizationId", i.application_id AS "applicationId",
         i.candidate_id AS "candidateId", i.job_id AS "jobId", j.title AS "jobTitle", i.title, i.type, i.format, i.status,
         i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone, i.duration_minutes AS "durationMinutes", i.buffer_minutes AS "bufferMinutes",
         i.location, i.instructions, i.candidate_response AS "candidateResponse", i.allow_reschedule AS "allowReschedule",
         i.recording_enabled AS "recordingEnabled", i.coding_enabled AS "codingEnabled", i.coding_question_ids AS "codingQuestionIds",
         i.scorecard, i.join_token_hash AS "joinSalt", i.room_status AS "roomStatus", i.organizer_id AS "organizerId",
         trim(concat_ws(' ', ou.first_name, ou.last_name)) AS "organizerName", i.cancel_reason AS "cancelReason",
         i.reminders_sent AS "remindersSent", i.updated_at AS "updatedAt", i.round_key AS "roundKey", i.kit_id AS "kitId",
         trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", c.email AS "candidateEmail", c.account_id AS "candidateAccountId"
    FROM ats_interviews i
    JOIN ats_jobs j ON j.id = i.job_id
    JOIN ats_candidates c ON c.id = i.candidate_id
    JOIN core_users ou ON ou.id = i.organizer_id`;

function mailAddress(from: string): string {
  return from.match(/<([^>]+)>/)?.[1] ?? from;
}

export class SchedulingService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    private readonly tokens: RoomTokens,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  private url(path: string): string {
    return `${this.config.frontendUrl.replace(/\/$/, '')}${path}`;
  }

  candidateRoomLink(interview: { id: string; joinSalt: string | null }): string {
    return this.url(`/interview/${interview.id}?t=${this.tokens.token(interview.id, interview.joinSalt ?? '')}`);
  }

  staffRoomLink(interview: { id: string }): string {
    return this.url(`/interview/${interview.id}`);
  }

  // --- Calendars -------------------------------------------------------------------

  async loadCalendars(tx: SqlExecutor, workspaceId: string, userIds: string[], from: Date, to: Date, excludeInterviewId?: string): Promise<InterviewerCalendar[]> {
    if (userIds.length === 0) return [];
    const users = await tx.query<{ id: string; name: string; userTz: string | null; tz: string | null; weekly: WeeklyWindow[] | null; buffer: number | null; maxPerDay: number | null }>(
      `SELECT u.id, trim(concat_ws(' ', u.first_name, u.last_name)) AS name, u.timezone AS "userTz", a.timezone AS tz, a.weekly,
              a.buffer_minutes AS buffer, a.max_per_day AS "maxPerDay"
         FROM core_users u LEFT JOIN ats_availability a ON a.user_id = u.id AND a.workspace_id = $1
        WHERE u.id = ANY($2::uuid[])`,
      [workspaceId, userIds],
    );
    const busy = await tx.query<{ userId: string; start: string; end: string; source: string }>(
      `SELECT user_id AS "userId", starts_at AS start, ends_at AS "end", source FROM ats_busy_blocks
        WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND ends_at > $3 AND starts_at < $4`,
      [workspaceId, userIds, from.toISOString(), to.toISOString()],
    );
    const interviews = await tx.query<{ userId: string; start: string; end: string; buffer: number }>(
      `SELECT p.user_id AS "userId", i.starts_at AS start, i.ends_at AS "end", i.buffer_minutes AS buffer
         FROM ats_interview_participants p JOIN ats_interviews i ON i.id = p.interview_id
        WHERE p.user_id = ANY($1::uuid[]) AND i.status IN ('scheduled','in_progress') AND i.starts_at IS NOT NULL
          AND i.ends_at > $2 AND i.starts_at < $3 AND ($4::uuid IS NULL OR i.id <> $4)`,
      [userIds, new Date(from.getTime() - 86_400_000).toISOString(), new Date(to.getTime() + 86_400_000).toISOString(), excludeInterviewId ?? null],
    );
    const leaves = await tx.query<{ userId: string; startDate: string; endDate: string }>(
      `SELECT e.user_id AS "userId", to_char(l.start_date, 'YYYY-MM-DD') AS "startDate", to_char(l.end_date, 'YYYY-MM-DD') AS "endDate"
         FROM peo_leave_requests l JOIN peo_employees e ON e.id = l.employee_id
        WHERE e.workspace_id = $1 AND e.user_id = ANY($2::uuid[]) AND l.status = 'approved'
          AND l.end_date >= $3::date AND l.start_date <= $4::date`,
      [workspaceId, userIds, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)],
    );
    return users.map((u) => {
      const tz = safeTimezone(u.tz ?? u.userTz);
      const leaveBlocks = leaves
        .filter((l) => l.userId === u.id)
        .map((l) => ({ start: zonedToUtc(l.startDate, 0, tz).getTime(), end: zonedToUtc(addDaysYmd(l.endDate, 1), 0, tz).getTime(), kind: 'leave' as const }));
      return {
        userId: u.id,
        name: u.name,
        timezone: tz,
        weekly: Array.isArray(u.weekly) && u.weekly.length > 0 ? u.weekly : DEFAULT_WEEKLY,
        hasCustomAvailability: Array.isArray(u.weekly) && u.weekly.length > 0,
        bufferMinutes: u.buffer ?? 10,
        maxPerDay: u.maxPerDay ?? 4,
        busy: [
          ...busy.filter((b) => b.userId === u.id).map((b) => ({ start: new Date(b.start).getTime(), end: new Date(b.end).getTime(), kind: 'block' as const, source: b.source })),
          ...interviews
            .filter((b) => b.userId === u.id)
            .map((b) => ({ start: new Date(b.start).getTime() - b.buffer * 60_000, end: new Date(b.end).getTime() + b.buffer * 60_000, kind: 'interview' as const })),
          ...leaveBlocks,
        ],
        interviewStarts: interviews.filter((b) => b.userId === u.id).map((b) => new Date(b.start).getTime()),
      };
    });
  }

  /** Human-readable conflicts for a proposed time, per interviewer and for the candidate. */
  async conflictsFor(
    tx: SqlExecutor,
    workspaceId: string,
    input: { startsAt: Date; durationMinutes: number; interviewerIds: string[]; candidateId?: string | null; excludeInterviewId?: string },
  ) {
    const start = input.startsAt.getTime();
    const end = start + input.durationMinutes * 60_000;
    const calendars = await this.loadCalendars(tx, workspaceId, input.interviewerIds, new Date(start - 86_400_000), new Date(end + 86_400_000), input.excludeInterviewId);
    const people = calendars.map((cal) => {
      const reasons: string[] = [];
      const warnings: string[] = [];
      for (const block of cal.busy) {
        if (!overlaps(start, end, block.start, block.end)) continue;
        reasons.push(
          block.kind === 'interview'
            ? 'Another interview (incl. buffer)'
            : block.kind === 'leave'
              ? 'On approved leave'
              : block.source && block.source !== 'manual'
                ? `Busy on ${EXTERNAL_CALENDAR_LABELS[block.source] ?? 'external calendar'}`
                : 'Marked busy',
        );
      }
      const s = localParts(new Date(start), cal.timezone);
      const e = localParts(new Date(end - 1), cal.timezone);
      const inHours = cal.weekly.some((w) => w.day === s.weekday && s.ymd === e.ymd && s.minutes >= toMin(w.start) && e.minutes + 1 <= toMin(w.end));
      if (!inHours) warnings.push(`Outside working hours (${cal.timezone})`);
      const sameDay = cal.interviewStarts.filter((t) => localParts(new Date(t), cal.timezone).ymd === s.ymd).length;
      if (sameDay >= cal.maxPerDay) warnings.push(`Already has ${sameDay} interviews that day (limit ${cal.maxPerDay})`);
      return { userId: cal.userId, name: cal.name, timezone: cal.timezone, localTime: formatWhen(new Date(start), cal.timezone), reasons: uniqueStrings(reasons), warnings };
    });
    let candidate: string[] = [];
    if (input.candidateId) {
      const rows = await tx.query<{ title: string }>(
        `SELECT title FROM ats_interviews WHERE candidate_id = $1 AND status IN ('scheduled','in_progress') AND starts_at < $3 AND ends_at > $2 AND ($4::uuid IS NULL OR id <> $4)`,
        [input.candidateId, new Date(start).toISOString(), new Date(end).toISOString(), input.excludeInterviewId ?? null],
      );
      candidate = rows.map((r) => `Candidate already has "${r.title}" at this time`);
    }
    const blocking = people.some((p) => p.reasons.length > 0) || candidate.length > 0;
    return { blocking, people, candidate };
  }

  // --- Availability ------------------------------------------------------------------

  async myAvailability(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const [row] = await tx.query<{ timezone: string; weekly: WeeklyWindow[]; bufferMinutes: number; maxPerDay: number }>(
        `SELECT a.timezone, a.weekly, a.buffer_minutes AS "bufferMinutes", a.max_per_day AS "maxPerDay" FROM ats_availability a WHERE a.workspace_id = $1 AND a.user_id = $2`,
        [workspaceId, actor.userId],
      );
      const [user] = await tx.query<{ timezone: string | null }>(`SELECT timezone FROM core_users WHERE id = $1`, [actor.userId]);
      const busy = await tx.query(
        `SELECT id, starts_at AS "startsAt", ends_at AS "endsAt", reason, source FROM ats_busy_blocks
          WHERE workspace_id = $1 AND user_id = $2 AND ends_at > now() ORDER BY starts_at LIMIT 200`,
        [workspaceId, actor.userId],
      );
      return {
        timezone: row?.timezone ?? safeTimezone(user?.timezone),
        weekly: row?.weekly?.length ? row.weekly : DEFAULT_WEEKLY,
        bufferMinutes: row?.bufferMinutes ?? 10,
        maxPerDay: row?.maxPerDay ?? 4,
        isDefault: !row,
        busy,
      };
    });
  }

  async setAvailability(actor: Actor, workspaceId: string, body: z.infer<typeof availabilityBody>) {
    if (!isValidTimezone(body.timezone)) throw new ValidationError({ timezone: 'Unknown timezone' });
    for (const w of body.weekly) if (toMin(w.end) <= toMin(w.start)) throw new ValidationError({ weekly: 'Each window must end after it starts' });
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      await tx.query(
        `INSERT INTO ats_availability (workspace_id, user_id, timezone, weekly, buffer_minutes, max_per_day, updated_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6, now())
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET timezone = EXCLUDED.timezone, weekly = EXCLUDED.weekly,
           buffer_minutes = EXCLUDED.buffer_minutes, max_per_day = EXCLUDED.max_per_day, updated_at = now()`,
        [workspaceId, actor.userId, body.timezone, json(body.weekly), body.bufferMinutes, body.maxPerDay],
      );
      return { ok: true };
    });
  }

  async addBusy(actor: Actor, workspaceId: string, body: { startsAt: string; endsAt: string; reason?: string | null }) {
    if (new Date(body.endsAt) <= new Date(body.startsAt)) throw new ValidationError({ endsAt: 'End must be after start' });
    return this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const id = randomUUID();
      await tx.query(`INSERT INTO ats_busy_blocks (id, workspace_id, user_id, starts_at, ends_at, reason) VALUES ($1,$2,$3,$4,$5,$6)`, [
        id,
        workspaceId,
        actor.userId,
        body.startsAt,
        body.endsAt,
        body.reason ?? null,
      ]);
      return { id };
    });
  }

  async removeBusy(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const [row] = await tx.query<{ connectionId: string | null }>(
        `SELECT connection_id AS "connectionId" FROM ats_busy_blocks WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
        [id, workspaceId, actor.userId],
      );
      if (!row) throw new NotFoundError('Busy block', id);
      if (row.connectionId) throw new ConflictError('BUSY_BLOCK_SYNCED', 'This block comes from a connected calendar; change it there or turn off busy sync');
      await tx.query(`DELETE FROM ats_busy_blocks WHERE id = $1`, [id]);
    });
    return { ok: true };
  }

  /** Team calendars for the scheduler view (busy only, no private details). */
  async teamAvailability(actor: Actor, workspaceId: string, userIds: string[], from: string, to: string, timezone: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const tz = safeTimezone(timezone);
      const calendars = await this.loadCalendars(tx, workspaceId, uniqueStrings(userIds).slice(0, 20), zonedToUtc(from, 0, tz), zonedToUtc(addDaysYmd(to, 1), 0, tz));
      return calendars.map((c) => ({
        userId: c.userId,
        name: c.name,
        timezone: c.timezone,
        weekly: c.weekly,
        hasCustomAvailability: c.hasCustomAvailability,
        bufferMinutes: c.bufferMinutes,
        maxPerDay: c.maxPerDay,
        busy: c.busy.map((b) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString(), kind: b.kind })),
      }));
    });
  }

  async slots(actor: Actor, workspaceId: string, query: z.infer<typeof slotQuery>) {
    const ids = uniqueStrings(query.interviewerIds.split(',').map((s) => s.trim())).slice(0, 10);
    if (ids.length === 0) throw new ValidationError({ interviewerIds: 'Pick at least one interviewer' });
    if (query.to < query.from) throw new ValidationError({ to: 'End date must be after start date' });
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const tz = safeTimezone(query.timezone);
      const calendars = await this.loadCalendars(tx, workspaceId, ids, zonedToUtc(query.from, 0, tz), zonedToUtc(addDaysYmd(query.to, 1), 0, tz), query.excludeInterviewId);
      const all = findSlots({ calendars, durationMinutes: query.durationMinutes, from: query.from, to: query.to, timezone: tz, mode: query.mode });
      return {
        timezone: tz,
        slots: all,
        suggested: suggestSlots(all, tz),
        interviewers: calendars.map((c) => ({ userId: c.userId, name: c.name, timezone: c.timezone, hasCustomAvailability: c.hasCustomAvailability })),
      };
    });
  }

  // --- Interviews ------------------------------------------------------------------------

  private async canSeeInterview(tx: SqlExecutor, scope: RecruitScope, row: { id: string; jobId: string; organizerId: string }): Promise<boolean> {
    if (this.access.isRecruiter(scope) || row.organizerId === scope.userId) return true;
    const [p] = await tx.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM ats_interview_participants WHERE interview_id = $1 AND user_id = $2) AS ok`, [row.id, scope.userId]);
    if (p?.ok) return true;
    const jobs = await this.access.visibleJobIds(tx, scope);
    return jobs === null || jobs.includes(row.jobId);
  }

  async load(tx: SqlExecutor, workspaceId: string, id: string): Promise<InterviewRow> {
    const rows = await tx.query<InterviewRow>(`${INTERVIEW_SELECT} WHERE i.id = $1 AND i.workspace_id = $2`, [id, workspaceId]);
    if (!rows[0]) throw new NotFoundError('Interview', id);
    return rows[0];
  }

  private async participants(tx: SqlExecutor, interviewId: string) {
    return tx.query<{ userId: string; role: string; response: string; name: string; email: string; timezone: string | null }>(
      `SELECT p.user_id AS "userId", p.role, p.response, trim(concat_ws(' ', u.first_name, u.last_name)) AS name, u.email, u.timezone
         FROM ats_interview_participants p JOIN core_users u ON u.id = p.user_id WHERE p.interview_id = $1 ORDER BY (p.role = 'lead') DESC, name`,
      [interviewId],
    );
  }

  private async requireManage(tx: SqlExecutor, scope: RecruitScope, interview: { jobId: string; organizerId: string }): Promise<void> {
    if (this.access.isRecruiter(scope) || interview.organizerId === scope.userId) return;
    if (this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.WRITE)) {
      const roles = await this.access.jobRoles(tx, interview.jobId, scope.userId);
      if (roles.some((r) => ['recruiter', 'hiring_manager', 'coordinator'].includes(r))) return;
    }
    throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the organizer or hiring team can change this interview');
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof interviewListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const params: unknown[] = [workspaceId, actor.userId];
      const where = ['i.workspace_id = $1'];
      const recruiter = this.access.isRecruiter(scope);
      if (query.mine === 'true' || !recruiter) {
        if (query.mine === 'true') {
          where.push(
            `(i.organizer_id = $2 OR EXISTS (SELECT 1 FROM ats_interview_participants p WHERE p.interview_id = i.id AND p.user_id = $2))`,
          );
        } else {
          const jobs = (await this.access.visibleJobIds(tx, scope)) ?? [];
          params.push(jobs);
          where.push(
            `(i.organizer_id = $2 OR EXISTS (SELECT 1 FROM ats_interview_participants p WHERE p.interview_id = i.id AND p.user_id = $2) OR i.job_id = ANY($3::uuid[]))`,
          );
        }
      }
      const add = (sql: string, value: unknown) => {
        params.push(value);
        where.push(sql.replace('?', `$${params.length}`));
      };
      if (query.from) add('(i.ends_at >= ? OR i.starts_at IS NULL)', query.from);
      if (query.to) add('(i.starts_at <= ? OR i.starts_at IS NULL)', query.to);
      if (query.status) add('i.status = ANY(string_to_array(?, \',\'))', query.status);
      if (query.jobId) add('i.job_id = ?', query.jobId);
      if (query.applicationId) add('i.application_id = ?', query.applicationId);
      const items = await tx.query(
        `SELECT i.id, i.title, i.type, i.format, i.status, i.starts_at AS "startsAt", i.ends_at AS "endsAt", i.timezone,
                i.duration_minutes AS "durationMinutes", i.candidate_response AS "candidateResponse", i.room_status AS "roomStatus",
                i.coding_enabled AS "codingEnabled", i.application_id AS "applicationId", i.candidate_id AS "candidateId",
                trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", c.photo_url AS "candidatePhoto", j.title AS "jobTitle", j.id AS "jobId",
                i.organizer_id AS "organizerId",
                COALESCE((SELECT json_agg(json_build_object('userId', p.user_id, 'role', p.role, 'name', trim(concat_ws(' ', u.first_name, u.last_name))))
                   FROM ats_interview_participants p JOIN core_users u ON u.id = p.user_id WHERE p.interview_id = i.id), '[]') AS interviewers,
                EXISTS (SELECT 1 FROM ats_feedback f WHERE f.interview_id = i.id AND f.author_id = $2 AND f.status = 'submitted') AS "myFeedbackSubmitted",
                EXISTS (SELECT 1 FROM ats_interview_participants p WHERE p.interview_id = i.id AND p.user_id = $2) AS "iAmParticipant"
           FROM ats_interviews i JOIN ats_candidates c ON c.id = i.candidate_id JOIN ats_jobs j ON j.id = i.job_id
          WHERE ${where.join(' AND ')}
          ORDER BY i.starts_at NULLS FIRST LIMIT 1000`,
        params,
      );
      return { items, canSchedule: this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.WRITE) };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.load(tx, workspaceId, id);
      if (!(await this.canSeeInterview(tx, scope, row))) throw new NotFoundError('Interview', id);
      const participants = await this.participants(tx, id);
      const [application] = await tx.query(
        `SELECT a.id, a.status, s.name AS "stageName", a.match_score::float AS "matchScore", c.headline, c.current_company AS "currentCompany",
                c.location, c.total_experience_years::float AS "experienceYears", c.skills, c.photo_url AS "photoUrl",
                (SELECT r.id FROM ats_resumes r WHERE r.id = a.resume_id) AS "resumeId"
           FROM ats_applications a JOIN ats_candidates c ON c.id = a.candidate_id JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE a.id = $1`,
        [row.applicationId],
      );
      const isParticipant = participants.some((p) => p.userId === actor.userId);
      const canManage = await this.requireManage(tx, scope, row).then(
        () => true,
        () => false,
      );
      const { joinSalt, remindersSent: _r, ...rest } = row;
      const start = row.startsAt ? new Date(row.startsAt) : null;
      return {
        ...rest,
        participants,
        application,
        isParticipant,
        isHost: canManage || participants.some((p) => p.userId === actor.userId && ['lead', 'interviewer'].includes(p.role)),
        canManage,
        roomLink: this.staffRoomLink(row),
        candidateLink: canManage && joinSalt ? this.candidateRoomLink({ id: row.id, joinSalt }) : null,
        calendar:
          start && row.endsAt
            ? calendarLinks({ title: `${row.title} — ${row.candidateName}`, start, end: new Date(row.endsAt), details: `Join: ${this.staffRoomLink(row)}`, location: row.location })
            : null,
        localWhen: start ? formatWhen(start, row.timezone, row.durationMinutes) : null,
        isParticipantOnly: isParticipant && !canManage,
      };
    });
  }

  private async advanceToInterviewStage(tx: SqlExecutor, workspaceId: string, applicationId: string, actor: ActorRef): Promise<void> {
    const [app] = await tx.query<{ jobId: string; candidateId: string; stageId: string; category: string; status: string }>(
      `SELECT a.job_id AS "jobId", a.candidate_id AS "candidateId", a.stage_id AS "stageId", s.category, a.status
         FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE a.id = $1`,
      [applicationId],
    );
    if (!app || app.status !== 'active' || STAGE_ORDER.indexOf(app.category) >= STAGE_ORDER.indexOf('interview')) return;
    const [stage] = await tx.query<{ id: string; name: string }>(
      `SELECT id, name FROM ats_pipeline_stages WHERE job_id = $1 AND category = 'interview' AND deleted_at IS NULL ORDER BY position LIMIT 1`,
      [app.jobId],
    );
    if (!stage) return;
    await tx.query(`UPDATE ats_applications SET stage_id = $2, stage_changed_at = now(), updated_at = now() WHERE id = $1`, [applicationId, stage.id]);
    await recordEvent(tx, { workspaceId, applicationId, candidateId: app.candidateId, actor, type: 'stage_changed', fromStageId: app.stageId, toStageId: stage.id, data: { stageName: stage.name, automatic: true } });
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof interviewBody>) {
    if (!isValidTimezone(body.timezone)) throw new ValidationError({ timezone: 'Unknown timezone' });
    const startsAt = new Date(body.startsAt);
    if (startsAt.getTime() < Date.now() - 5 * 60_000) throw new ValidationError({ startsAt: 'Pick a time in the future' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      this.access.require(scope, RECRUIT_SLUGS.interviews, AccessLevel.WRITE, 'You cannot schedule interviews');
      const app = await this.access.requireApplication(tx, scope, body.applicationId);
      await this.access.requireJobManager(tx, scope, app.jobId);
      if (app.status !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'This application is not active');
      const interviewerIds = uniqueStrings(body.interviewers.map((i) => i.userId));
      await this.assertMembers(tx, workspaceId, interviewerIds);
      const conflicts = await this.conflictsFor(tx, workspaceId, { startsAt, durationMinutes: body.durationMinutes, interviewerIds, candidateId: app.candidateId });
      if (conflicts.blocking && !body.force) throw new ConflictError('SCHEDULE_CONFLICT', 'There are scheduling conflicts', { conflicts });

      const id = randomUUID();
      const salt = this.tokens.newSalt();
      const endsAt = new Date(startsAt.getTime() + body.durationMinutes * 60_000);
      const [job] = await tx.query<{ scorecard: unknown[]; plan: { id: string; criteria: unknown[] }[] }>(`SELECT scorecard, interview_plan AS plan FROM ats_jobs WHERE id = $1`, [app.jobId]);
      const roundCriteria = body.roundKey ? job?.plan?.find((r) => r.id === body.roundKey)?.criteria : undefined;
      const scorecard = body.scorecard ?? (roundCriteria && roundCriteria.length > 0 ? roundCriteria : (job?.scorecard ?? []));
      await tx.query(
        `INSERT INTO ats_interviews (id, workspace_id, application_id, candidate_id, job_id, round_key, title, type, format, status, starts_at, ends_at,
            timezone, duration_minutes, buffer_minutes, location, instructions, allow_reschedule, recording_enabled, coding_enabled,
            coding_question_ids, scorecard, join_token_hash, organizer_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'scheduled',$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22,$23)`,
        [
          id,
          workspaceId,
          app.id,
          app.candidateId,
          app.jobId,
          body.roundKey ?? null,
          body.title,
          body.type,
          body.format,
          startsAt.toISOString(),
          endsAt.toISOString(),
          body.timezone,
          body.durationMinutes,
          body.bufferMinutes,
          body.location ?? null,
          body.instructions ?? null,
          body.allowReschedule,
          body.recordingEnabled,
          body.codingEnabled,
          body.codingQuestionIds,
          json(scorecard),
          salt,
          actor.userId,
        ],
      );
      for (const p of body.interviewers) {
        await tx.query(`INSERT INTO ats_interview_participants (interview_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, p.userId, p.role]);
      }
      const actorRef: ActorRef = { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) };
      await recordEvent(tx, { workspaceId, applicationId: app.id, candidateId: app.candidateId, actor: actorRef, type: 'interview_scheduled', data: { interviewId: id, title: body.title, startsAt: startsAt.toISOString() } });
      await this.advanceToInterviewStage(tx, workspaceId, app.id, actorRef);
      const row = await this.load(tx, workspaceId, id);
      if (body.notify) await this.sendInvites(tx, row, 'invite');
      await this.notifyInterviewers(tx, row, `You're interviewing ${row.candidateName}`, actor.userId);
      return { id, conflicts };
    });
  }

  private async assertMembers(tx: SqlExecutor, workspaceId: string, userIds: string[]): Promise<void> {
    const rows = await tx.query<{ id: string }>(`SELECT user_id AS id FROM core_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`, [workspaceId, userIds]);
    if (rows.length !== userIds.length) throw new ValidationError({ interviewers: 'Every interviewer must be a member of this workspace' });
  }

  async update(
    actor: Actor,
    workspaceId: string,
    id: string,
    body: { title?: string; instructions?: string | null; location?: string | null; type?: string; format?: string; interviewers?: { userId: string; role: string }[]; codingEnabled?: boolean; codingQuestionIds?: string[]; recordingEnabled?: boolean; allowReschedule?: boolean; scorecard?: unknown[] },
  ) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.load(tx, workspaceId, id);
      await this.requireManage(tx, scope, row);
      if (['completed', 'cancelled'].includes(row.status)) throw new ConflictError('INTERVIEW_CLOSED', 'This interview is closed');
      await tx.query(
        `UPDATE ats_interviews SET title = COALESCE($2, title), instructions = CASE WHEN $3::boolean THEN $4 ELSE instructions END,
                location = CASE WHEN $5::boolean THEN $6 ELSE location END, type = COALESCE($7, type), format = COALESCE($8, format),
                coding_enabled = COALESCE($9, coding_enabled), coding_question_ids = COALESCE($10, coding_question_ids),
                recording_enabled = COALESCE($11, recording_enabled), allow_reschedule = COALESCE($12, allow_reschedule),
                scorecard = COALESCE($13::jsonb, scorecard), updated_at = now()
          WHERE id = $1`,
        [
          id,
          body.title ?? null,
          body.instructions !== undefined,
          body.instructions ?? null,
          body.location !== undefined,
          body.location ?? null,
          body.type ?? null,
          body.format ?? null,
          body.codingEnabled ?? null,
          body.codingQuestionIds ?? null,
          body.recordingEnabled ?? null,
          body.allowReschedule ?? null,
          body.scorecard ? json(body.scorecard) : null,
        ],
      );
      if (body.interviewers) {
        const ids = uniqueStrings(body.interviewers.map((i) => i.userId));
        if (ids.length === 0) throw new ValidationError({ interviewers: 'Keep at least one interviewer' });
        await this.assertMembers(tx, workspaceId, ids);
        const before = (await this.participants(tx, id)).map((p) => p.userId);
        await tx.query(`DELETE FROM ats_interview_participants WHERE interview_id = $1 AND NOT (user_id = ANY($2::uuid[]))`, [id, ids]);
        for (const p of body.interviewers) {
          await tx.query(
            `INSERT INTO ats_interview_participants (interview_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (interview_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
            [id, p.userId, p.role],
          );
        }
        const added = ids.filter((u) => !before.includes(u));
        const fresh = await this.load(tx, workspaceId, id);
        if (added.length > 0 && fresh.startsAt) await this.mailInterviewers(tx, fresh, 'REQUEST', added);
        for (const userId of added) {
          await this.notifier.notify(tx, { userId, workspaceId, title: `You're interviewing ${fresh.candidateName}`, kind: 'recruit.interview', actionUrl: staffPageUrl(fresh.organizationId, workspaceId, `interviews?interview=${id}`), actorId: actor.userId });
        }
      }
      return { ok: true };
    });
  }

  async reschedule(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof rescheduleBody>) {
    const startsAt = new Date(body.startsAt);
    if (startsAt.getTime() < Date.now() - 5 * 60_000) throw new ValidationError({ startsAt: 'Pick a time in the future' });
    if (body.timezone && !isValidTimezone(body.timezone)) throw new ValidationError({ timezone: 'Unknown timezone' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.load(tx, workspaceId, id);
      await this.requireManage(tx, scope, row);
      if (!['scheduled', 'pending_schedule'].includes(row.status)) throw new ConflictError('INTERVIEW_CLOSED', 'Only upcoming interviews can be rescheduled');
      const duration = body.durationMinutes ?? row.durationMinutes;
      const participants = await this.participants(tx, id);
      const conflicts = await this.conflictsFor(tx, workspaceId, { startsAt, durationMinutes: duration, interviewerIds: participants.map((p) => p.userId), candidateId: row.candidateId, excludeInterviewId: id });
      if (conflicts.blocking && !body.force) throw new ConflictError('SCHEDULE_CONFLICT', 'There are scheduling conflicts', { conflicts });
      await tx.query(
        `UPDATE ats_interviews SET starts_at = $2, ends_at = $3, duration_minutes = $4, timezone = COALESCE($5, timezone), status = 'scheduled',
                candidate_response = 'pending', reminders_sent = '{}'::jsonb, updated_at = now() WHERE id = $1`,
        [id, startsAt.toISOString(), new Date(startsAt.getTime() + duration * 60_000).toISOString(), duration, body.timezone ?? null],
      );
      await tx.query(`UPDATE ats_interview_participants SET response = 'pending' WHERE interview_id = $1`, [id]);
      await recordEvent(tx, {
        workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'interview_rescheduled',
        data: { interviewId: id, from: row.startsAt, to: startsAt.toISOString(), reason: body.reason ?? null },
      });
      const fresh = await this.load(tx, workspaceId, id);
      if (body.notify) await this.sendInvites(tx, fresh, 'reschedule');
      await this.notifyInterviewers(tx, fresh, `Rescheduled: ${fresh.title} with ${fresh.candidateName}`, actor.userId);
      return { ok: true, conflicts };
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof cancelBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.load(tx, workspaceId, id);
      await this.requireManage(tx, scope, row);
      if (['completed', 'cancelled'].includes(row.status)) throw new ConflictError('INTERVIEW_CLOSED', 'This interview is already closed');
      await tx.query(`UPDATE ats_interviews SET status = 'cancelled', cancel_reason = $2, join_token_hash = NULL, updated_at = now() WHERE id = $1`, [id, body.reason ?? null]);
      await recordEvent(tx, {
        workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'interview_cancelled',
        data: { interviewId: id, reason: body.reason ?? null },
      });
      if (body.notify && row.startsAt) await this.sendInvites(tx, { ...row, cancelReason: body.reason ?? null }, 'cancel');
      await this.notifyInterviewers(tx, row, `Cancelled: ${row.title} with ${row.candidateName}`, actor.userId);
      return { ok: true };
    });
  }

  async setStatus(actor: Actor, workspaceId: string, id: string, status: 'completed' | 'no_show' | 'scheduled') {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.load(tx, workspaceId, id);
      const participants = await this.participants(tx, id);
      const isHost = participants.some((p) => p.userId === actor.userId && ['lead', 'interviewer'].includes(p.role));
      if (!isHost) await this.requireManage(tx, scope, row);
      await tx.query(`UPDATE ats_interviews SET status = $2, room_status = CASE WHEN $2 = 'completed' THEN 'ended' ELSE room_status END, updated_at = now() WHERE id = $1`, [id, status]);
      await recordEvent(tx, {
        workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: `interview_${status}`,
        data: { interviewId: id },
      });
      return { ok: true };
    });
  }

  async conflicts(actor: Actor, workspaceId: string, body: { startsAt: string; durationMinutes: number; interviewerIds: string[]; applicationId?: string; excludeInterviewId?: string }) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      let candidateId: string | null = null;
      if (body.applicationId) candidateId = (await this.access.requireApplication(tx, scope, body.applicationId)).candidateId;
      return this.conflictsFor(tx, workspaceId, { startsAt: new Date(body.startsAt), durationMinutes: body.durationMinutes, interviewerIds: uniqueStrings(body.interviewerIds), candidateId, excludeInterviewId: body.excludeInterviewId });
    });
  }

  async ics(actor: Actor, workspaceId: string, id: string): Promise<string> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const row = await this.load(tx, workspaceId, id);
      if (!(await this.canSeeInterview(tx, scope, row))) throw new NotFoundError('Interview', id);
      if (!row.startsAt || !row.endsAt) throw new ConflictError('NOT_SCHEDULED', 'This interview has no time yet');
      return this.icsFor(row, await this.participants(tx, id), row.status === 'cancelled' ? 'CANCEL' : 'REQUEST', this.staffRoomLink(row));
    });
  }

  // --- Notifications ------------------------------------------------------------------------

  private icsFor(row: InterviewRow, participants: { name: string; email: string }[], method: 'REQUEST' | 'CANCEL', link: string): string {
    return buildIcs({
      uid: `${row.id}@zinx-recruiting`,
      method,
      sequence: Math.floor(new Date(row.updatedAt).getTime() / 1000),
      start: new Date(row.startsAt as string),
      end: new Date(row.endsAt as string),
      summary: `${row.title} — ${row.jobTitle}`,
      description: `${row.title} for ${row.jobTitle}\nCandidate: ${row.candidateName}\n${row.format === 'video' ? `Join: ${link}` : row.location ? `Location: ${row.location}` : ''}${row.instructions ? `\n\n${row.instructions}` : ''}`,
      location: row.format === 'video' ? link : row.location,
      url: row.format === 'video' ? link : null,
      organizer: { name: row.organizerName || 'Recruiting', email: mailAddress(this.config.mailFrom) },
      attendees: [{ name: row.candidateName, email: row.candidateEmail }, ...participants],
    });
  }

  private async sendInvites(tx: SqlExecutor, row: InterviewRow, kind: 'invite' | 'reschedule' | 'cancel' | 'reminder'): Promise<void> {
    if (!row.startsAt || !row.endsAt) return;
    const participants = await this.participants(tx, row.id);
    const candidateLink = this.candidateRoomLink(row);
    const start = new Date(row.startsAt);
    const links = calendarLinks({ title: `${row.title} — ${row.jobTitle}`, start, end: new Date(row.endsAt), details: candidateLink, location: row.location });
    const category = kind === 'invite' ? 'interview_invite' : kind === 'reschedule' ? 'interview_rescheduled' : kind === 'cancel' ? 'interview_cancelled' : 'interview_reminder';
    const method = kind === 'cancel' ? 'CANCEL' : 'REQUEST';
    await this.comms.send(tx, {
      workspaceId: row.workspaceId,
      category,
      applicationId: row.applicationId,
      vars: {
        interview: {
          title: row.title,
          when: formatWhen(start, row.timezone, row.durationMinutes),
          duration: `${row.durationMinutes} minutes`,
          link: row.format === 'video' ? candidateLink : (row.location ?? 'See details'),
          type: row.type,
          location: row.location ?? '',
          googleCalendar: links.google,
          outlookCalendar: links.outlook,
          reason: row.cancelReason ?? '',
        },
      },
      ics: kind === 'reminder' ? null : { method, content: this.icsFor(row, participants, method, candidateLink) },
      inApp: {
        title: kind === 'invite' ? `Interview scheduled: ${row.title}` : kind === 'reschedule' ? `Interview rescheduled: ${row.title}` : kind === 'cancel' ? `Interview cancelled: ${row.title}` : `Reminder: ${row.title}`,
        actionUrl: `/careers/me/applications/${row.applicationId}`,
        kind: 'interview',
      },
    });
    if (kind !== 'reminder') await this.mailInterviewers(tx, row, method, participants.map((p) => p.userId));
  }

  private async mailInterviewers(tx: SqlExecutor, row: InterviewRow, method: 'REQUEST' | 'CANCEL', userIds: string[]): Promise<void> {
    if (!row.startsAt) return;
    const participants = await this.participants(tx, row.id);
    const link = this.staffRoomLink(row);
    const ics = this.icsFor(row, participants, method, link);
    for (const p of participants.filter((x) => userIds.includes(x.userId))) {
      const when = formatWhen(new Date(row.startsAt), safeTimezone(p.timezone, row.timezone), row.durationMinutes);
      const subject = method === 'CANCEL' ? `Cancelled: ${row.title} with ${row.candidateName}` : `Interview: ${row.title} with ${row.candidateName}`;
      const text = `${subject}\n${row.jobTitle}\n${when}\n\n${method === 'CANCEL' ? `Reason: ${row.cancelReason ?? '—'}` : `Join: ${link}`}`;
      const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;color:#111"><p><b>${escapeHtml(subject)}</b><br>${escapeHtml(row.jobTitle)}<br>${escapeHtml(when)}</p>${
        method === 'CANCEL' ? `<p>Reason: ${escapeHtml(row.cancelReason ?? '—')}</p>` : `<p><a href="${link}">Open interview room</a></p>`
      }</div>`;
      await this.comms.outbox.enqueue(tx, {
        to: p.email,
        subject,
        text,
        html,
        ics: { method, content: ics },
        workspaceId: row.workspaceId,
        category: method === 'CANCEL' ? 'interviewer_cancel' : 'interviewer_invite',
      });
    }
  }

  private async notifyInterviewers(tx: SqlExecutor, row: InterviewRow, title: string, actorId: string | null): Promise<void> {
    const participants = await this.participants(tx, row.id);
    for (const p of participants) {
      await this.notifier.notify(tx, {
        userId: p.userId,
        workspaceId: row.workspaceId,
        title,
        body: row.startsAt ? formatWhen(new Date(row.startsAt), safeTimezone(p.timezone, row.timezone)) : undefined,
        kind: 'recruit.interview',
        actionUrl: staffPageUrl(row.organizationId, row.workspaceId, `interviews?interview=${row.id}`),
        actorId,
      });
    }
  }

  /** 24h and 1h reminders to candidates; 15-minute heads-up to interviewers. */
  async remindersTick(): Promise<{ sent: number }> {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string; window: string }>(
        `SELECT id, workspace_id AS "workspaceId",
                CASE WHEN starts_at <= now() + interval '20 minutes' THEN '15m' WHEN starts_at <= now() + interval '65 minutes' THEN '1h' ELSE '24h' END AS "window"
           FROM ats_interviews
          WHERE status = 'scheduled' AND starts_at > now() AND starts_at <= now() + interval '24 hours'
            AND NOT (reminders_sent ? (CASE WHEN starts_at <= now() + interval '20 minutes' THEN '15m' WHEN starts_at <= now() + interval '65 minutes' THEN '1h' ELSE '24h' END))
          LIMIT 200`,
      ),
    );
    let sent = 0;
    for (const item of due) {
      await this.sql.run(async (tx) => {
        const row = await this.load(tx, item.workspaceId, item.id);
        await tx.query(`UPDATE ats_interviews SET reminders_sent = reminders_sent || jsonb_build_object($2::text, now()) WHERE id = $1`, [item.id, item.window]);
        if (item.window === '15m') {
          await this.notifyInterviewers(tx, row, `Starting soon: ${row.title} with ${row.candidateName}`, null);
        } else {
          if (row.candidateResponse !== 'declined') await this.sendInvites(tx, row, 'reminder');
          if (item.window === '1h') await this.notifyInterviewers(tx, row, `In 1 hour: ${row.title} with ${row.candidateName}`, null);
        }
        sent += 1;
      });
    }
    return { sent };
  }

  // --- Self-scheduling links -----------------------------------------------------------------

  async createLink(actor: Actor, workspaceId: string, body: z.infer<typeof schedulingLinkBody>) {
    if (!isValidTimezone(body.timezone)) throw new ValidationError({ timezone: 'Unknown timezone' });
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      this.access.require(scope, RECRUIT_SLUGS.interviews, AccessLevel.WRITE, 'You cannot schedule interviews');
      const app = await this.access.requireApplication(tx, scope, body.applicationId);
      await this.access.requireJobManager(tx, scope, app.jobId);
      const ids = uniqueStrings(body.interviewerIds);
      await this.assertMembers(tx, workspaceId, ids);
      const tz = safeTimezone(body.timezone);
      const calendars = await this.loadCalendars(tx, workspaceId, ids, zonedToUtc(body.from, 0, tz), zonedToUtc(addDaysYmd(body.to, 1), 0, tz));
      const all = findSlots({ calendars, durationMinutes: body.durationMinutes, from: body.from, to: body.to, timezone: tz, mode: 'all', minNoticeMinutes: 12 * 60 });
      const offered = suggestSlots(all, tz, body.maxSlots, 4);
      if (offered.length === 0) throw new ConflictError('NO_SLOTS', 'No common free time in that range. Widen the dates or change interviewers.');
      const token = randomToken();
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_scheduling_links (id, workspace_id, application_id, token_hash, title, type, format, duration_minutes, interviewer_ids, slots,
            timezone, instructions, coding_enabled, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13, now() + make_interval(days => $14), $15)`,
        [id, workspaceId, app.id, hashToken(token), body.title, body.type, body.format, body.durationMinutes, ids, json(offered.map((s) => ({ start: s.start, end: s.end }))), tz, body.instructions ?? null, body.codingEnabled, body.expiresInDays, actor.userId],
      );
      const link = this.url(`/schedule/${token}`);
      await this.comms.send(tx, {
        workspaceId,
        category: 'self_schedule',
        applicationId: app.id,
        sentBy: actor.userId,
        vars: { schedule: { link }, interview: { title: body.title, duration: `${body.durationMinutes} minutes`, type: body.type } },
        inApp: { title: `Pick a time for: ${body.title}`, actionUrl: `/schedule/${token}`, kind: 'interview' },
      });
      await recordEvent(tx, {
        workspaceId,
        applicationId: app.id,
        candidateId: app.candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'scheduling_link_sent',
        data: { linkId: id, slots: offered.length },
      });
      return { id, link, slots: offered };
    });
  }

  async links(actor: Actor, workspaceId: string, applicationId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      await this.access.requireApplication(tx, scope, applicationId);
      return tx.query(
        `SELECT id, title, type, format, duration_minutes AS "durationMinutes", slots, timezone, expires_at AS "expiresAt", used_at AS "usedAt",
                interview_id AS "interviewId", created_at AS "createdAt" FROM ats_scheduling_links WHERE application_id = $1 ORDER BY created_at DESC`,
        [applicationId],
      );
    });
  }

  async revokeLink(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      this.access.require(scope, RECRUIT_SLUGS.interviews, AccessLevel.WRITE);
      await tx.query(`UPDATE ats_scheduling_links SET expires_at = now() WHERE id = $1 AND workspace_id = $2 AND used_at IS NULL`, [id, workspaceId]);
      return { ok: true };
    });
  }

  private async linkBy(tx: SqlExecutor, ref: { token?: string; linkId?: string; accountId?: string }) {
    const rows = await tx.query<{
      id: string;
      workspaceId: string;
      applicationId: string;
      title: string;
      type: string;
      format: string;
      durationMinutes: number;
      interviewerIds: string[];
      slots: { start: string; end: string }[];
      timezone: string;
      instructions: string | null;
      codingEnabled: boolean;
      expiresAt: string;
      usedAt: string | null;
      interviewId: string | null;
      createdBy: string;
      candidateId: string;
      candidateFirstName: string;
      jobTitle: string;
      companyName: string | null;
      companyLogo: string | null;
    }>(
      `SELECT l.id, l.workspace_id AS "workspaceId", l.application_id AS "applicationId", l.title, l.type, l.format, l.duration_minutes AS "durationMinutes",
              l.interviewer_ids AS "interviewerIds", l.slots, l.timezone, l.instructions, l.coding_enabled AS "codingEnabled", l.expires_at AS "expiresAt",
              l.used_at AS "usedAt", l.interview_id AS "interviewId", l.created_by AS "createdBy", a.candidate_id AS "candidateId",
              c.first_name AS "candidateFirstName", j.title AS "jobTitle", cp.name AS "companyName", cp.logo_url AS "companyLogo"
         FROM ats_scheduling_links l JOIN ats_applications a ON a.id = l.application_id JOIN ats_candidates c ON c.id = a.candidate_id
         JOIN ats_jobs j ON j.id = a.job_id LEFT JOIN ats_company_profiles cp ON cp.workspace_id = l.workspace_id
        WHERE ${ref.token ? 'l.token_hash = $1' : 'l.id = $1 AND a.account_id = $2'}`,
      ref.token ? [hashToken(ref.token)] : [ref.linkId, ref.accountId],
    );
    if (!rows[0]) throw new NotFoundError('Scheduling link');
    return rows[0];
  }

  /** Public view: still-free offered slots only (re-validated against live calendars). */
  async publicLink(ref: { token?: string; linkId?: string; accountId?: string }) {
    return this.sql.read(async (tx) => {
      const link = await this.linkBy(tx, ref);
      const expired = new Date(link.expiresAt) < new Date();
      let interview: { startsAt: string | null; timezone: string } | null = null;
      if (link.interviewId) {
        const [row] = await tx.query<{ startsAt: string | null; timezone: string }>(`SELECT starts_at AS "startsAt", timezone FROM ats_interviews WHERE id = $1`, [link.interviewId]);
        interview = row ?? null;
      }
      let slots: Slot[] | { start: string; end: string }[] = [];
      if (!expired && !link.usedAt) {
        const starts = link.slots.map((s) => new Date(s.start).getTime());
        const calendars = await this.loadCalendars(tx, link.workspaceId, link.interviewerIds, new Date(Math.min(...starts) - 86_400_000), new Date(Math.max(...starts) + 2 * 86_400_000));
        const minNotice = Date.now() + 2 * 3_600_000;
        slots = link.slots.filter((s) => {
          const start = new Date(s.start).getTime();
          const end = new Date(s.end).getTime();
          return start > minNotice && calendars.every((cal) => !cal.busy.some((b) => overlaps(start, end, b.start - (b.kind === 'interview' ? cal.bufferMinutes * 60_000 : 0), b.end + (b.kind === 'interview' ? cal.bufferMinutes * 60_000 : 0))));
        });
      }
      return {
        title: link.title,
        type: link.type,
        format: link.format,
        durationMinutes: link.durationMinutes,
        timezone: link.timezone,
        instructions: link.instructions,
        candidateFirstName: link.candidateFirstName,
        jobTitle: link.jobTitle,
        company: { name: link.companyName, logoUrl: link.companyLogo },
        status: link.usedAt ? 'booked' : expired ? 'expired' : 'open',
        expiresAt: link.expiresAt,
        booked: interview,
        slots,
      };
    });
  }

  async pickSlot(ref: { token?: string; linkId?: string; accountId?: string }, startsAt: string) {
    return this.sql.run(async (tx) => {
      const link = await this.linkBy(tx, ref);
      await tx.query(`SELECT id FROM ats_scheduling_links WHERE id = $1 FOR UPDATE`, [link.id]);
      if (link.usedAt) throw new ConflictError('LINK_USED', 'You have already booked a time with this link');
      if (new Date(link.expiresAt) < new Date()) throw new ConflictError('LINK_EXPIRED', 'This scheduling link has expired. Please contact the recruiter.');
      const offered = link.slots.find((s) => new Date(s.start).getTime() === new Date(startsAt).getTime());
      if (!offered) throw new ValidationError({ startsAt: 'Pick one of the offered times' });
      const start = new Date(offered.start);
      const conflicts = await this.conflictsFor(tx, link.workspaceId, { startsAt: start, durationMinutes: link.durationMinutes, interviewerIds: link.interviewerIds, candidateId: link.candidateId });
      if (conflicts.blocking) throw new ConflictError('SLOT_TAKEN', 'That time was just taken. Please pick another.');
      const id = randomUUID();
      const [job] = await tx.query<{ jobId: string; scorecard: unknown[] }>(
        `SELECT a.job_id AS "jobId", j.scorecard FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id WHERE a.id = $1`,
        [link.applicationId],
      );
      await tx.query(
        `INSERT INTO ats_interviews (id, workspace_id, application_id, candidate_id, job_id, title, type, format, status, starts_at, ends_at, timezone,
            duration_minutes, instructions, coding_enabled, scorecard, join_token_hash, organizer_id, candidate_response)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'scheduled',$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,'accepted')`,
        [
          id,
          link.workspaceId,
          link.applicationId,
          link.candidateId,
          job?.jobId,
          link.title,
          link.type,
          link.format,
          start.toISOString(),
          new Date(start.getTime() + link.durationMinutes * 60_000).toISOString(),
          link.timezone,
          link.durationMinutes,
          link.instructions,
          link.codingEnabled,
          json(job?.scorecard ?? []),
          this.tokens.newSalt(),
          link.createdBy,
        ],
      );
      for (const [index, userId] of link.interviewerIds.entries()) {
        await tx.query(`INSERT INTO ats_interview_participants (interview_id, user_id, role) VALUES ($1,$2,$3)`, [id, userId, index === 0 ? 'lead' : 'interviewer']);
      }
      await tx.query(`UPDATE ats_scheduling_links SET used_at = now(), interview_id = $2 WHERE id = $1`, [link.id, id]);
      const actorRef: ActorRef = { type: 'candidate', id: ref.accountId ?? null, name: link.candidateFirstName };
      await recordEvent(tx, { workspaceId: link.workspaceId, applicationId: link.applicationId, candidateId: link.candidateId, actor: actorRef, type: 'interview_scheduled', data: { interviewId: id, selfScheduled: true, startsAt: start.toISOString() } });
      await this.advanceToInterviewStage(tx, link.workspaceId, link.applicationId, actorRef);
      const row = await this.load(tx, link.workspaceId, id);
      await this.sendInvites(tx, row, 'invite');
      await this.notifier.notify(tx, {
        userId: link.createdBy,
        workspaceId: link.workspaceId,
        title: `${row.candidateName} booked ${row.title}`,
        body: formatWhen(start, row.timezone),
        kind: 'recruit.interview',
        actionUrl: staffPageUrl(row.organizationId, link.workspaceId, `interviews?interview=${id}`),
      });
      await this.notifyInterviewers(tx, row, `You're interviewing ${row.candidateName}`, null);
      return { interviewId: id, startsAt: start.toISOString(), when: formatWhen(start, row.timezone, row.durationMinutes) };
    });
  }

  /** Candidate-side join link for a signed-in portal user. */
  async candidateJoinLink(accountId: string, interviewId: string) {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<{ id: string; joinSalt: string | null; status: string }>(
        `SELECT i.id, i.join_token_hash AS "joinSalt", i.status FROM ats_interviews i JOIN ats_applications a ON a.id = i.application_id
          WHERE i.id = $1 AND a.account_id = $2`,
        [interviewId, accountId],
      );
      const row = rows[0];
      if (!row || !row.joinSalt || !['scheduled', 'in_progress'].includes(row.status)) throw new NotFoundError('Interview', interviewId);
      return { url: this.candidateRoomLink(row) };
    });
  }
}

function toMin(value: string): number {
  const [h, m] = value.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}
