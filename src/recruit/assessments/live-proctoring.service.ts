import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, json, RECRUIT_SLUGS, recordEvent, userName } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { heartbeatBody, proctorActionBody } from '../schemas.js';
import { type AssessmentAttemptsService, appendIntegrity, type InviteRef, type InviteRow, proctoringOf, SESSION_STALE_MS } from './attempts.service.js';
import { mergeActivity } from './behaviour.js';
import { integrityRisk } from './proctoring-risk.js';

export type ClientInfo = { ip: string | null; userAgent: string | null };

/** Live means a heartbeat in the last 45 s (heartbeats are every 15 s). */
export const ONLINE_MS = 45_000;
const MAX_LIVE = 500;

/** Coarse network identity shown to reviewers: the /24 (IPv4) or /48 (IPv6) the candidate was on. */
export function ipPrefix(ip: string | null): string | null {
  if (!ip) return null;
  const v4 = ip.replace(/^::ffff:/, '');
  if (isIP(v4) === 4) return `${v4.split('.').slice(0, 3).join('.')}.0/24`;
  if (isIP(ip) === 6) {
    const head = ip.split('::')[0]!.split(':').filter(Boolean).slice(0, 3);
    return `${head.join(':')}::/48`;
  }
  return null;
}

/** Browser family + OS, enough to tell "same laptop" from "a phone joined". */
export function deviceFamily(ua: string | null): string {
  const s = ua ?? '';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Other';
  const os = /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Linux|X11/.test(s) ? 'Linux' : 'Other';
  return `${browser} on ${os}`;
}

type SessionRow = { sessionKey: string; ipHash: string | null; userAgent: string | null; lastSeenAt: string; startedAt: string };

/**
 * Live proctoring: candidate heartbeats (session tracking, activity aggregates, staff messages),
 * the live board of attempts in progress and the actions staff can take on one (warn, extend,
 * end, identity verdict). Heartbeats are the delivery channel back to the candidate, so the
 * feature needs no extra socket infrastructure and works behind any proxy.
 */
