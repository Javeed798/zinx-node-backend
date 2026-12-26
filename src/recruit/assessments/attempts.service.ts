import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { AppError } from '../../errors/app-error.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { hiringTeamIds, staffPageUrl } from '../application-core.js';
import { type ActorRef, hashToken, json, RECRUIT_SLUGS, randomToken, recordEvent, userName } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { gradeBody, integrityEventType, inviteBody, ProctoringSettings, SERVER_SIGNALS } from '../schemas.js';
import { formatWhen } from '../scheduling/time.js';
import type { CodeExecutionService, RunRequest } from './code-execution.service.js';
import type { AttemptActivity } from './behaviour.js';
import { storeFingerprints } from './integrity-analysis.service.js';
import { type IntegrityCounters, integrityRisk } from './proctoring-risk.js';
import { type AssessmentItem, QUESTION_SELECT, type QuestionRow } from './question-bank.service.js';

export type Answer = {
  choice?: string[];
  text?: string;
  code?: { language: string; files: { path: string; content: string }[] };
  file?: { storageKey: string; fileName: string; mimeType: string; sizeBytes: number };
  savedAt?: string;
};

export type BreakdownItem = {
  questionId: string;
  title: string;
  type: string;
  section: string | null;
  points: number;
  score: number | null;
  status: 'auto' | 'manual' | 'pending' | 'error' | 'unanswered';
  correct: boolean | null;
  detail: { passed: number; total: number; executionId: string; language: string } | null;
  comment: string | null;
};

export type Integrity = IntegrityCounters & {
  tabSwitches: number;
  pastes: number;
  events?: { type: string; at: string; questionId?: string | null; detail?: Record<string, number> }[];
};

export type IntegrityEventType = z.infer<typeof integrityEventType> | (typeof SERVER_SIGNALS)[number];
export const INTEGRITY_COUNTER: Record<IntegrityEventType, keyof IntegrityCounters> = {
  tab_switch: 'tabSwitches',
  paste: 'pastes',
  copy: 'copies',
  fullscreen_exit: 'fullscreenExits',
  focus_lost: 'focusLost',
  no_face: 'noFace',
  multiple_faces: 'multipleFaces',
  looking_away: 'lookingAway',
  camera_off: 'cameraOff',
  multi_screen: 'multiScreen',
  code_burst: 'codeBursts',
  devtools_open: 'devtoolsOpen',
  vm_suspected: 'vmSuspected',
  prohibited_object: 'prohibitedObjects',
  voice_detected: 'voiceDetected',
  screen_share_stopped: 'screenShareStopped',
  face_mismatch: 'faceMismatch',
  concurrent_session: 'concurrentSessions',
  network_change: 'networkChanges',
  device_change: 'deviceChanges',
};

type Permission = 'granted' | 'denied' | 'unavailable';
export type ProctoringState = {
  consent?: { camera: Permission; microphone?: Permission | null; screen?: Permission | null; at: string; screens: number | null; device: string | null };
  /** The browser session currently allowed to work on the attempt (single-session mode). */
  activeSession?: { key: string; seenAt: string };
  identity?: { verdict: 'verified' | 'mismatch' | 'unclear'; byId: string; byName: string; at: string; note: string | null };
};

export type IntegrityEntry = { type: IntegrityEventType; questionId?: string | null; detail?: Record<string, number> };

/** Adds one signal to an attempt's counters and timeline (last 200 events kept). Caller holds the row lock. */
export async function appendIntegrity(tx: SqlExecutor, row: Pick<InviteRow, 'id' | 'integrity'>, event: IntegrityEntry): Promise<Integrity> {
  const integrity: Integrity = { ...row.integrity, tabSwitches: row.integrity.tabSwitches ?? 0, pastes: row.integrity.pastes ?? 0 };
  const counter = INTEGRITY_COUNTER[event.type];
  integrity[counter] = (integrity[counter] ?? 0) + 1;
  const entry = { type: event.type, at: new Date().toISOString(), questionId: event.questionId ?? null, ...(event.detail ? { detail: event.detail } : {}) };
  integrity.events = [...(integrity.events ?? []), entry].slice(-200);
  await tx.query(`UPDATE ats_assessment_invites SET integrity = $2 WHERE id = $1`, [row.id, json(integrity)]);
  row.integrity = integrity;
  return integrity;
}

export type InviteRow = {
  id: string;
  workspaceId: string;
  organizationId: string;
  assessmentId: string;
  applicationId: string | null;
  candidateId: string;
  status: string;
  expiresAt: string;
  startedAt: string | null;
  deadlineAt: string | null;
  submittedAt: string | null;
  questionOrder: string[];
  answers: Record<string, Answer>;
  autoScore: number | null;
  manualScore: number | null;
  maxScore: number | null;
  finalScore: number | null;
  scorePct: number | null;
  breakdown: BreakdownItem[];
  integrity: Integrity;
  proctoring: ProctoringState;
  activity: AttemptActivity;
  reviewerNotes: string | null;
  gradedBy: string | null;
  gradedByName: string | null;
  gradedAt: string | null;
  createdBy: string;
  createdAt: string;
  candidateName: string;
  candidateEmail: string;
  candidateAccountId: string | null;
  jobId: string | null;
  jobTitle: string | null;
  companyName: string | null;
  assessmentName: string;
  assessmentDescription: string | null;
  kind: string;
  durationMinutes: number;
  randomize: boolean;
  pickCount: number | null;
  passScorePct: number;
  items: AssessmentItem[];
  allowedLanguages: string[];
  settings: { shuffleOptions?: boolean; showResults?: boolean; trackTabSwitches?: boolean; blockPaste?: boolean; instructions?: string | null; proctoring?: ProctoringSettings };
};

