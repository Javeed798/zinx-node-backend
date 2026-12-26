import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { hiringTeamIds } from '../application-core.js';
import { json, RECRUIT_SLUGS, recordEvent, uniqueStrings, userName } from '../common.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import type { applyKitBody, debriefDecisionBody, debriefOpenBody, debriefVoteBody, kitBody, kitPatchBody, kitProgressBody } from './ops.schemas.js';

const KIT_SELECT = `
  SELECT k.id, k.name, k.description, k.interview_type AS "interviewType", k.duration_minutes AS "durationMinutes",
         k.questions, k.criteria, k.is_active AS "isActive", k.created_at AS "createdAt", k.updated_at AS "updatedAt",
         trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
         (SELECT count(*)::int FROM ats_interviews i WHERE i.kit_id = k.id) AS "usedBy"
    FROM ats_interview_kits k LEFT JOIN core_users u ON u.id = k.created_by`;

type InterviewRow = { id: string; applicationId: string; jobId: string; organizerId: string; status: string; kitId: string | null };

/** Panel tooling: structured interview kits and the post-loop debrief. */
export class InterviewPanelService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  private canManageInterviews(scope: RecruitScope): boolean {
    return this.access.isRecruiter(scope) || this.access.can(scope, RECRUIT_SLUGS.interviews, AccessLevel.UPDATE);
  }

  private async interview(tx: SqlExecutor, workspaceId: string, id: string, lock = false): Promise<InterviewRow> {
    const [row] = await tx.query<InterviewRow>(
      `SELECT id, application_id AS "applicationId", job_id AS "jobId", organizer_id AS "organizerId", status, kit_id AS "kitId"
         FROM ats_interviews WHERE id = $1 AND workspace_id = $2${lock ? ' FOR UPDATE' : ''}`,
      [id, workspaceId],
    );
    if (!row) throw new NotFoundError('Interview', id);
    return row;
  }

  private async panelRole(tx: SqlExecutor, interviewId: string, userId: string): Promise<string | null> {
    const [p] = await tx.query<{ role: string }>(`SELECT role FROM ats_interview_participants WHERE interview_id = $1 AND user_id = $2`, [interviewId, userId]);
    return p?.role ?? null;
  }

  // --- Kits ---------------------------------------------------------------------------------------

  async listKits(actor: Actor, workspaceId: string, includeInactive: boolean) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      return tx.query(
        `${KIT_SELECT} WHERE k.workspace_id = $1 AND k.deleted_at IS NULL AND ($2::boolean OR k.is_active) ORDER BY k.is_active DESC, k.name`,
        [workspaceId, includeInactive],
      );
    });
  }

  async getKit(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const [row] = await tx.query(`${KIT_SELECT} WHERE k.id = $1 AND k.workspace_id = $2 AND k.deleted_at IS NULL`, [id, workspaceId]);
      if (!row) throw new NotFoundError('Interview kit', id);
      return row;
    });
  }

  private requireKitEditor(scope: RecruitScope): void {
    if (!this.canManageInterviews(scope)) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only recruiters or interview managers can edit kits');
  }

  async createKit(actor: Actor, workspaceId: string, body: z.infer<typeof kitBody>) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      this.requireKitEditor(scope);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_interview_kits (id, workspace_id, name, description, interview_type, duration_minutes, questions, criteria, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)`,
        [id, workspaceId, body.name, body.description ?? null, body.interviewType, body.durationMinutes, json(body.questions), json(body.criteria), body.isActive, scope.userId],
      );
      return id;
    });
    return this.getKit(actor, workspaceId, id);
  }

  async updateKit(actor: Actor, workspaceId: string, id: string, patch: z.infer<typeof kitPatchBody>) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      this.requireKitEditor(scope);
      const columns: Record<string, [string, unknown]> = {
        name: ['name', patch.name],
        description: ['description', patch.description],
        interviewType: ['interview_type', patch.interviewType],
        durationMinutes: ['duration_minutes', patch.durationMinutes],
        questions: ['questions', patch.questions === undefined ? undefined : json(patch.questions)],
        criteria: ['criteria', patch.criteria === undefined ? undefined : json(patch.criteria)],
        isActive: ['is_active', patch.isActive],
      };
      const sets: string[] = [];
      const values: unknown[] = [id, workspaceId];
      for (const [key, [column, value]] of Object.entries(columns)) {
        if (!(key in patch) || value === undefined) continue;
        values.push(value);
        sets.push(`${column} = $${values.length}${column === 'questions' || column === 'criteria' ? '::jsonb' : ''}`);
      }
      const rows = await tx.query(
        `UPDATE ats_interview_kits SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
        values,
      );
      if (!rows.length) throw new NotFoundError('Interview kit', id);
    });
    return this.getKit(actor, workspaceId, id);
  }

  async deleteKit(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      this.requireKitEditor(scope);
      const rows = await tx.query(`UPDATE ats_interview_kits SET deleted_at = now(), is_active = false WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`, [id, workspaceId]);
      if (!rows.length) throw new NotFoundError('Interview kit', id);
    });
    return { ok: true };
  }

  /** Attaches a kit to an interview; optionally its criteria become the interview's scorecard. */
  async applyKit(actor: Actor, workspaceId: string, interviewId: string, body: z.infer<typeof applyKitBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const iv = await this.interview(tx, workspaceId, interviewId, true);
      const role = await this.panelRole(tx, iv.id, scope.userId);
      if (!(this.canManageInterviews(scope) || iv.organizerId === scope.userId || role === 'lead')) {
        throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the organizer or lead interviewer can change the kit');
      }
      if (['completed', 'cancelled'].includes(iv.status)) throw new ConflictError('INTERVIEW_CLOSED', 'This interview is closed');
      if (body.kitId === null) {
        await tx.query(`UPDATE ats_interviews SET kit_id = NULL, updated_at = now() WHERE id = $1`, [iv.id]);
        return { interviewId: iv.id, kitId: null, scorecardReplaced: false };
      }
      const [kit] = await tx.query<{ id: string; name: string; criteria: unknown[] }>(
        `SELECT id, name, criteria FROM ats_interview_kits WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND is_active`,
        [body.kitId, workspaceId],
      );
      if (!kit) throw new NotFoundError('Interview kit', body.kitId);
      const replace = body.replaceScorecard && kit.criteria.length > 0;
      await tx.query(
        `UPDATE ats_interviews SET kit_id = $2, kit_progress = CASE WHEN kit_id IS DISTINCT FROM $2 THEN '{}'::jsonb ELSE kit_progress END,
                scorecard = CASE WHEN $3::boolean THEN $4::jsonb ELSE scorecard END, updated_at = now()
          WHERE id = $1`,
        [iv.id, kit.id, replace, json(kit.criteria)],
      );
      await recordEvent(tx, {
        workspaceId,
        applicationId: iv.applicationId,
        candidateId: null,
        actor: { type: 'user', id: scope.userId, name: await userName(tx, scope.userId) },
        type: 'interview_kit_applied',
        data: { interviewId: iv.id, kitId: kit.id, kitName: kit.name },
      });
      return { interviewId: iv.id, kitId: kit.id, scorecardReplaced: replace };
    });
  }

  /** Panel members tick questions off and keep per-question notes; merged so co-interviewers don't clobber each other. */
  async saveKitProgress(actor: Actor, workspaceId: string, interviewId: string, body: z.infer<typeof kitProgressBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.interviews);
      const iv = await this.interview(tx, workspaceId, interviewId, true);
      const role = await this.panelRole(tx, iv.id, scope.userId);
      if (!(role || iv.organizerId === scope.userId || this.canManageInterviews(scope))) {
        throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the interview panel can update the kit');
      }
      if (!iv.kitId) throw new ConflictError('NO_KIT', 'No interview kit is attached');
      const stamped = Object.fromEntries(
        Object.entries(body.questions).map(([id, v]) => [id, { asked: v.asked, note: v.note ?? null, by: scope.userId, at: new Date().toISOString() }]),
      );
      const [row] = await tx.query<{ progress: Record<string, unknown> }>(
        `UPDATE ats_interviews SET kit_progress = kit_progress || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING kit_progress AS progress`,
        [iv.id, json(stamped)],
      );
      return { interviewId: iv.id, progress: row?.progress ?? {} };
    });
  }

  // --- Debriefs ----------------------------------------------------------------------------------

  async debrief(actor: Actor, workspaceId: string, applicationId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId);
      return this.debriefView(tx, scope, app);
    });
  }

  private async debriefView(tx: SqlExecutor, scope: RecruitScope, app: { id: string; jobId: string }) {
    const [debrief] = await tx.query<{ id: string; status: string; scheduledAt: string | null; agenda: string | null; decision: string | null; decisionNote: string | null; decidedAt: string | null; decidedByName: string | null; openedByName: string | null; createdAt: string }>(
      `SELECT d.id, d.status, d.scheduled_at AS "scheduledAt", d.agenda, d.decision, d.decision_note AS "decisionNote", d.decided_at AS "decidedAt",
              trim(concat_ws(' ', du.first_name, du.last_name)) AS "decidedByName", trim(concat_ws(' ', ou.first_name, ou.last_name)) AS "openedByName", d.created_at AS "createdAt"
         FROM ats_debriefs d LEFT JOIN core_users du ON du.id = d.decided_by LEFT JOIN core_users ou ON ou.id = d.opened_by
        WHERE d.application_id = $1`,
      [app.id],
    );
    const votes = debrief
      ? await tx.query<{ userId: string; name: string; vote: string; note: string | null; updatedAt: string }>(
          `SELECT v.user_id AS "userId", trim(concat_ws(' ', u.first_name, u.last_name)) AS name, v.vote, v.note, v.updated_at AS "updatedAt"
             FROM ats_debrief_votes v JOIN core_users u ON u.id = v.user_id WHERE v.debrief_id = $1 ORDER BY v.updated_at`,
          [debrief.id],
        )
      : [];
    const scorecards = await tx.query<{ source: string; authorName: string; interviewTitle: string | null; recommendation: string | null; overallScore: number | null; ratings: { criterionId?: string; label?: string; score?: number | null }[]; summary: string | null; submittedAt: string | null }>(
      `SELECT 'panel' AS source, trim(concat_ws(' ', u.first_name, u.last_name)) AS "authorName", i.title AS "interviewTitle", f.recommendation,
              f.overall_score::float AS "overallScore", f.ratings, f.summary, f.submitted_at AS "submittedAt"
         FROM ats_feedback f JOIN core_users u ON u.id = f.author_id LEFT JOIN ats_interviews i ON i.id = f.interview_id
        WHERE f.application_id = $1 AND f.status = 'submitted'
       UNION ALL
       SELECT 'guest', g.name || ' (guest)', i.title, g.recommendation, NULL, COALESCE(g.feedback->'ratings', '[]'::jsonb), g.feedback->>'summary', g.feedback_submitted_at
         FROM ats_room_guest_links g JOIN ats_interviews i ON i.id = g.interview_id
        WHERE i.application_id = $1 AND g.feedback_submitted_at IS NOT NULL
        ORDER BY "submittedAt"`,
      [app.id],
    );
    const pending = await tx.query<{ name: string; interviewTitle: string }>(
      `SELECT trim(concat_ws(' ', u.first_name, u.last_name)) AS name, i.title AS "interviewTitle"
         FROM ats_interviews i JOIN ats_interview_participants p ON p.interview_id = i.id AND p.role IN ('lead','interviewer')
         JOIN core_users u ON u.id = p.user_id
        WHERE i.application_id = $1 AND i.status IN ('completed','in_progress')
          AND NOT EXISTS (SELECT 1 FROM ats_feedback f WHERE f.application_id = i.application_id AND f.interview_id = i.id AND f.author_id = p.user_id AND f.status = 'submitted')`,
      [app.id],
    );
    const recommendations: Record<string, number> = { strong_hire: 0, hire: 0, hold: 0, reject: 0 };
    const criteria = new Map<string, { label: string; total: number; count: number }>();
    for (const s of scorecards) {
      if (s.recommendation && s.recommendation in recommendations) recommendations[s.recommendation] = (recommendations[s.recommendation] ?? 0) + 1;
      for (const r of s.ratings ?? []) {
        if (typeof r.score !== 'number') continue;
        const key = r.criterionId ?? r.label ?? '?';
        const c = criteria.get(key) ?? { label: r.label ?? key, total: 0, count: 0 };
        c.total += r.score;
        c.count += 1;
        criteria.set(key, c);
      }
    }
    const tally: Record<string, number> = { strong_yes: 0, yes: 0, no: 0, strong_no: 0 };
    for (const v of votes) tally[v.vote] = (tally[v.vote] ?? 0) + 1;
    let canDecide = false;
    try {
      await this.access.requireJobManager(tx, scope, app.jobId);
      canDecide = true;
    } catch {
      canDecide = false;
    }
    return {
      debrief: debrief ?? null,
      votes,
      myVote: votes.find((v) => v.userId === scope.userId) ?? null,
      tally,
      scorecards,
      pendingFeedback: pending,
      summary: {
        submitted: scorecards.length,
        recommendations,
        criteria: [...criteria.entries()].map(([id, c]) => ({ id, label: c.label, average: Math.round((c.total / c.count) * 100) / 100, count: c.count })),
      },
      canDecide,
    };
  }

  async openDebrief(actor: Actor, workspaceId: string, applicationId: string, body: z.infer<typeof debriefOpenBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId, { lock: true });
      await this.access.requireJobManager(tx, scope, app.jobId);
      const [existing] = await tx.query<{ id: string; status: string }>(`SELECT id, status FROM ats_debriefs WHERE application_id = $1`, [app.id]);
      if (existing) {
        await tx.query(
          `UPDATE ats_debriefs SET status = 'open', scheduled_at = $2, agenda = $3, decision = NULL, decision_note = NULL, decided_by = NULL, decided_at = NULL, updated_at = now() WHERE id = $1`,
          [existing.id, body.scheduledAt ?? null, body.agenda ?? null],
        );
      } else {
        await tx.query(
          `INSERT INTO ats_debriefs (id, workspace_id, application_id, scheduled_at, agenda, opened_by) VALUES ($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), workspaceId, app.id, body.scheduledAt ?? null, body.agenda ?? null, scope.userId],
        );
      }
      const by = await userName(tx, scope.userId);
      await recordEvent(tx, { workspaceId, applicationId: app.id, candidateId: app.candidateId, actor: { type: 'user', id: scope.userId, name: by }, type: 'debrief_opened', data: { scheduledAt: body.scheduledAt ?? null } });
      if (body.notify) {
        const [c] = await tx.query<{ name: string }>(`SELECT trim(concat_ws(' ', first_name, last_name)) AS name FROM ats_candidates WHERE id = $1`, [app.candidateId]);
        const panel = await tx.query<{ userId: string }>(
          `SELECT DISTINCT p.user_id AS "userId" FROM ats_interviews i JOIN ats_interview_participants p ON p.interview_id = i.id WHERE i.application_id = $1`,
          [app.id],
        );
        const recipients = uniqueStrings([...panel.map((p) => p.userId), ...(await hiringTeamIds(tx, app.jobId))]);
        for (const userId of recipients) {
          await this.notifier.notify(tx, {
            userId,
            workspaceId,
            actorId: scope.userId,
            kind: 'recruit.debrief',
            title: `Debrief: ${c?.name ?? 'candidate'}`,
            body: `${by} opened the debrief${body.scheduledAt ? ` for ${new Date(body.scheduledAt).toUTCString()}` : ''} — cast your vote.`,
            actionUrl: this.access.pageUrl(scope, `applications/${app.id}?tab=debrief`),
          });
        }
      }
      return this.debriefView(tx, scope, app);
    });
  }

  async vote(actor: Actor, workspaceId: string, applicationId: string, body: z.infer<typeof debriefVoteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId);
      const [d] = await tx.query<{ id: string; status: string }>(`SELECT id, status FROM ats_debriefs WHERE application_id = $1 FOR UPDATE`, [app.id]);
      if (!d) throw new ConflictError('DEBRIEF_NOT_OPEN', 'No debrief has been opened for this application');
      if (d.status !== 'open') throw new ConflictError('DEBRIEF_DECIDED', 'The debrief is already decided');
      await tx.query(
        `INSERT INTO ats_debrief_votes (debrief_id, user_id, vote, note) VALUES ($1,$2,$3,$4)
         ON CONFLICT (debrief_id, user_id) DO UPDATE SET vote = EXCLUDED.vote, note = EXCLUDED.note, updated_at = now()`,
        [d.id, scope.userId, body.vote, body.note ?? null],
      );
      return this.debriefView(tx, scope, app);
    });
  }

  async decide(actor: Actor, workspaceId: string, applicationId: string, body: z.infer<typeof debriefDecisionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const app = await this.access.requireApplication(tx, scope, applicationId);
      await this.access.requireJobManager(tx, scope, app.jobId);
      const rows = await tx.query<{ id: string }>(
        `UPDATE ats_debriefs SET status = 'decided', decision = $2, decision_note = $3, decided_by = $4, decided_at = now(), updated_at = now()
          WHERE application_id = $1 RETURNING id`,
        [app.id, body.decision, body.note ?? null, scope.userId],
      );
      if (!rows.length) throw new ConflictError('DEBRIEF_NOT_OPEN', 'Open the debrief before recording a decision');
      await recordEvent(tx, {
        workspaceId,
        applicationId: app.id,
        candidateId: app.candidateId,
        actor: { type: 'user', id: scope.userId, name: await userName(tx, scope.userId) },
        type: 'debrief_decided',
        data: { decision: body.decision, note: body.note ?? null },
      });
      return this.debriefView(tx, scope, app);
    });
  }
}