export class LiveProctoringService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly attempts: AssessmentAttemptsService,
    private readonly access: RecruitAccess,
  ) {}

  async heartbeat(ref: InviteRef, body: z.infer<typeof heartbeatBody>, client: ClientInfo) {
    const result = await this.sql.run(async (tx) => {
      const row = await this.attempts.attemptFor(tx, ref, true);
      const serverTime = new Date().toISOString();
      if (row.status !== 'started') {
        const [end] = await tx.query<{ message: string | null }>(
          `SELECT message FROM ats_proctor_actions WHERE invite_id = $1 AND kind = 'terminate' ORDER BY created_at DESC LIMIT 1`,
          [row.id],
        );
        return { status: row.status, superseded: false, deadlineAt: row.deadlineAt, messages: [], ended: end ? { message: end.message } : null, serverTime };
      }
      const now = Date.now();
      const key = body.sessionKey;
      const ipHash = client.ip ? createHash('sha256').update(`${row.id}|${client.ip}`).digest('hex').slice(0, 32) : null;
      const ua = client.userAgent?.slice(0, 300) ?? null;
      const sessions = await tx.query<SessionRow>(
        `SELECT session_key AS "sessionKey", ip_hash AS "ipHash", user_agent AS "userAgent", last_seen_at AS "lastSeenAt", started_at AS "startedAt"
           FROM ats_attempt_sessions WHERE invite_id = $1 ORDER BY started_at`,
        [row.id],
      );
      const mine = sessions.find((s) => s.sessionKey === key);
      const others = sessions.filter((s) => s.sessionKey !== key);

      if (!mine) {
        await tx.query(
          `INSERT INTO ats_attempt_sessions (id, workspace_id, invite_id, session_key, ip_hash, ip_prefix, user_agent, environment, heartbeats)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1)`,
          [randomUUID(), row.workspaceId, row.id, key, ipHash, ipPrefix(client.ip), ua, json(body.environment ?? {})],
        );
        const live = others.filter((o) => now - new Date(o.lastSeenAt).getTime() < SESSION_STALE_MS);
        if (live.length) await appendIntegrity(tx, row, { type: 'concurrent_session', questionId: body.questionId ?? null, detail: { sessions: live.length + 1 } });
        if (others.length && !others.some((o) => deviceFamily(o.userAgent) === deviceFamily(ua))) await appendIntegrity(tx, row, { type: 'device_change', questionId: body.questionId ?? null });
        if (others.length && ipHash && !others.some((o) => o.ipHash === ipHash)) await appendIntegrity(tx, row, { type: 'network_change', questionId: body.questionId ?? null });
      } else {
        await tx.query(
          `UPDATE ats_attempt_sessions
              SET heartbeats = heartbeats + 1, last_seen_at = now(),
                  ip_hash = COALESCE($3, ip_hash), ip_prefix = COALESCE($4, ip_prefix),
                  environment = CASE WHEN $5::jsonb IS NULL THEN environment ELSE environment || $5::jsonb END
            WHERE invite_id = $1 AND session_key = $2`,
          [row.id, key, ipHash, ipPrefix(client.ip), body.environment ? json(body.environment) : null],
        );
        if (ipHash && mine.ipHash && mine.ipHash !== ipHash) await appendIntegrity(tx, row, { type: 'network_change', questionId: body.questionId ?? null });
      }

      const settings = proctoringOf(row);
      const active = row.proctoring.activeSession;
      const superseded = Boolean(mine) && settings.singleSession && Boolean(active) && active!.key !== key && now - Date.parse(active!.seenAt) < SESSION_STALE_MS;
      if (superseded) return { status: row.status, superseded: true, deadlineAt: row.deadlineAt, messages: [], ended: null, serverTime };

      const activity = mergeActivity(row.activity ?? {}, body.activity, { now, questionId: body.questionId ?? null, allowed: new Set(row.questionOrder), visible: body.visible });
      await tx.query(
        `UPDATE ats_assessment_invites SET activity = $2, proctoring = proctoring || jsonb_build_object('activeSession', $3::jsonb) WHERE id = $1`,
        [row.id, json(activity), json({ key, seenAt: new Date(now).toISOString() })],
      );
      const messages = await tx.query<{ id: string; message: string; at: string }>(
        `UPDATE ats_proctor_actions SET delivered_at = now()
          WHERE invite_id = $1 AND kind = 'warn' AND delivered_at IS NULL
        RETURNING id, message, created_at AS at`,
        [row.id],
      );
      return { status: row.status, superseded: false, deadlineAt: row.deadlineAt, messages, ended: null, serverTime };
    });
    return result;
  }

  /** Attempts in progress the caller can see, with liveness, progress and current risk. */
  async live(actor: Actor, workspaceId: string, query: { assessmentId?: string }) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
      this.access.require(scope, RECRUIT_SLUGS.assessments, AccessLevel.READ);
      const where = [`i.workspace_id = $1`, `i.status = 'started'`, `i.deadline_at > now() - interval '2 minutes'`];
      const params: unknown[] = [workspaceId];
      if (query.assessmentId) {
        params.push(query.assessmentId);
        where.push(`i.assessment_id = $${params.length}`);
      }
      const jobs = await this.access.visibleJobIds(tx, scope);
      if (jobs !== null) {
        params.push(jobs);
        where.push(`ap.job_id = ANY($${params.length}::uuid[])`);
      }
      const rows = await tx.query<{
        id: string;
        candidateName: string;
        assessmentId: string;
        assessmentName: string;
        jobTitle: string | null;
        startedAt: string;
        deadlineAt: string;
        total: number;
        answered: number;
        activity: { lastQuestionId?: string | null; lastSeenAt?: string; visible?: boolean };
        questionOrder: string[];
        integrity: Record<string, unknown> & { events?: { type: string; at: string; questionId?: string | null }[] };
        settings: { proctoring?: Record<string, unknown> };
        sessions: number;
        liveSessions: number;
        lastSnapshotAt: string | null;
        pendingWarnings: number;
      }>(
        `SELECT i.id, trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", a.id AS "assessmentId", a.name AS "assessmentName", j.title AS "jobTitle",
                i.started_at AS "startedAt", i.deadline_at AS "deadlineAt", COALESCE(array_length(i.question_order, 1), 0) AS total,
                (SELECT count(*)::int FROM jsonb_object_keys(i.answers)) AS answered, i.activity, i.question_order AS "questionOrder", i.integrity, a.settings,
                (SELECT count(*)::int FROM ats_attempt_sessions s WHERE s.invite_id = i.id) AS sessions,
                (SELECT count(*)::int FROM ats_attempt_sessions s WHERE s.invite_id = i.id AND s.last_seen_at > now() - interval '45 seconds') AS "liveSessions",
                (SELECT max(taken_at) FROM ats_proctor_snapshots p WHERE p.invite_id = i.id AND p.kind = 'camera') AS "lastSnapshotAt",
                (SELECT count(*)::int FROM ats_proctor_actions x WHERE x.invite_id = i.id AND x.kind = 'warn' AND x.delivered_at IS NULL) AS "pendingWarnings"
           FROM ats_assessment_invites i
           JOIN ats_assessments a ON a.id = i.assessment_id
           JOIN ats_candidates c ON c.id = i.candidate_id
           LEFT JOIN ats_applications ap ON ap.id = i.application_id
           LEFT JOIN ats_jobs j ON j.id = ap.job_id
          WHERE ${where.join(' AND ')}
          ORDER BY i.started_at DESC
          LIMIT ${MAX_LIVE}`,
        params,
      );
      const now = Date.now();
      const items = rows.map((r) => {
        const risk = integrityRisk(r.integrity as Parameters<typeof integrityRisk>[0]);
        const lastSeen = r.activity?.lastSeenAt ? Date.parse(r.activity.lastSeenAt) : null;
        const current = r.activity?.lastQuestionId ? r.questionOrder.indexOf(r.activity.lastQuestionId) : -1;
        return {
          id: r.id,
          candidateName: r.candidateName,
          assessmentId: r.assessmentId,
          assessmentName: r.assessmentName,
          jobTitle: r.jobTitle,
          startedAt: r.startedAt,
          deadlineAt: r.deadlineAt,
          answered: r.answered,
          total: r.total,
          currentQuestion: current >= 0 ? current + 1 : null,
          lastSeenAt: lastSeen ? new Date(lastSeen).toISOString() : null,
          online: lastSeen !== null && now - lastSeen < ONLINE_MS,
          visible: r.activity?.visible ?? null,
          sessions: r.sessions,
          liveSessions: r.liveSessions,
          camera: (r.settings.proctoring?.camera as string | undefined) ?? 'off',
          lastSnapshotAt: r.lastSnapshotAt,
          pendingWarnings: r.pendingWarnings,
          risk: { level: risk.level, score: risk.score, top: risk.signals.slice(0, 3).map((s) => s.label) },
          recent: (r.integrity.events ?? []).slice(-6).reverse(),
        };
      });
      const summary = {
        active: items.length,
        online: items.filter((i) => i.online).length,
        highRisk: items.filter((i) => i.risk.level === 'high').length,
        reviewRisk: items.filter((i) => i.risk.level === 'medium').length,
      };
      return { items, summary, serverTime: new Date(now).toISOString() };
    });
  }

  async act(actor: Actor, workspaceId: string, inviteId: string, body: z.infer<typeof proctorActionBody>) {
    const outcome = await this.sql.run(async (tx) => {
      const row = await this.attempts.staffAttemptFor(tx, actor, workspaceId, inviteId, AccessLevel.WRITE);
      const name = await userName(tx, actor.userId);
      const actorRef = { type: 'user' as const, id: actor.userId, name };
      if (body.kind !== 'identity' && row.status !== 'started') throw new ConflictError('ATTEMPT_NOT_ACTIVE', 'This attempt is not in progress');
      const id = randomUUID();
      const insert = (fields: { message?: string | null; minutes?: number | null; verdict?: string | null }) =>
        tx.query(
          `INSERT INTO ats_proctor_actions (id, workspace_id, invite_id, kind, message, minutes, verdict, actor_id, actor_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, workspaceId, row.id, body.kind, fields.message ?? null, fields.minutes ?? null, fields.verdict ?? null, actor.userId, name],
        );
      switch (body.kind) {
        case 'warn':
          await insert({ message: body.message });
          break;
        case 'extend':
          await tx.query(`UPDATE ats_assessment_invites SET deadline_at = GREATEST(deadline_at, now()) + make_interval(mins => $2::int), updated_at = now() WHERE id = $1`, [
            row.id,
            body.minutes,
          ]);
          await insert({ minutes: body.minutes, message: `Added ${body.minutes} minute${body.minutes === 1 ? '' : 's'}` });
          break;
        case 'terminate':
          await insert({ message: body.message });
          await recordEvent(tx, {
            workspaceId,
            applicationId: row.applicationId,
            candidateId: row.candidateId,
            actor: actorRef,
            type: 'assessment_terminated',
            data: { inviteId: row.id, assessmentName: row.assessmentName, reason: body.message },
          });
          break;
        case 'identity':
          await insert({ verdict: body.verdict, message: body.message ?? null });
          await tx.query(`UPDATE ats_assessment_invites SET proctoring = proctoring || jsonb_build_object('identity', $2::jsonb) WHERE id = $1`, [
            row.id,
            json({ verdict: body.verdict, byId: actor.userId, byName: name, at: new Date().toISOString(), note: body.message ?? null }),
          ]);
          break;
      }
      await audit(tx, { workspaceId, actor: actorRef, entity: 'assessment_invite', entityId: row.id, action: `proctor_${body.kind}`, data: { actionId: id } });
      return { id, row };
    });
    if (body.kind === 'terminate') await this.attempts.submit({ inviteId, system: true }, true);
    return { id: outcome.id, kind: body.kind };
  }

  /** Sessions and staff actions for the reviewer view (client addresses are never returned, only the network prefix). */
  async history(tx: SqlExecutor, row: Pick<InviteRow, 'id'>) {
    const sessions = await tx.query<{ startedAt: string; lastSeenAt: string; heartbeats: number; ipPrefix: string | null; userAgent: string | null; environment: Record<string, unknown> }>(
      `SELECT started_at AS "startedAt", last_seen_at AS "lastSeenAt", heartbeats, ip_prefix AS "ipPrefix", user_agent AS "userAgent", environment
         FROM ats_attempt_sessions WHERE invite_id = $1 ORDER BY started_at`,
      [row.id],
    );
    const actions = await tx.query<{ id: string; kind: string; message: string | null; minutes: number | null; verdict: string | null; actorName: string | null; createdAt: string; deliveredAt: string | null }>(
      `SELECT id, kind, message, minutes, verdict, actor_name AS "actorName", created_at AS "createdAt", delivered_at AS "deliveredAt"
         FROM ats_proctor_actions WHERE invite_id = $1 ORDER BY created_at`,
      [row.id],
    );
    return { sessions: sessions.map((s) => ({ ...s, userAgent: undefined, device: deviceFamily(s.userAgent) })), actions };
  }
}