export const INVITE_SELECT = `
  SELECT i.id, i.workspace_id AS "workspaceId", w.organization_id AS "organizationId", i.assessment_id AS "assessmentId",
         i.application_id AS "applicationId", i.candidate_id AS "candidateId", i.status, i.expires_at AS "expiresAt",
         i.started_at AS "startedAt", i.deadline_at AS "deadlineAt", i.submitted_at AS "submittedAt", i.question_order AS "questionOrder",
         i.answers, i.auto_score::float AS "autoScore", i.manual_score::float AS "manualScore", i.max_score::float AS "maxScore",
         i.final_score::float AS "finalScore", i.score_pct::float AS "scorePct", i.breakdown, i.integrity, i.proctoring, i.activity, i.reviewer_notes AS "reviewerNotes",
         i.graded_by AS "gradedBy", trim(concat_ws(' ', gu.first_name, gu.last_name)) AS "gradedByName", i.graded_at AS "gradedAt",
         i.created_by AS "createdBy", i.created_at AS "createdAt",
         trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", c.email AS "candidateEmail", c.account_id AS "candidateAccountId",
         ap.job_id AS "jobId", j.title AS "jobTitle", co.name AS "companyName",
         a.name AS "assessmentName", a.description AS "assessmentDescription", a.kind, a.duration_minutes AS "durationMinutes",
         a.randomize, a.pick_count AS "pickCount", a.pass_score_pct AS "passScorePct", a.items, a.allowed_languages AS "allowedLanguages", a.settings
    FROM ats_assessment_invites i
    JOIN ats_assessments a ON a.id = i.assessment_id
    JOIN ats_candidates c ON c.id = i.candidate_id
    JOIN core_workspaces w ON w.id = i.workspace_id
    LEFT JOIN ats_applications ap ON ap.id = i.application_id
    LEFT JOIN ats_jobs j ON j.id = ap.job_id
    LEFT JOIN ats_company_profiles co ON co.workspace_id = i.workspace_id
    LEFT JOIN core_users gu ON gu.id = i.graded_by`;

export type InviteRef = ({ token: string } | { inviteId: string; accountId: string } | { inviteId: string; system: true }) & {
  /** The candidate's browser session (`x-attempt-session`); used for single-session enforcement. */
  sessionKey?: string;
};

/** A session that has not sent a heartbeat for this long no longer holds the attempt. */
export const SESSION_STALE_MS = 60_000;

/** True when another, still-live browser session holds this attempt in single-session mode. */
export function sessionReplaced(row: Pick<InviteRow, 'proctoring' | 'settings'>, sessionKey: string | undefined, now = Date.now()): boolean {
  const active = row.proctoring.activeSession;
  if (!proctoringOf(row).singleSession || !sessionKey || !active || active.key === sessionKey) return false;
  return now - Date.parse(active.seenAt) < SESSION_STALE_MS;
}

const CHOICE_TYPES = new Set(['mcq', 'multi', 'logical', 'aptitude']);
const GRACE_MS = 60_000;

