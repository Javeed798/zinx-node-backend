import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ORG_ADMIN_SLUGS } from '../../catalog/system-roles.js';
import type { Logger } from '../../common/logger.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { hiringTeamIds, staffPageUrl } from '../application-core.js';
import type { AssessmentAttemptsService } from '../assessments/attempts.service.js';
import { addMinutes, json, RECRUIT_SLUGS, recordEvent } from '../common.js';
import type { TalentService } from '../programs/talent.service.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import type { SchedulingService } from '../scheduling/scheduling.service.js';
import type { AutomationAction, ruleBody, rulePatchBody, runsQuery } from './ops.schemas.js';

const CURSOR = 'stage_entry';
/** Re-scan overlap so events committed slightly out of order are not missed; runs are unique per (rule, event). */
const OVERLAP_MS = 60_000;
const SCAN_LIMIT = 500;
const CLAIM_LIMIT = 25;
const MAX_ATTEMPTS = 3;

type RuleRow = {
  id: string;
  workspaceId: string;
  name: string;
  isActive: boolean;
  jobId: string | null;
  stageCategory: string | null;
  stageKey: string | null;
  action: AutomationAction;
  config: Record<string, unknown>;
  delayMinutes: number;
  onlyIfInStage: boolean;
  createdBy: string;
  deletedAt: string | null;
};

type ClaimedRun = { id: string; ruleId: string; applicationId: string; stageId: string; attempts: number };

const RULE_SELECT = `
  SELECT r.id, r.workspace_id AS "workspaceId", r.name, r.is_active AS "isActive", r.job_id AS "jobId", r.stage_category AS "stageCategory",
         r.stage_key AS "stageKey", r.action, r.config, r.delay_minutes AS "delayMinutes", r.only_if_in_stage AS "onlyIfInStage",
         r.run_count AS "runCount", r.last_run_at AS "lastRunAt", r.created_by AS "createdBy", r.created_at AS "createdAt", r.updated_at AS "updatedAt",
         r.deleted_at AS "deletedAt", j.title AS "jobTitle", trim(concat_ws(' ', u.first_name, u.last_name)) AS "createdByName",
         (SELECT count(*)::int FROM ats_automation_runs x WHERE x.rule_id = r.id AND x.status = 'pending') AS pending,
         (SELECT count(*)::int FROM ats_automation_runs x WHERE x.rule_id = r.id AND x.status = 'failed') AS failed
    FROM ats_automation_rules r
    LEFT JOIN ats_jobs j ON j.id = r.job_id
    LEFT JOIN core_users u ON u.id = r.created_by`;

/**
 * Stage-entry automations: "when a candidate enters <stage> (on <job>), after <delay>, do <action>".
 * - Trigger: the append-only `ats_application_events` stream (every stage entry carries `to_stage_id`), read by a cursor.
 * - Each match becomes an `ats_automation_runs` row (idempotent per rule+event), executed when due.
 * - Actions run through the regular services as the rule's author, so permissions and side-effects
 *   (mail outbox, demo-contact guards, timeline events) are exactly those of a person doing it by hand.
 */