function seededOrder<T extends { id: string }>(items: T[], seed: string): T[] {
  const key = (id: string) => createHash('sha1').update(`${seed}:${id}`).digest('hex');
  return [...items].sort((a, b) => (key(a.id) < key(b.id) ? -1 : 1));
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Deterministic grading for objective questions; returns null when a human (or the runner) must decide. */
export function gradeObjective(q: QuestionRow, points: number, answer: Answer | undefined): Pick<BreakdownItem, 'score' | 'status' | 'correct'> | null {
  if (!CHOICE_TYPES.has(q.type)) return null;
  const picked = new Set(answer?.choice ?? []);
  if (!picked.size) return { score: 0, status: 'unanswered', correct: false };
  const correct = new Set(q.options.filter((o) => o.correct).map((o) => o.id));
  if (q.type !== 'multi') {
    const ok = picked.size === 1 && correct.has([...picked][0] ?? '');
    return { score: ok ? points : 0, status: 'auto', correct: ok };
  }
  let hits = 0;
  let misses = 0;
  for (const id of picked) (correct.has(id) ? hits++ : misses++);
  const exact = misses === 0 && hits === correct.size;
  const fraction = correct.size ? Math.max(0, (hits - misses) / correct.size) : 0;
  return { score: round2(points * fraction), status: 'auto', correct: exact };
}

export class AssessmentAttemptsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly notifier: PeopleNotifier,
    private readonly files: PeopleFileStore,
    private readonly code: CodeExecutionService,
    private readonly logger: Logger,
  ) {}

  private link(token: string) {
    return this.comms.link(`/assessment/${token}`);
  }

  private async load(tx: SqlExecutor, where: string, params: unknown[], lock = false): Promise<InviteRow | null> {
    if (lock) await tx.query(`SELECT id FROM ats_assessment_invites i WHERE ${where} FOR UPDATE`, params);
    const [row] = await tx.query<InviteRow>(`${INVITE_SELECT} WHERE ${where}`, params);
    return row ?? null;
  }

  private async byRef(tx: SqlExecutor, ref: InviteRef, lock = false): Promise<InviteRow> {
    const row =
      'token' in ref
        ? await this.load(tx, 'i.token_hash = $1', [hashToken(ref.token)], lock)
        : 'system' in ref
          ? await this.load(tx, 'i.id = $1', [ref.inviteId], lock)
          : await this.load(
            tx,
            `i.id = $1 AND i.candidate_id IN (SELECT id FROM ats_candidates WHERE account_id = $2)`,
            [ref.inviteId, ref.accountId],
            lock,
          );
    if (!row) throw new NotFoundError('Assessment');
    return row;
  }

  private async questionsFor(tx: SqlExecutor, row: Pick<InviteRow, 'workspaceId' | 'items'>, ids?: string[]): Promise<Map<string, QuestionRow>> {
    const wanted = ids ?? row.items.map((i) => i.questionId);
    if (!wanted.length) return new Map();
    const rows = await tx.query<QuestionRow>(`${QUESTION_SELECT} WHERE q.id = ANY($1::uuid[]) AND q.workspace_id = $2`, [wanted, row.workspaceId]);
    return new Map(rows.map((q) => [q.id, q]));
  }

  private pointsFor(row: Pick<InviteRow, 'items'>, q: QuestionRow): number {
    return row.items.find((i) => i.questionId === q.id)?.points ?? q.points;
  }

  private sectionFor(row: Pick<InviteRow, 'items'>, id: string): string | null {
    return row.items.find((i) => i.questionId === id)?.section ?? null;
  }

  /** Candidate-side lookup for collaborating services (proctoring); same rules as the attempt API. */
  async attemptFor(tx: SqlExecutor, ref: InviteRef, lock = false): Promise<InviteRow> {
    return this.byRef(tx, ref, lock);
  }

  /** Staff-side lookup with the same access checks as the results page. */
  async staffAttemptFor(tx: SqlExecutor, actor: Actor, workspaceId: string, id: string, level: number = AccessLevel.READ): Promise<InviteRow> {
    return (await this.staffInvite(tx, actor, workspaceId, id, level)).row;
  }

  private async expireIfNeeded(tx: SqlExecutor, row: InviteRow): Promise<InviteRow> {
    if (row.status === 'invited' && new Date(row.expiresAt).getTime() < Date.now()) {
      await tx.query(`UPDATE ats_assessment_invites SET status = 'expired', updated_at = now() WHERE id = $1 AND status = 'invited'`, [row.id]);
      return { ...row, status: 'expired' };
    }
    return row;
  }

  // ===========================================================================
  // Staff
  // ===========================================================================

  async invite(actor: Actor, workspaceId: string, body: z.infer<typeof inviteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
      this.access.require(scope, RECRUIT_SLUGS.assessments, AccessLevel.WRITE, 'You cannot send assessments');
      const [assessment] = await tx.query<{ id: string; name: string; status: string; durationMinutes: number; itemCount: number }>(
        `SELECT id, name, status, duration_minutes AS "durationMinutes", jsonb_array_length(items) AS "itemCount"
           FROM ats_assessments WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [body.assessmentId, workspaceId],
      );
      if (!assessment) throw new NotFoundError('Assessment', body.assessmentId);
      if (assessment.status !== 'active') throw new ConflictError('ASSESSMENT_NOT_ACTIVE', 'Activate this assessment before sending it');
      if (!assessment.itemCount) throw new ConflictError('ASSESSMENT_EMPTY', 'This assessment has no questions');
      const by: ActorRef = { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) };
      const sent: { applicationId: string; inviteId: string }[] = [];
      const skipped: { applicationId: string; reason: string }[] = [];
      const expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000);

      for (const applicationId of body.applicationIds) {
        await tx.query('SAVEPOINT invite_item');
        try {
          const app = await this.access.requireApplication(tx, scope, applicationId);
          await this.access.requireJobManager(tx, scope, app.jobId);
          if (app.status !== 'active') throw new ConflictError('APPLICATION_CLOSED', 'Application is not active');
          const [open] = await tx.query<{ id: string }>(
            `SELECT id FROM ats_assessment_invites WHERE assessment_id = $1 AND application_id = $2 AND status IN ('invited','started')`,
            [assessment.id, applicationId],
          );
          if (open) throw new ConflictError('ALREADY_INVITED', 'Already has an open invite for this assessment');
          const id = randomUUID();
          const token = randomToken();
          await tx.query(
            `INSERT INTO ats_assessment_invites (id, workspace_id, assessment_id, application_id, candidate_id, token_hash, expires_at, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [id, workspaceId, assessment.id, applicationId, app.candidateId, hashToken(token), expiresAt, actor.userId],
          );
          await recordEvent(tx, {
            workspaceId,
            applicationId,
            candidateId: app.candidateId,
            actor: by,
            type: 'assessment_sent',
            data: { inviteId: id, assessmentId: assessment.id, assessmentName: assessment.name, expiresAt: expiresAt.toISOString() },
          });
          await this.moveStage(tx, workspaceId, applicationId, body.moveToStageId ?? null, 'assessment_pending', by);
          if (body.notify) {
            await this.comms.send(tx, {
              workspaceId,
              category: 'assessment_invite',
              applicationId,
              sentBy: actor.userId,
              vars: {
                assessment: {
                  name: assessment.name,
                  link: this.link(token),
                  deadline: formatWhen(expiresAt, 'UTC'),
                  duration: `${assessment.durationMinutes} minutes`,
                },
              },
              inApp: { title: `New assessment: ${assessment.name}`, actionUrl: `/careers/me/assessments/${id}`, kind: 'assessment' },
            });
          }
          await tx.query('RELEASE SAVEPOINT invite_item');
          sent.push({ applicationId, inviteId: id });
        } catch (error) {
          await tx.query('ROLLBACK TO SAVEPOINT invite_item');
          skipped.push({ applicationId, reason: error instanceof Error ? error.message : 'Failed' });
        }
      }
      return { sent, skipped };
    });
  }

  /** Moves to an explicit stage, or to the stage with `key` if the application is still earlier in the funnel. */
  private async moveStage(tx: SqlExecutor, workspaceId: string, applicationId: string, stageId: string | null, key: string, actor: ActorRef) {
    const [app] = await tx.query<{ jobId: string; candidateId: string; stageId: string; category: string; position: number; status: string }>(
      `SELECT a.job_id AS "jobId", a.candidate_id AS "candidateId", a.stage_id AS "stageId", s.category, s.position, a.status
         FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id WHERE a.id = $1`,
      [applicationId],
    );
    if (!app || app.status !== 'active') return;
    const [target] = stageId
      ? await tx.query<{ id: string; name: string; position: number; category: string }>(
          `SELECT id, name, position, category FROM ats_pipeline_stages WHERE id = $1 AND job_id = $2 AND deleted_at IS NULL`,
          [stageId, app.jobId],
        )
      : await tx.query<{ id: string; name: string; position: number; category: string }>(
          `SELECT id, name, position, category FROM ats_pipeline_stages WHERE job_id = $1 AND key = $2 AND deleted_at IS NULL LIMIT 1`,
          [app.jobId, key],
        );
    if (!target || target.id === app.stageId || ['hired', 'rejected', 'withdrawn'].includes(target.category)) return;
    if (!stageId && target.position <= app.position) return;
    await tx.query(`UPDATE ats_applications SET stage_id = $2, stage_changed_at = now(), updated_at = now() WHERE id = $1`, [applicationId, target.id]);
    await recordEvent(tx, {
      workspaceId,
      applicationId,
      candidateId: app.candidateId,
      actor,
      type: 'stage_changed',
      fromStageId: app.stageId,
      toStageId: target.id,
      data: { stageName: target.name, automatic: !stageId },
    });
  }

  async list(actor: Actor, workspaceId: string, query: { assessmentId?: string; applicationId?: string; status?: string; q?: string; page?: number; pageSize?: number }) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
      const where = ['i.workspace_id = $1'];
      const params: unknown[] = [workspaceId];
      const add = (clause: string, value: unknown) => {
        params.push(value);
        where.push(clause.replaceAll('$?', `$${params.length}`));
      };
      if (query.assessmentId) add('i.assessment_id = $?', query.assessmentId);
      if (query.applicationId) add('i.application_id = $?', query.applicationId);
      if (query.status) add('i.status = $?', query.status);
      if (query.q) add(`(c.first_name || ' ' || c.last_name ILIKE $? OR c.email ILIKE $? OR a.name ILIKE $?)`, `%${query.q}%`);
      const jobs = await this.access.visibleJobIds(tx, scope);
      if (jobs !== null) add('ap.job_id = ANY($?::uuid[])', jobs);
      const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 200);
      const page = query.page ?? 1;
      const [count] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_assessment_invites i
           JOIN ats_assessments a ON a.id = i.assessment_id JOIN ats_candidates c ON c.id = i.candidate_id
           LEFT JOIN ats_applications ap ON ap.id = i.application_id WHERE ${where.join(' AND ')}`,
        params,
      );
      const rows = await tx.query<InviteRow>(`${INVITE_SELECT} WHERE ${where.join(' AND ')} ORDER BY i.created_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params);
      return {
        items: rows.map((r) => this.staffSummary(r)),
        total: count?.n ?? 0,
        page,
        pageSize,
      };
    });
  }

  private staffSummary(r: InviteRow) {
    const pending = r.breakdown.filter((b) => b.status === 'pending' || b.status === 'error').length;
    return {
      id: r.id,
      assessmentId: r.assessmentId,
      assessmentName: r.assessmentName,
      kind: r.kind,
      applicationId: r.applicationId,
      candidateId: r.candidateId,
      candidateName: r.candidateName,
      candidateEmail: r.candidateEmail,
      jobId: r.jobId,
      jobTitle: r.jobTitle,
      status: r.status,
      expiresAt: r.expiresAt,
      startedAt: r.startedAt,
      submittedAt: r.submittedAt,
      deadlineAt: r.deadlineAt,
      scorePct: r.scorePct,
      finalScore: r.finalScore,
      maxScore: r.maxScore,
      passed: r.scorePct === null ? null : r.scorePct >= r.passScorePct,
      passScorePct: r.passScorePct,
      pendingReview: pending,
      integrity: { tabSwitches: r.integrity.tabSwitches ?? 0, pastes: r.integrity.pastes ?? 0, risk: integrityRisk(r.integrity).level },
      createdAt: r.createdAt,
    };
  }

  private async staffInvite(tx: SqlExecutor, actor: Actor, workspaceId: string, id: string, level: number = AccessLevel.READ) {
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
    this.access.require(scope, RECRUIT_SLUGS.assessments, level);
    const row = await this.load(tx, 'i.id = $1 AND i.workspace_id = $2', [id, workspaceId], level > AccessLevel.READ);
    if (!row) throw new NotFoundError('Assessment invite', id);
    if (row.applicationId) await this.access.requireApplication(tx, scope, row.applicationId);
    else if (!this.access.isRecruiter(scope)) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You cannot view this attempt');
    return { scope, row };
  }

  async detail(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const { scope, row } = await this.staffInvite(tx, actor, workspaceId, id);
      const order = row.questionOrder.length ? row.questionOrder : row.items.map((i) => i.questionId);
      const questions = await this.questionsFor(tx, row, order);
      const executions = await tx.query(
        `SELECT id, question_id AS "questionId", language, mode, status, passed, total, time_ms AS "timeMs", memory_kb AS "memoryKb", created_at AS "createdAt"
           FROM ats_code_executions WHERE invite_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [row.id],
      );
      const breakdown = new Map(row.breakdown.map((b) => [b.questionId, b]));
      return {
        ...this.staffSummary(row),
        assessmentDescription: row.assessmentDescription,
        durationMinutes: row.durationMinutes,
        reviewerNotes: row.reviewerNotes,
        gradedBy: row.gradedBy,
        gradedByName: row.gradedByName,
        gradedAt: row.gradedAt,
        autoScore: row.autoScore,
        manualScore: row.manualScore,
        integrity: row.integrity,
        risk: integrityRisk(row.integrity),
        proctoring: { settings: proctoringOf(row), consent: row.proctoring.consent ?? null },
        questions: order
          .map((qid) => questions.get(qid))
          .filter((q): q is QuestionRow => Boolean(q))
          .map((q) => {
            const answer = row.answers[q.id];
            return {
              question: q,
              points: this.pointsFor(row, q),
              section: this.sectionFor(row, q.id),
              answer: answer ? { ...answer, file: answer.file ? { fileName: answer.file.fileName, mimeType: answer.file.mimeType, sizeBytes: answer.file.sizeBytes } : undefined } : null,
              result: breakdown.get(q.id) ?? null,
            };
          }),
        executions,
        canGrade: this.access.can(scope, RECRUIT_SLUGS.assessments, AccessLevel.WRITE),
        candidatePageUrl: row.applicationId ? staffPageUrl(row.organizationId, workspaceId, `applications/${row.applicationId}`) : null,
      };
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const { row } = await this.staffInvite(tx, actor, workspaceId, id, AccessLevel.WRITE);
      if (!['invited', 'started'].includes(row.status)) throw new ConflictError('INVITE_CLOSED', 'This attempt is already closed');
      await tx.query(`UPDATE ats_assessment_invites SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await recordEvent(tx, {
        workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'assessment_cancelled',
        data: { inviteId: id, assessmentName: row.assessmentName },
      });
      return { ok: true };
    });
  }

  /** Extends the invite window (and the running attempt's deadline if it has started). */
  async extend(actor: Actor, workspaceId: string, id: string, body: { days?: number; minutes?: number }) {
    return this.sql.run(async (tx) => {
      const { row } = await this.staffInvite(tx, actor, workspaceId, id, AccessLevel.WRITE);
      if (['submitted', 'graded', 'cancelled'].includes(row.status)) throw new ConflictError('INVITE_CLOSED', 'This attempt is already closed');
      const days = Math.max(0, Math.min(60, body.days ?? 0));
      const minutes = Math.max(0, Math.min(600, body.minutes ?? 0));
      if (!days && !minutes) throw new ValidationError({ days: 'Choose how long to extend by' });
      await tx.query(
        `UPDATE ats_assessment_invites
            SET expires_at = GREATEST(expires_at, now()) + make_interval(days => $2::int),
                deadline_at = CASE WHEN deadline_at IS NULL THEN NULL ELSE GREATEST(deadline_at, now()) + make_interval(mins => $3::int) END,
                status = CASE WHEN status = 'expired' THEN 'invited' ELSE status END,
                updated_at = now()
          WHERE id = $1`,
        [id, days, minutes],
      );
      return { ok: true };
    });
  }

  async resend(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const { row } = await this.staffInvite(tx, actor, workspaceId, id, AccessLevel.WRITE);
      if (!['invited', 'started', 'expired'].includes(row.status)) throw new ConflictError('INVITE_CLOSED', 'This attempt is already closed');
      const token = randomToken();
      await tx.query(
        `UPDATE ats_assessment_invites
            SET token_hash = $2, status = CASE WHEN status = 'expired' THEN 'invited' ELSE status END,
                expires_at = GREATEST(expires_at, now() + interval '2 days'), updated_at = now()
          WHERE id = $1`,
        [id, hashToken(token)],
      );
      const [fresh] = await tx.query<{ expiresAt: string }>(`SELECT expires_at AS "expiresAt" FROM ats_assessment_invites WHERE id = $1`, [id]);
      await this.comms.send(tx, {
        workspaceId,
        category: 'assessment_invite',
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        sentBy: actor.userId,
        vars: {
          assessment: {
            name: row.assessmentName,
            link: this.link(token),
            deadline: formatWhen(new Date(fresh?.expiresAt ?? row.expiresAt), 'UTC'),
            duration: `${row.durationMinutes} minutes`,
          },
        },
        inApp: { title: `Reminder: ${row.assessmentName}`, actionUrl: `/careers/me/assessments/${id}`, kind: 'assessment' },
      });
      return { ok: true };
    });
  }

  async grade(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof gradeBody>) {
    return this.sql.run(async (tx) => {
      const { row } = await this.staffInvite(tx, actor, workspaceId, id, AccessLevel.WRITE);
      if (!['submitted', 'graded'].includes(row.status)) throw new ConflictError('NOT_SUBMITTED', 'The candidate has not submitted yet');
      const breakdown = row.breakdown.map((b) => ({ ...b }));
      for (const s of body.scores) {
        const item = breakdown.find((b) => b.questionId === s.questionId);
        if (!item) throw new ValidationError({ scores: `Question ${s.questionId} is not part of this attempt` });
        if (s.score > item.points) throw new ValidationError({ scores: `“${item.title}” is worth at most ${item.points} points` });
        item.score = round2(s.score);
        item.status = 'manual';
        item.comment = s.comment ?? item.comment ?? null;
      }
      const by: ActorRef = { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) };
      await this.finalize(tx, row, breakdown, by, { gradedBy: actor.userId, reviewerNotes: body.reviewerNotes ?? row.reviewerNotes });
      return { ok: true };
    });
  }

  /** Re-runs code questions (e.g. after the runner was offline at submit time). */
  async regrade(actor: Actor, workspaceId: string, id: string) {
    const row = await this.sql.read(async (tx) => (await this.staffInvite(tx, actor, workspaceId, id, AccessLevel.READ)).row);
    if (!['submitted', 'graded'].includes(row.status)) throw new ConflictError('NOT_SUBMITTED', 'The candidate has not submitted yet');
    await this.sql.read((tx) => this.staffInvite(tx, actor, workspaceId, id, AccessLevel.WRITE));
    await this.gradeCode(row.id, { type: 'user', id: actor.userId }, true);
    return { ok: true };
  }

  async openAnswerFile(actor: Actor, workspaceId: string, id: string, questionId: string) {
    const row = await this.sql.read(async (tx) => (await this.staffInvite(tx, actor, workspaceId, id)).row);
    const file = row.answers[questionId]?.file;
    if (!file) throw new NotFoundError('File');
    const opened = await this.files.open(file.storageKey, file.mimeType);
    if (!opened) throw new NotFoundError('File');
    return { stream: opened.stream, contentType: opened.contentType ?? file.mimeType, fileName: file.fileName };
  }

  // ===========================================================================
  // Candidate (token link or signed-in portal)
  // ===========================================================================

  async candidateList(accountId: string) {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<InviteRow>(
        `${INVITE_SELECT} WHERE c.account_id = $1 AND i.status <> 'cancelled' ORDER BY i.created_at DESC LIMIT 100`,
        [accountId],
      );
      return { items: rows.map((r) => this.candidateSummary(r)) };
    });
  }

  private candidateSummary(r: InviteRow) {
    const expired = r.status === 'invited' && new Date(r.expiresAt).getTime() < Date.now();
    const showResults = r.settings.showResults === true && r.status === 'graded';
    return {
      id: r.id,
      name: r.assessmentName,
      description: r.assessmentDescription,
      kind: r.kind,
      jobTitle: r.jobTitle,
      companyName: r.companyName,
      status: expired ? 'expired' : r.status,
      durationMinutes: r.durationMinutes,
      questionCount: r.pickCount ?? r.items.length,
      expiresAt: r.expiresAt,
      startedAt: r.startedAt,
      deadlineAt: r.deadlineAt,
      submittedAt: r.submittedAt,
      result: showResults ? { scorePct: r.scorePct, passed: r.scorePct !== null && r.scorePct >= r.passScorePct } : null,
    };
  }

  private sanitize(row: InviteRow, q: QuestionRow) {
    const options = q.options.map((o) => ({ id: o.id, text: o.text }));
    const coding = q.coding
      ? {
          examples: q.coding.examples ?? [],
          constraints: q.coding.constraints ?? null,
          inputFormat: q.coding.inputFormat ?? null,
          outputFormat: q.coding.outputFormat ?? null,
          starterCode: q.coding.starterCode ?? {},
          allowedLanguages: (() => {
            const own = q.coding.allowedLanguages ?? [];
            const global = row.allowedLanguages;
            if (own.length && global.length) return own.filter((l) => global.includes(l));
            return own.length ? own : global;
          })(),
          timeLimitMs: q.coding.timeLimitMs ?? 3000,
          memoryLimitMb: q.coding.memoryLimitMb ?? 256,
          sampleTests: (q.coding.testCases ?? []).filter((t) => !t.hidden).map((t) => ({ id: t.id, input: t.input, expected: t.expected, label: t.label ?? null })),
          hiddenTestCount: (q.coding.testCases ?? []).filter((t) => t.hidden).length,
        }
      : null;
    return {
      id: q.id,
      type: q.type,
      title: q.title,
      prompt: q.prompt,
      difficulty: q.difficulty,
      points: this.pointsFor(row, q),
      section: this.sectionFor(row, q.id),
      timeLimitSeconds: q.timeLimitSeconds,
      options: row.settings.shuffleOptions ? seededOrder(options, `${row.id}:${q.id}`) : options,
      coding,
      sql: q.type === 'sql' && q.sqlConfig ? { schema: q.sqlConfig.schema, seed: q.sqlConfig.seed ?? '' } : null,
    };
  }

  private publicAnswer(a: Answer | undefined) {
    if (!a) return null;
    return { ...a, file: a.file ? { fileName: a.file.fileName, mimeType: a.file.mimeType, sizeBytes: a.file.sizeBytes } : undefined };
  }

  async view(ref: InviteRef) {
    const row = await this.sql.run(async (tx) => this.expireIfNeeded(tx, await this.byRef(tx, ref)));
    const summary = this.candidateSummary(row);
    const base = {
      ...summary,
      candidateName: row.candidateName,
      instructions: row.settings.instructions ?? null,
      proctoring: {
        trackTabSwitches: row.settings.trackTabSwitches !== false,
        blockPaste: row.settings.blockPaste === true,
        ...proctoringOf(row),
        consent: row.proctoring.consent
          ? { camera: row.proctoring.consent.camera, microphone: row.proctoring.consent.microphone ?? null, screen: row.proctoring.consent.screen ?? null, at: row.proctoring.consent.at }
          : null,
      },
      serverTime: new Date().toISOString(),
    };
    if (row.status !== 'started') return { ...base, questions: [], answers: {} };
    if (row.deadlineAt && new Date(row.deadlineAt).getTime() + GRACE_MS < Date.now()) {
      await this.submit({ inviteId: row.id, system: true }, true);
      return { ...base, status: 'submitted', questions: [], answers: {} };
    }
    const questions = await this.sql.read((tx) => this.questionsFor(tx, row, row.questionOrder));
    return {
      ...base,
      questions: row.questionOrder.map((id) => questions.get(id)).filter((q): q is QuestionRow => Boolean(q)).map((q) => this.sanitize(row, q)),
      answers: Object.fromEntries(Object.entries(row.answers).map(([k, v]) => [k, this.publicAnswer(v)])),
    };
  }

  async start(ref: InviteRef) {
    await this.sql.run(async (tx) => {
      const row = await this.expireIfNeeded(tx, await this.byRef(tx, ref, true));
      if (row.status === 'started') return;
      if (row.status === 'expired') throw new ConflictError('INVITE_EXPIRED', 'This assessment link has expired. Ask the recruiter for a new one.');
      if (row.status !== 'invited') throw new ConflictError('INVITE_CLOSED', 'This assessment is no longer available');
      const settings = proctoringOf(row);
      const consent = row.proctoring.consent;
      if (settings.camera === 'required' && consent?.camera !== 'granted') {
        throw new ConflictError('PROCTORING_CONSENT_REQUIRED', 'This assessment needs your camera. Allow camera access to begin.');
      }
      if (settings.microphone === 'required' && consent?.microphone !== 'granted') {
        throw new ConflictError('PROCTORING_CONSENT_REQUIRED', 'This assessment needs your microphone. Allow microphone access to begin.');
      }
      if (settings.screenCapture === 'required' && consent?.screen !== 'granted') {
        throw new ConflictError('PROCTORING_CONSENT_REQUIRED', 'This assessment needs you to share your entire screen to begin.');
      }
      let order = row.items.map((i) => i.questionId);
      if (row.randomize) order = shuffle(order);
      if (row.pickCount && row.pickCount < order.length) order = (row.randomize ? order : shuffle(order)).slice(0, row.pickCount);
      const deadline = new Date(Date.now() + row.durationMinutes * 60_000);
      await tx.query(
        `UPDATE ats_assessment_invites SET status = 'started', started_at = now(), deadline_at = $2, question_order = $3, updated_at = now() WHERE id = $1`,
        [row.id, deadline, order],
      );
      await recordEvent(tx, {
        workspaceId: row.workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor: { type: 'candidate', id: row.candidateAccountId, name: row.candidateName },
        type: 'assessment_started',
        data: { inviteId: row.id, assessmentName: row.assessmentName },
      });
    });
    return this.view(ref);
  }

  private assertOpen(row: InviteRow, ref?: InviteRef) {
    if (row.status !== 'started') throw new ConflictError('ATTEMPT_NOT_ACTIVE', 'This attempt is not in progress');
    if (ref && sessionReplaced(row, ref.sessionKey)) {
      throw new ConflictError('ATTEMPT_SESSION_REPLACED', 'This attempt is open in another window. Continue there, or choose "Continue here" to move it to this window.');
    }
    if (row.deadlineAt && new Date(row.deadlineAt).getTime() + GRACE_MS < Date.now()) {
      throw new ConflictError('ATTEMPT_TIME_UP', 'Time is up — your answers have been submitted');
    }
  }

  async saveAnswer(ref: InviteRef, questionId: string, answer: Omit<Answer, 'file' | 'savedAt'>) {
    return this.sql.run(async (tx) => {
      const row = await this.byRef(tx, ref, true);
      this.assertOpen(row, ref);
      if (!row.questionOrder.includes(questionId)) throw new NotFoundError('Question', questionId);
      const existing = row.answers[questionId] ?? {};
      const next: Answer = { ...existing, ...answer, savedAt: new Date().toISOString() };
      await tx.query(`UPDATE ats_assessment_invites SET answers = answers || jsonb_build_object($2::text, $3::jsonb), updated_at = now() WHERE id = $1`, [
        row.id,
        questionId,
        json(next),
      ]);
      return { savedAt: next.savedAt };
    });
  }

  async uploadAnswer(ref: InviteRef, questionId: string, file: Express.Multer.File | undefined) {
    if (!file) throw new ValidationError({ file: 'Choose a file to upload' });
    const row = await this.sql.read((tx) => this.byRef(tx, ref));
    this.assertOpen(row, ref);
    if (!row.questionOrder.includes(questionId)) throw new NotFoundError('Question', questionId);
    const stored = await this.files.save(row.workspaceId, file);
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_assessment_invites SET answers = answers || jsonb_build_object($2::text, $3::jsonb), updated_at = now() WHERE id = $1`, [
        row.id,
        questionId,
        json({ ...(row.answers[questionId] ?? {}), file: stored, savedAt: new Date().toISOString() }),
      ]),
    );
    return { fileName: stored.fileName, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes };
  }

  async recordIntegrity(ref: InviteRef, event: IntegrityEntry) {
    return this.sql.run(async (tx) => {
      const row = await this.byRef(tx, ref, true);
      if (row.status !== 'started') return { ok: true };
      await appendIntegrity(tx, row, event);
      return { ok: true };
    });
  }

  async run(ref: InviteRef, questionId: string, req: RunRequest) {
    const row = await this.sql.read((tx) => this.byRef(tx, ref));
    this.assertOpen(row, ref);
    if (!row.questionOrder.includes(questionId)) throw new NotFoundError('Question', questionId);
    const question = (await this.sql.read((tx) => this.questionsFor(tx, row, [questionId]))).get(questionId);
    if (!question || !['coding', 'sql'].includes(question.type)) throw new ValidationError({ questionId: 'This question does not accept code' });
    const allowed = this.sanitize(row, question).coding?.allowedLanguages ?? [];
    if (question.type === 'coding' && allowed.length && !allowed.includes(req.language)) {
      throw new ValidationError({ language: `Allowed languages: ${allowed.join(', ')}` });
    }
    if (question.type === 'sql' && req.language !== 'sql') throw new ValidationError({ language: 'Use SQL for this question' });
    return this.code.execute(
      { workspaceId: row.workspaceId, actorType: 'candidate', actorId: row.candidateAccountId, inviteId: row.id, audience: 'candidate' },
      { ...req, mode: req.mode === 'submit' ? 'test' : req.mode },
      question,
    );
  }

  async submit(ref: InviteRef, automatic = false) {
    const row = await this.sql.run(async (tx) => {
      const row = await this.byRef(tx, ref, true);
      if (row.status === 'submitted' || row.status === 'graded') return null;
      if (row.status !== 'started') throw new ConflictError('ATTEMPT_NOT_ACTIVE', 'This attempt is not in progress');
      if (!automatic && sessionReplaced(row, ref.sessionKey)) {
        throw new ConflictError('ATTEMPT_SESSION_REPLACED', 'This attempt is open in another window. Submit it from there, or choose "Continue here" first.');
      }
      const questions = await this.questionsFor(tx, row, row.questionOrder);
      const breakdown: BreakdownItem[] = row.questionOrder
        .map((id) => questions.get(id))
        .filter((q): q is QuestionRow => Boolean(q))
        .map((q) => {
          const points = this.pointsFor(row, q);
          const answer = row.answers[q.id];
          const base: BreakdownItem = { questionId: q.id, title: q.title, type: q.type, section: this.sectionFor(row, q.id), points, score: null, status: 'pending', correct: null, detail: null, comment: null };
          const objective = gradeObjective(q, points, answer);
          if (objective) return { ...base, ...objective };
          const empty =
            (q.type === 'text' && !answer?.text?.trim()) ||
            (q.type === 'file' && !answer?.file) ||
            ((q.type === 'coding' || q.type === 'sql') && !answer?.code?.files?.some((f) => f.content.trim()));
          if (empty) return { ...base, score: 0, status: 'unanswered', correct: false };
          return base;
        });
      await tx.query(`UPDATE ats_assessment_invites SET status = 'submitted', submitted_at = now(), breakdown = $2, updated_at = now() WHERE id = $1`, [row.id, json(breakdown)]);
      await storeFingerprints(tx, row, questions);
      await recordEvent(tx, {
        workspaceId: row.workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor: automatic ? { type: 'system', id: null, name: 'Auto-submit' } : { type: 'candidate', id: row.candidateAccountId, name: row.candidateName },
        type: 'assessment_submitted',
        data: { inviteId: row.id, assessmentName: row.assessmentName, automatic },
      });
      await this.finalize(tx, { ...row, status: 'submitted' }, breakdown, { type: 'system', id: null, name: 'Auto-grader' }, {});
      return row;
    });
    if (row) {
      void this.gradeCode(row.id, { type: 'system', id: null, name: 'Auto-grader' }, false).catch((err: unknown) =>
        this.logger.error({ err, inviteId: row.id }, 'assessment code grading failed'),
      );
    }
    return { ok: true, submittedAt: new Date().toISOString() };
  }

  /** Runs every coding/SQL answer against the full test-suite and folds the scores into the breakdown. */
  private async gradeCode(inviteId: string, actor: ActorRef, force: boolean) {
    const row = await this.sql.read((tx) => this.load(tx, 'i.id = $1', [inviteId]));
    if (!row) return;
    const targets = row.breakdown.filter((b) => (b.type === 'coding' || b.type === 'sql') && (force ? b.status !== 'unanswered' && b.status !== 'manual' : b.status === 'pending'));
    if (!targets.length) return;
    const questions = await this.sql.read((tx) => this.questionsFor(tx, row, targets.map((t) => t.questionId)));
    const results = new Map<string, Partial<BreakdownItem>>();
    for (const item of targets) {
      const q = questions.get(item.questionId);
      const answer = row.answers[item.questionId]?.code;
      if (!q || !answer) continue;
      try {
        const run = await this.code.execute(
          { workspaceId: row.workspaceId, actorType: 'system', actorId: null, inviteId: row.id, audience: 'staff' },
          { language: answer.language, files: answer.files, mode: 'submit' },
          q,
        );
        const fraction = run.weightedTotal ? run.weightedPassed / run.weightedTotal : 0;
        results.set(item.questionId, {
          score: round2(item.points * fraction),
          status: 'auto',
          correct: run.total > 0 && run.passed === run.total,
          detail: { passed: run.passed, total: run.total, executionId: run.executionId, language: answer.language },
          comment: run.status === 'compile_error' ? 'Compilation failed' : null,
        });
      } catch (error) {
        const offline = error instanceof AppError && (error.code === 'CODE_RUNNER_OFFLINE' || error.code === 'CODE_RUNNER_TIMEOUT');
        results.set(item.questionId, { status: 'error', comment: offline ? 'Code runner was unavailable — use “Re-run tests” to grade' : error instanceof Error ? error.message : 'Execution failed' });
      }
    }
    await this.sql.run(async (tx) => {
      const fresh = await this.load(tx, 'i.id = $1', [inviteId], true);
      if (!fresh) return;
      const breakdown = fresh.breakdown.map((b) => (results.has(b.questionId) && b.status !== 'manual' ? { ...b, ...results.get(b.questionId) } : b));
      await this.finalize(tx, fresh, breakdown, actor, {});
    });
  }

  private async finalize(tx: SqlExecutor, row: InviteRow, breakdown: BreakdownItem[], actor: ActorRef, extra: { gradedBy?: string; reviewerNotes?: string | null }) {
    const max = breakdown.reduce((n, b) => n + b.points, 0);
    const auto = breakdown.filter((b) => b.status === 'auto' || b.status === 'unanswered').reduce((n, b) => n + (b.score ?? 0), 0);
    const manual = breakdown.filter((b) => b.status === 'manual').reduce((n, b) => n + (b.score ?? 0), 0);
    const pending = breakdown.some((b) => b.status === 'pending' || b.status === 'error');
    const final = pending ? null : round2(auto + manual);
    const pct = final === null || max === 0 ? null : round2((final / max) * 100);
    const status = pending ? 'submitted' : 'graded';
    await tx.query(
      `UPDATE ats_assessment_invites
          SET breakdown = $2, auto_score = $3, manual_score = $4, max_score = $5, final_score = $6, score_pct = $7, status = $8,
              graded_by = COALESCE($9, graded_by), graded_at = CASE WHEN $8 = 'graded' THEN now() ELSE graded_at END,
              reviewer_notes = COALESCE($10, reviewer_notes), updated_at = now()
        WHERE id = $1`,
      [row.id, json(breakdown), round2(auto), round2(manual), max, final, pct, status, extra.gradedBy ?? null, extra.reviewerNotes ?? null],
    );
    if (status === 'graded' && row.status !== 'graded') {
      await recordEvent(tx, {
        workspaceId: row.workspaceId,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        actor,
        type: 'assessment_graded',
        data: { inviteId: row.id, assessmentName: row.assessmentName, scorePct: pct, passed: pct !== null && pct >= row.passScorePct },
      });
      if (row.applicationId) await this.moveStage(tx, row.workspaceId, row.applicationId, null, 'assessment_completed', actor);
    }
    if (row.status === 'started' || (status === 'graded' && row.status !== 'graded')) {
      const team = row.jobId ? await hiringTeamIds(tx, row.jobId, ['recruiter', 'hiring_manager']) : [];
      const title =
        status === 'graded'
          ? `${row.candidateName} scored ${pct ?? 0}% on ${row.assessmentName}`
          : `${row.candidateName} submitted ${row.assessmentName}${pending ? ' — needs review' : ''}`;
      await this.notifier.notifyMany(tx, [...new Set([row.createdBy, ...team])], {
        workspaceId: row.workspaceId,
        title,
        kind: 'recruit.assessment',
        actionUrl: staffPageUrl(row.organizationId, row.workspaceId, `assessments/results/${row.id}`),
        actorId: actor.id,
      });
    }
  }

  /** Auto-submits attempts whose timer ran out and expires unopened invites. */
  async tick() {
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string }>(
        `SELECT id FROM ats_assessment_invites WHERE status = 'started' AND deadline_at < now() - interval '90 seconds' LIMIT 50`,
      ),
    );
    for (const d of due) {
      await this.submitById(d.id).catch((err: unknown) => this.logger.error({ err, inviteId: d.id }, 'assessment auto-submit failed'));
    }
    await this.sql.run((tx) =>
      tx.query(`UPDATE ats_assessment_invites SET status = 'expired', updated_at = now() WHERE status = 'invited' AND expires_at < now()`),
    );
  }

  private async submitById(id: string) {
    await this.submit({ inviteId: id, system: true }, true);
  }

}

/** Effective proctoring settings with defaults applied (camera off unless the assessment opts in). */
export function proctoringOf(row: { settings: { proctoring?: ProctoringSettings } }) {
  const p = row.settings.proctoring ?? {};
  return {
    camera: p.camera ?? 'off',
    snapshotIntervalSeconds: p.snapshotIntervalSeconds ?? 60,
    requireFullscreen: p.requireFullscreen === true,
    blockCopy: p.blockCopy === true,
    detectMultipleScreens: p.detectMultipleScreens !== false,
    retentionDays: p.retentionDays ?? 90,
    microphone: p.microphone ?? 'off',
    screenCapture: p.screenCapture ?? 'off',
    identityCheck: p.identityCheck === true,
    objectDetection: p.objectDetection !== false,
    singleSession: p.singleSession !== false,
  };
}