export class AutomationsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly notifier: PeopleNotifier,
    private readonly attempts: AssessmentAttemptsService,
    private readonly scheduling: SchedulingService,
    private readonly talent: TalentService,
    private readonly logger: Logger,
  ) {}

  private requireEditor(scope: RecruitScope): void {
    if (!(this.access.isRecruiter(scope) || this.access.can(scope, RECRUIT_SLUGS.settings, AccessLevel.WRITE))) {
      throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only recruiters can manage automations');
    }
  }

  // --- Rules ----------------------------------------------------------------------------------------

  async list(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      return tx.query(`${RULE_SELECT} WHERE r.workspace_id = $1 AND r.deleted_at IS NULL ORDER BY r.is_active DESC, r.created_at DESC`, [workspaceId]);
    });
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof ruleBody>) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.requireEditor(scope);
      await this.validateTargets(tx, workspaceId, body);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_automation_rules (id, workspace_id, name, is_active, job_id, stage_category, stage_key, action, config, delay_minutes, only_if_in_stage, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)`,
        [id, workspaceId, body.name, body.isActive, body.jobId ?? null, body.stageCategory ?? null, body.stageKey ?? null, body.action, json(body.config), body.delayMinutes, body.onlyIfInStage, scope.userId],
      );
      return id;
    });
    return this.get(actor, workspaceId, id);
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const [row] = await tx.query(`${RULE_SELECT} WHERE r.id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL`, [id, workspaceId]);
      if (!row) throw new NotFoundError('Automation', id);
      return row;
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, patch: z.infer<typeof rulePatchBody>) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.requireEditor(scope);
      const rows = await tx.query(
        `UPDATE ats_automation_rules SET name = COALESCE($3, name), is_active = COALESCE($4, is_active), delay_minutes = COALESCE($5, delay_minutes), updated_at = now()
          WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`,
        [id, workspaceId, patch.name ?? null, patch.isActive ?? null, patch.delayMinutes ?? null],
      );
      if (!rows.length) throw new NotFoundError('Automation', id);
      if (patch.isActive === false) {
        await tx.query(`UPDATE ats_automation_runs SET status = 'skipped', result = '{"reason":"rule_paused"}'::jsonb, finished_at = now() WHERE rule_id = $1 AND status = 'pending'`, [id]);
      }
    });
    return this.get(actor, workspaceId, id);
  }

  async remove(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.requireEditor(scope);
      const rows = await tx.query(`UPDATE ats_automation_rules SET deleted_at = now(), is_active = false WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`, [id, workspaceId]);
      if (!rows.length) throw new NotFoundError('Automation', id);
      await tx.query(`UPDATE ats_automation_runs SET status = 'skipped', result = '{"reason":"rule_deleted"}'::jsonb, finished_at = now() WHERE rule_id = $1 AND status = 'pending'`, [id]);
    });
    return { ok: true };
  }

  async runs(actor: Actor, workspaceId: string, query: z.infer<typeof runsQuery>) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const pageSize = query.pageSize ?? 25;
      const offset = ((query.page ?? 1) - 1) * pageSize;
      const where = `x.workspace_id = $1 AND ($2::uuid IS NULL OR x.rule_id = $2) AND ($3::text IS NULL OR x.status = $3)`;
      const params = [workspaceId, query.ruleId ?? null, query.status ?? null];
      const items = await tx.query(
        `SELECT x.id, x.rule_id AS "ruleId", r.name AS "ruleName", r.action, x.application_id AS "applicationId",
                trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName", j.title AS "jobTitle", s.name AS "stageName",
                x.due_at AS "dueAt", x.status, x.attempts, x.result, x.error, x.created_at AS "createdAt", x.finished_at AS "finishedAt"
           FROM ats_automation_runs x
           JOIN ats_automation_rules r ON r.id = x.rule_id
           JOIN ats_applications a ON a.id = x.application_id
           JOIN ats_candidates c ON c.id = a.candidate_id
           JOIN ats_jobs j ON j.id = a.job_id
           LEFT JOIN ats_pipeline_stages s ON s.id = x.stage_id
          WHERE ${where}
          ORDER BY x.created_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
        params,
      );
      const [total] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_automation_runs x WHERE ${where}`, params);
      return { items, total: total?.n ?? 0, page: query.page ?? 1, pageSize };
    });
  }

  /** Re-queues a failed or skipped run (e.g. after fixing the assessment it pointed at). */
  async retry(actor: Actor, workspaceId: string, runId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.requireEditor(scope);
      const rows = await tx.query(
        `UPDATE ats_automation_runs SET status = 'pending', attempts = 0, error = NULL, result = NULL, due_at = now(), finished_at = NULL
          WHERE id = $1 AND workspace_id = $2 AND status IN ('failed','skipped') RETURNING id`,
        [runId, workspaceId],
      );
      if (!rows.length) throw new NotFoundError('Automation run', runId);
      return { ok: true };
    });
  }

  private async validateTargets(tx: SqlExecutor, workspaceId: string, body: z.infer<typeof ruleBody>): Promise<void> {
    if (body.jobId) {
      const [job] = await tx.query(`SELECT 1 FROM ats_jobs WHERE id = $1 AND workspace_id = $2`, [body.jobId, workspaceId]);
      if (!job) throw new ValidationError({ jobId: 'Unknown job' });
    }
    if (body.action === 'send_assessment') {
      const [a] = await tx.query(`SELECT 1 FROM ats_assessments WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.config.assessmentId, workspaceId]);
      if (!a) throw new ValidationError({ 'config.assessmentId': 'Unknown assessment' });
    }
    if (body.action === 'add_to_pool') {
      const [p] = await tx.query(`SELECT 1 FROM ats_talent_pools WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.config.poolId, workspaceId]);
      if (!p) throw new ValidationError({ 'config.poolId': 'Unknown talent pool' });
    }
  }

  // --- Engine ---------------------------------------------------------------------------------------

  /** One tick: turn new stage entries into runs, then execute what is due. */
  async tick(): Promise<{ scheduled: number; executed: number }> {
    const scheduled = await this.schedule();
    let executed = 0;
    for (const run of await this.claim()) {
      await this.execute(run);
      executed += 1;
    }
    return { scheduled, executed };
  }

  private async schedule(): Promise<number> {
    return this.sql.run(async (tx) => {
      await tx.query(`INSERT INTO ats_automation_cursor (name, last_created_at) VALUES ($1, now()) ON CONFLICT (name) DO NOTHING`, [CURSOR]);
      const [cursor] = await tx.query<{ at: Date }>(`SELECT last_created_at AS at FROM ats_automation_cursor WHERE name = $1 FOR UPDATE`, [CURSOR]);
      if (!cursor) return 0;
      const since = new Date(new Date(cursor.at).getTime() - OVERLAP_MS);
      const events = await tx.query<{ id: string; createdAt: Date }>(
        `SELECT e.id, e.created_at AS "createdAt" FROM ats_application_events e
          WHERE e.created_at > $1 AND e.to_stage_id IS NOT NULL AND e.application_id IS NOT NULL
          ORDER BY e.created_at LIMIT ${SCAN_LIMIT}`,
        [since],
      );
      if (!events.length) return 0;
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO ats_automation_runs (id, workspace_id, rule_id, event_id, application_id, stage_id, due_at)
         SELECT gen_random_uuid(), r.workspace_id, r.id, e.id, e.application_id, e.to_stage_id, e.created_at + make_interval(mins => r.delay_minutes)
           FROM ats_application_events e
           JOIN ats_applications a ON a.id = e.application_id
           JOIN ats_pipeline_stages s ON s.id = e.to_stage_id
           JOIN ats_automation_rules r ON r.workspace_id = e.workspace_id AND r.is_active AND r.deleted_at IS NULL
                AND e.created_at >= r.created_at
                AND (r.job_id IS NULL OR r.job_id = a.job_id)
                AND (r.stage_category IS NULL OR r.stage_category = s.category)
                AND (r.stage_key IS NULL OR r.stage_key = s.key)
          WHERE e.id = ANY($1::uuid[])
         ON CONFLICT (rule_id, event_id) DO NOTHING
         RETURNING id`,
        [events.map((e) => e.id)],
      );
      const last = events[events.length - 1]!.createdAt;
      await tx.query(`UPDATE ats_automation_cursor SET last_created_at = GREATEST(last_created_at, $2) WHERE name = $1`, [CURSOR, last]);
      return inserted.length;
    });
  }

  private async claim(): Promise<ClaimedRun[]> {
    return this.sql.run(async (tx) => {
      // A worker that died mid-run leaves rows in `running`; hand them back after 15 minutes.
      await tx.query(`UPDATE ats_automation_runs SET status = 'pending' WHERE status = 'running' AND due_at < now() - interval '15 minutes' AND attempts < ${MAX_ATTEMPTS}`);
      return tx.query<ClaimedRun>(
        `UPDATE ats_automation_runs x SET status = 'running', attempts = x.attempts + 1, due_at = now()
          WHERE x.id IN (SELECT id FROM ats_automation_runs WHERE status = 'pending' AND due_at <= now() ORDER BY due_at LIMIT ${CLAIM_LIMIT} FOR UPDATE SKIP LOCKED)
          RETURNING x.id, x.rule_id AS "ruleId", x.application_id AS "applicationId", x.stage_id AS "stageId", x.attempts`,
      );
    });
  }

  private async finish(run: ClaimedRun, status: 'done' | 'skipped' | 'failed' | 'pending', result: Record<string, unknown> | null, error: string | null): Promise<void> {
    await this.sql.run(async (tx) => {
      await tx.query(
        `UPDATE ats_automation_runs SET status = $2, result = $3::jsonb, error = $4,
                finished_at = CASE WHEN $2 = 'pending' THEN NULL ELSE now() END,
                due_at = CASE WHEN $2 = 'pending' THEN now() + make_interval(mins => 5 * attempts) ELSE due_at END
          WHERE id = $1`,
        [run.id, status, result ? json(result) : null, error],
      );
      if (status === 'done') await tx.query(`UPDATE ats_automation_rules SET run_count = run_count + 1, last_run_at = now() WHERE id = $1`, [run.ruleId]);
    });
  }

  private async execute(run: ClaimedRun): Promise<void> {
    try {
      const ctx = await this.sql.read(async (tx) => {
        const [rule] = await tx.query<RuleRow>(`${RULE_SELECT} WHERE r.id = $1`, [run.ruleId]);
        const [app] = await tx.query<{ status: string; stageId: string; jobId: string; candidateId: string; recruiterId: string | null; demo: boolean; candidateName: string; jobTitle: string; organizationId: string }>(
          `SELECT a.status, a.stage_id AS "stageId", a.job_id AS "jobId", a.candidate_id AS "candidateId", a.recruiter_id AS "recruiterId",
                  (c.contact_blocked = 'demo') IS TRUE AS demo, trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName",
                  j.title AS "jobTitle", j.organization_id AS "organizationId"
             FROM ats_applications a JOIN ats_candidates c ON c.id = a.candidate_id JOIN ats_jobs j ON j.id = a.job_id WHERE a.id = $1`,
          [run.applicationId],
        );
        return { rule, app };
      });
      const { rule, app } = ctx;
      if (!rule || !rule.isActive || rule.deletedAt) return this.finish(run, 'skipped', { reason: 'rule_inactive' }, null);
      if (!app) return this.finish(run, 'skipped', { reason: 'application_missing' }, null);
      const terminalAction = rule.stageCategory && ['rejected', 'withdrawn', 'hired'].includes(rule.stageCategory);
      if (app.status !== 'active' && !terminalAction) return this.finish(run, 'skipped', { reason: `application_${app.status}` }, null);
      if (rule.onlyIfInStage && app.stageId !== run.stageId) return this.finish(run, 'skipped', { reason: 'left_stage' }, null);
      const contactsCandidate = rule.action === 'send_assessment' || rule.action === 'send_scheduling_link';
      if (contactsCandidate && app.demo) return this.finish(run, 'skipped', { reason: 'demo_candidate' }, null);

      const actor = await this.actorFor(rule.createdBy, rule.workspaceId);
      if (!actor) return this.finish(run, 'skipped', { reason: 'author_unavailable' }, null);
      const result = await this.perform(rule, run, app, actor);
      await this.finish(run, 'done', result, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ runId: run.id, ruleId: run.ruleId, err: message }, 'recruit automation run failed');
      await this.finish(run, run.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', null, message.slice(0, 1000)).catch(() => undefined);
    }
  }

  private async perform(
    rule: RuleRow,
    run: ClaimedRun,
    app: { jobId: string; candidateId: string; recruiterId: string | null; candidateName: string; jobTitle: string; organizationId: string },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    const c = rule.config;
    const ws = rule.workspaceId;
    switch (rule.action) {
      case 'send_assessment': {
        const res = await this.attempts.invite(actor, ws, { assessmentId: String(c.assessmentId), applicationIds: [run.applicationId], expiresInDays: Number(c.expiresInDays ?? 7), notify: true });
        return { invited: res };
      }
      case 'send_scheduling_link': {
        const from = new Date();
        const to = new Date(from.getTime() + Number(c.windowDays ?? 10) * 86_400_000);
        const res = await this.scheduling.createLink(actor, ws, {
          applicationId: run.applicationId,
          title: String(c.title),
          type: 'technical',
          format: (c.format as 'video' | 'phone' | 'onsite') ?? 'video',
          durationMinutes: Number(c.durationMinutes ?? 45),
          interviewerIds: (c.interviewerIds as string[]) ?? [],
          from: from.toISOString().slice(0, 10),
          to: to.toISOString().slice(0, 10),
          timezone: String(c.timezone ?? 'UTC'),
          codingEnabled: false,
          expiresInDays: Math.min(30, Number(c.windowDays ?? 10)),
          maxSlots: 20,
        });
        return { link: res };
      }
      case 'add_to_pool': {
        const res = await this.talent.addMembers(actor, ws, String(c.poolId), { candidateIds: [app.candidateId], note: `Added by automation “${rule.name}”` });
        return { pool: res };
      }
      case 'create_task':
      case 'notify_team':
      case 'tag_candidate':
        return this.sql.run(async (tx) => {
          if (rule.action === 'create_task') {
            const assignee = (c.assigneeId as string | null | undefined) || app.recruiterId || rule.createdBy;
            const id = randomUUID();
            await tx.query(
              `INSERT INTO ats_recruit_tasks (id, workspace_id, application_id, candidate_id, title, due_at, priority, assignee_id, source, rule_id, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'automation',$9,$10)`,
              [id, ws, run.applicationId, app.candidateId, String(c.title), addMinutes(new Date(), Number(c.dueInHours ?? 24) * 60), String(c.priority ?? 'normal'), assignee, rule.id, rule.createdBy],
            );
            await this.notifier.notify(tx, {
              userId: assignee,
              workspaceId: ws,
              kind: 'recruit.task',
              title: `New task: ${String(c.title)}`,
              body: `${app.candidateName} · ${app.jobTitle}`,
              actionUrl: staffPageUrl(app.organizationId, ws, 'tasks'),
            });
            return { taskId: id, assigneeId: assignee };
          }
          if (rule.action === 'notify_team') {
            const team = await hiringTeamIds(tx, app.jobId);
            for (const userId of team) {
              await this.notifier.notify(tx, {
                userId,
                workspaceId: ws,
                kind: 'recruit.automation',
                title: `${app.candidateName} · ${app.jobTitle}`,
                body: String(c.message),
                actionUrl: staffPageUrl(app.organizationId, ws, `applications/${run.applicationId}`),
              });
            }
            return { notified: team.length };
          }
          const tag = String(c.tag).trim().toLowerCase();
          await tx.query(`UPDATE ats_candidates SET tags = array_append(tags, $2), updated_at = now() WHERE id = $1 AND NOT ($2 = ANY(tags))`, [app.candidateId, tag]);
          await recordEvent(tx, {
            workspaceId: ws,
            applicationId: run.applicationId,
            candidateId: app.candidateId,
            actor: { type: 'system', id: null, name: `Automation: ${rule.name}` },
            type: 'candidate_tagged',
            data: { tag, ruleId: rule.id },
          });
          return { tag };
        });
    }
  }

  /** Rebuilds the author's actor the same way sign-in does, so automations never exceed what the author may do. */
  private async actorFor(userId: string, workspaceId: string): Promise<Actor | null> {
    return this.sql.read(async (tx) => {
      const [row] = await tx.query<{ organizationId: string; isSuper: boolean; roleIds: string[]; slugs: string[] }>(
        `SELECT w.organization_id AS "organizationId", u.is_platform_owner AS "isSuper",
                COALESCE(array_agg(r.id) FILTER (WHERE r.id IS NOT NULL), '{}') AS "roleIds",
                COALESCE(array_agg(r.slug) FILTER (WHERE r.id IS NOT NULL), '{}') AS slugs
           FROM core_users u
           JOIN core_workspaces w ON w.id = $2
           JOIN core_members m ON m.workspace_id = w.id AND m.user_id = u.id AND m.deleted_at IS NULL
           LEFT JOIN core_user_roles ur ON ur.user_id = u.id
           LEFT JOIN core_roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
          WHERE u.id = $1 AND u.deleted_at IS NULL
          GROUP BY w.organization_id, u.is_platform_owner`,
        [userId, workspaceId],
      );
      if (!row) return null;
      const isOrgAdmin = row.slugs.some((s) => ORG_ADMIN_SLUGS.has(s));
      return {
        userId,
        organizationId: row.organizationId,
        workspaceId,
        roleIds: row.roleIds,
        isSuper: row.isSuper === true,
        isOrgAdmin,
        canInvite: false,
        sessionId: 'recruit-automation',
      };
    });
  }
}
