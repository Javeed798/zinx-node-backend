import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { staffPageUrl } from '../application-core.js';
import { audit, RECRUIT_SLUGS } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { slaBreachQuery, slaPolicyBody } from './programs.schemas.js';
import { Filters, pageOf } from './shared.js';

export type SlaMetric = 'new_application_review' | 'stage_idle' | 'feedback_overdue' | 'offer_approval' | 'requisition_approval';

type Policy = {
  id: string;
  workspaceId: string;
  name: string;
  metric: SlaMetric;
  stageCategory: string | null;
  jobId: string | null;
  thresholdHours: number;
  escalateAfterHours: number | null;
};

type Detected = { entityType: string; entityId: string; applicationId: string | null; jobId: string | null; ownerId: string | null; startedAt: string };

/**
 * One query per metric: what is overdue right now. Parameters: $1 workspace, $2 threshold hours,
 * $3 stage category (or null), $4 job (or null). `started_at` identifies the episode, so the same
 * application idling again later opens a new breach instead of reusing a resolved one.
 * `startedAt` is read as text: a JS Date would drop the microseconds RESOLVE compares against.
 */
/** Seeded demo records never raise alerts to real staff. */
const notDemo = (applicationIdColumn: string) =>
  `NOT EXISTS (SELECT 1 FROM ats_applications da JOIN ats_candidates dc ON dc.id = da.candidate_id WHERE da.id = ${applicationIdColumn} AND dc.contact_blocked = 'demo')`;

const DETECT: Record<SlaMetric, string> = {
  new_application_review: `
    SELECT 'application' AS "entityType", a.id AS "entityId", a.id AS "applicationId", a.job_id AS "jobId",
           COALESCE(a.recruiter_id, j.created_by) AS "ownerId", a.stage_changed_at::text AS "startedAt"
      FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id JOIN ats_jobs j ON j.id = a.job_id
     WHERE a.workspace_id = $1 AND a.status = 'active' AND s.category = 'applied'
       AND a.stage_changed_at < now() - make_interval(hours => $2::int) AND ($3::text IS NULL OR true) AND ($4::uuid IS NULL OR a.job_id = $4)
       AND ${notDemo('a.id')}`,
  stage_idle: `
    SELECT 'application' AS "entityType", a.id AS "entityId", a.id AS "applicationId", a.job_id AS "jobId",
           COALESCE(a.recruiter_id, j.created_by) AS "ownerId", a.stage_changed_at::text AS "startedAt"
      FROM ats_applications a JOIN ats_pipeline_stages s ON s.id = a.stage_id JOIN ats_jobs j ON j.id = a.job_id
     WHERE a.workspace_id = $1 AND a.status = 'active' AND s.category NOT IN ('hired','rejected','withdrawn')
       AND ($3::text IS NULL OR s.category = $3) AND ($4::uuid IS NULL OR a.job_id = $4)
       AND a.stage_changed_at < now() - make_interval(hours => $2::int) AND ${notDemo('a.id')}`,
  feedback_overdue: `
    SELECT 'interview' AS "entityType", i.id AS "entityId", i.application_id AS "applicationId", i.job_id AS "jobId",
           NULL::uuid AS "ownerId", i.ends_at::text AS "startedAt"
      FROM ats_interviews i
     WHERE i.workspace_id = $1 AND i.status IN ('scheduled','in_progress','completed') AND i.ends_at < now() - make_interval(hours => $2::int)
       AND i.ends_at > now() - interval '60 days' AND ($3::text IS NULL OR true) AND ($4::uuid IS NULL OR i.job_id = $4) AND ${notDemo('i.application_id')}
       AND EXISTS (SELECT 1 FROM ats_interview_participants p WHERE p.interview_id = i.id AND p.role <> 'observer'
                     AND NOT EXISTS (SELECT 1 FROM ats_feedback f WHERE f.interview_id = i.id AND f.author_id = p.user_id AND f.status = 'submitted'))`,
  offer_approval: `
    SELECT 'offer' AS "entityType", o.id AS "entityId", o.application_id AS "applicationId", o.job_id AS "jobId",
           (SELECT ap.approver_id FROM ats_offer_approvals ap WHERE ap.offer_id = o.id AND ap.status = 'pending' ORDER BY ap.step LIMIT 1) AS "ownerId",
           o.updated_at::text AS "startedAt"
      FROM ats_offers o
     WHERE o.workspace_id = $1 AND o.status = 'pending_approval' AND o.updated_at < now() - make_interval(hours => $2::int)
       AND ($3::text IS NULL OR true) AND ($4::uuid IS NULL OR o.job_id = $4) AND ${notDemo('o.application_id')}`,
  requisition_approval: `
    SELECT 'requisition' AS "entityType", r.id AS "entityId", NULL::uuid AS "applicationId", NULL::uuid AS "jobId",
           (SELECT ap.approver_id FROM ats_requisition_approvals ap WHERE ap.requisition_id = r.id AND ap.status = 'pending' LIMIT 1) AS "ownerId",
           r.submitted_at::text AS "startedAt"
      FROM ats_requisitions r
     WHERE r.workspace_id = $1 AND r.status = 'pending_approval' AND r.submitted_at < now() - make_interval(hours => $2::int)
       AND ($3::text IS NULL OR true) AND ($4::uuid IS NULL OR true)`,
};

/** Open breaches whose condition no longer holds (the episode ended). */
const RESOLVE = `
  UPDATE ats_sla_breaches b SET resolved_at = now()
    FROM ats_sla_policies p
   WHERE p.id = b.policy_id AND b.resolved_at IS NULL AND (
     NOT p.is_active
     OR (b.entity_type = 'application' AND NOT EXISTS (
          SELECT 1 FROM ats_applications a WHERE a.id = b.entity_id AND a.status = 'active' AND a.stage_changed_at = b.started_at))
     OR (b.entity_type = 'interview' AND NOT EXISTS (
          SELECT 1 FROM ats_interviews i WHERE i.id = b.entity_id AND i.status <> 'cancelled'
             AND EXISTS (SELECT 1 FROM ats_interview_participants pp WHERE pp.interview_id = i.id AND pp.role <> 'observer'
                           AND NOT EXISTS (SELECT 1 FROM ats_feedback f WHERE f.interview_id = i.id AND f.author_id = pp.user_id AND f.status = 'submitted'))))
     OR (b.entity_type = 'offer' AND NOT EXISTS (SELECT 1 FROM ats_offers o WHERE o.id = b.entity_id AND o.status = 'pending_approval'))
     OR (b.entity_type = 'requisition' AND NOT EXISTS (SELECT 1 FROM ats_requisitions r WHERE r.id = b.entity_id AND r.status = 'pending_approval'))
   )
  RETURNING b.id`;

export const RECOMMENDED_POLICIES: { name: string; metric: SlaMetric; thresholdHours: number; escalateAfterHours: number; stageCategory?: string }[] = [
  { name: 'Review new applicants within 2 days', metric: 'new_application_review', thresholdHours: 48, escalateAfterHours: 48 },
  { name: 'No candidate waits more than a week in a stage', metric: 'stage_idle', thresholdHours: 168, escalateAfterHours: 72 },
  { name: 'Interview feedback within 1 day', metric: 'feedback_overdue', thresholdHours: 24, escalateAfterHours: 24 },
  { name: 'Offer approvals within 2 days', metric: 'offer_approval', thresholdHours: 48, escalateAfterHours: 24 },
  { name: 'Requisition approvals within 3 days', metric: 'requisition_approval', thresholdHours: 72, escalateAfterHours: 48 },
];

const METRIC_LABEL: Record<SlaMetric, string> = {
  new_application_review: 'new applicants waiting for review',
  stage_idle: 'candidates idle in a stage',
  feedback_overdue: 'interview feedback overdue',
  offer_approval: 'offer approvals waiting',
  requisition_approval: 'requisition approvals waiting',
};

/**
 * Recruiting service levels. The SLA job detects overdue work per active policy, opens one breach
 * per episode, tells the owner (one digest per person, not one notice per item), escalates to
 * recruiting managers after `escalateAfterHours`, and resolves breaches once the work moves on.
 */
export class SlaService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly notifier: PeopleNotifier,
    private readonly logger: Logger,
  ) {}

  async policies(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      const items = await tx.query(
        `SELECT p.id, p.name, p.metric, p.stage_category AS "stageCategory", p.job_id AS "jobId", j.title AS "jobTitle",
                p.threshold_hours AS "thresholdHours", p.escalate_after_hours AS "escalateAfterHours", p.is_active AS "isActive",
                p.created_at AS "createdAt",
                (SELECT count(*)::int FROM ats_sla_breaches b WHERE b.policy_id = p.id AND b.resolved_at IS NULL) AS "openBreaches"
           FROM ats_sla_policies p LEFT JOIN ats_jobs j ON j.id = p.job_id
          WHERE p.workspace_id = $1 ORDER BY p.created_at`,
        [workspaceId],
      );
      return { items, canEdit: this.access.can(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE), recommended: RECOMMENDED_POLICIES };
    });
  }

  async savePolicy(actor: Actor, workspaceId: string, id: string | null, body: z.infer<typeof slaPolicyBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'Only recruiting admins can change service levels');
      if (body.jobId) {
        const [job] = await tx.query(`SELECT 1 FROM ats_jobs WHERE id = $1 AND workspace_id = $2`, [body.jobId, workspaceId]);
        if (!job) throw new NotFoundError('Job', body.jobId);
      }
      const policyId = id ?? randomUUID();
      if (id) {
        const rows = await tx.query(
          `UPDATE ats_sla_policies SET name = $3, metric = $4, stage_category = $5, job_id = $6, threshold_hours = $7, escalate_after_hours = $8, is_active = $9, updated_at = now()
            WHERE id = $1 AND workspace_id = $2 RETURNING id`,
          [id, workspaceId, body.name, body.metric, body.stageCategory ?? null, body.jobId ?? null, body.thresholdHours, body.escalateAfterHours ?? null, body.isActive],
        );
        if (!rows[0]) throw new NotFoundError('SLA policy', id);
      } else {
        await tx.query(
          `INSERT INTO ats_sla_policies (id, workspace_id, name, metric, stage_category, job_id, threshold_hours, escalate_after_hours, is_active, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [policyId, workspaceId, body.name, body.metric, body.stageCategory ?? null, body.jobId ?? null, body.thresholdHours, body.escalateAfterHours ?? null, body.isActive, actor.userId],
        );
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'sla_policy', entityId: policyId, action: id ? 'updated' : 'created' });
      return { id: policyId };
    });
  }

  async addRecommended(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'Only recruiting admins can change service levels');
      let added = 0;
      for (const p of RECOMMENDED_POLICIES) {
        const [exists] = await tx.query(`SELECT 1 FROM ats_sla_policies WHERE workspace_id = $1 AND metric = $2 AND job_id IS NULL`, [workspaceId, p.metric]);
        if (exists) continue;
        await tx.query(
          `INSERT INTO ats_sla_policies (id, workspace_id, name, metric, stage_category, threshold_hours, escalate_after_hours, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(), workspaceId, p.name, p.metric, p.stageCategory ?? null, p.thresholdHours, p.escalateAfterHours, actor.userId],
        );
        added += 1;
      }
      return { added };
    });
  }

  async deletePolicy(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'Only recruiting admins can change service levels');
      const rows = await tx.query(`DELETE FROM ats_sla_policies WHERE id = $1 AND workspace_id = $2 RETURNING id`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('SLA policy', id);
      return { id };
    });
  }

  async breaches(actor: Actor, workspaceId: string, query: z.infer<typeof slaBreachQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      const f = new Filters(workspaceId);
      f.raw('b.workspace_id = $1');
      if (query.state === 'open') f.raw('b.resolved_at IS NULL');
      else if (query.state === 'escalated') f.raw('b.resolved_at IS NULL AND b.escalated_at IS NOT NULL');
      else if (query.state === 'resolved') f.raw('b.resolved_at IS NOT NULL');
      if (query.policyId) f.add('b.policy_id = $?', query.policyId);
      if (query.ownerId) f.add('b.owner_id = $?', query.ownerId);
      if (query.mine) f.add('b.owner_id = $?', actor.userId);
      const jobs = await this.access.visibleJobIds(tx, scope);
      if (jobs) {
        f.add('b.owner_id = $?', actor.userId);
        const own = f.where.pop()!;
        f.add(`(b.job_id = ANY($?::uuid[]) OR ${own})`, jobs);
      }
      const { page, pageSize, limit, offset } = pageOf(query);
      const [count] = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_sla_breaches b WHERE ${f.sql()}`, f.params);
      const items = await tx.query(
        `SELECT b.id, b.policy_id AS "policyId", p.name AS "policyName", p.metric, b.entity_type AS "entityType", b.entity_id AS "entityId",
                b.application_id AS "applicationId", a.candidate_id AS "candidateId", trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName",
                b.job_id AS "jobId", j.title AS "jobTitle", b.owner_id AS "ownerId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName",
                b.started_at AS "startedAt", b.due_at AS "dueAt", b.breached_at AS "breachedAt", b.escalated_at AS "escalatedAt", b.resolved_at AS "resolvedAt",
                round(extract(epoch FROM (COALESCE(b.resolved_at, now()) - b.due_at)) / 3600)::int AS "hoursOverdue"
           FROM ats_sla_breaches b
           JOIN ats_sla_policies p ON p.id = b.policy_id
           LEFT JOIN ats_applications a ON a.id = b.application_id
           LEFT JOIN ats_candidates c ON c.id = a.candidate_id
           LEFT JOIN ats_jobs j ON j.id = b.job_id
           LEFT JOIN core_users u ON u.id = b.owner_id
          WHERE ${f.sql()} ORDER BY b.resolved_at NULLS FIRST, b.due_at LIMIT ${limit} OFFSET ${offset}`,
        f.params,
      );
      return { items, total: count?.n ?? 0, page, pageSize };
    });
  }

  /** Compliance over a window: per policy and per owner, plus time to resolve. */
  async report(actor: Actor, workspaceId: string, days: number) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.analytics);
      this.access.require(scope, RECRUIT_SLUGS.analytics, AccessLevel.READ);
      const byPolicy = await tx.query(
        `SELECT p.id, p.name, p.metric, p.threshold_hours AS "thresholdHours",
                count(b.id)::int AS breaches,
                count(b.id) FILTER (WHERE b.resolved_at IS NULL)::int AS open,
                count(b.id) FILTER (WHERE b.escalated_at IS NOT NULL)::int AS escalated,
                round(avg(extract(epoch FROM (b.resolved_at - b.due_at)) / 3600) FILTER (WHERE b.resolved_at IS NOT NULL))::int AS "avgHoursLate"
           FROM ats_sla_policies p
           LEFT JOIN ats_sla_breaches b ON b.policy_id = p.id AND b.breached_at > now() - make_interval(days => $2::int)
          WHERE p.workspace_id = $1 GROUP BY p.id ORDER BY breaches DESC`,
        [workspaceId, days],
      );
      const byOwner = await tx.query(
        `SELECT b.owner_id AS "userId", trim(concat_ws(' ', u.first_name, u.last_name)) AS name,
                count(*)::int AS breaches, count(*) FILTER (WHERE b.resolved_at IS NULL)::int AS open,
                count(*) FILTER (WHERE b.escalated_at IS NOT NULL)::int AS escalated
           FROM ats_sla_breaches b JOIN core_users u ON u.id = b.owner_id
          WHERE b.workspace_id = $1 AND b.breached_at > now() - make_interval(days => $2::int)
          GROUP BY 1, 2 ORDER BY open DESC, breaches DESC LIMIT 25`,
        [workspaceId, days],
      );
      const daily = await tx.query(
        `SELECT d::date::text AS day, count(b.id)::int AS opened
           FROM generate_series(current_date - ($2::int - 1), current_date, interval '1 day') d
           LEFT JOIN ats_sla_breaches b ON b.workspace_id = $1 AND b.breached_at::date = d::date
          GROUP BY d ORDER BY d`,
        [workspaceId, Math.min(days, 90)],
      );
      return { byPolicy, byOwner, daily };
    });
  }

  async tick(): Promise<{ opened: number; escalated: number; resolved: number }> {
    const resolved = await this.sql.run((tx) => tx.query(RESOLVE));
    const policies = await this.sql.read((tx) =>
      tx.query<Policy>(
        `SELECT id, workspace_id AS "workspaceId", name, metric, stage_category AS "stageCategory", job_id AS "jobId",
                threshold_hours AS "thresholdHours", escalate_after_hours AS "escalateAfterHours"
           FROM ats_sla_policies WHERE is_active`,
      ),
    );
    let opened = 0;
    for (const policy of policies) {
      try {
        opened += await this.sql.run((tx) => this.detect(tx, policy));
      } catch (err) {
        this.logger.error({ err, policyId: policy.id }, 'SLA detection failed');
      }
    }
    const escalated = await this.sql.run((tx) => this.escalate(tx));
    return { opened, escalated, resolved: resolved.length };
  }

  private async detect(tx: SqlExecutor, policy: Policy): Promise<number> {
    const found = await tx.query<Detected>(`${DETECT[policy.metric]} LIMIT 2000`, [policy.workspaceId, policy.thresholdHours, policy.stageCategory, policy.jobId]);
    if (!found.length) return 0;
    const inserted = await tx.query<{ ownerId: string | null; jobId: string | null; entityId: string }>(
      `INSERT INTO ats_sla_breaches (id, workspace_id, policy_id, entity_type, entity_id, application_id, job_id, owner_id, started_at, due_at)
       SELECT gen_random_uuid(), $1, $2, x."entityType", x."entityId", x."applicationId", x."jobId", x."ownerId", x."startedAt",
              x."startedAt" + make_interval(hours => $3::int)
         FROM jsonb_to_recordset($4::jsonb) AS x("entityType" text, "entityId" uuid, "applicationId" uuid, "jobId" uuid, "ownerId" uuid, "startedAt" timestamptz)
       ON CONFLICT (policy_id, entity_type, entity_id, started_at) DO NOTHING
       RETURNING owner_id AS "ownerId", job_id AS "jobId", entity_id AS "entityId"`,
      [policy.workspaceId, policy.id, policy.thresholdHours, JSON.stringify(found)],
    );
    if (!inserted.length) return 0;
    const owners = new Map<string, number>();
    for (const row of inserted) {
      const targets = row.ownerId ? [row.ownerId] : policy.metric === 'feedback_overdue' ? await this.missingFeedback(tx, row.entityId) : [];
      for (const userId of targets) owners.set(userId, (owners.get(userId) ?? 0) + 1);
    }
    const [ws] = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [policy.workspaceId]);
    for (const [userId, n] of owners) {
      await this.notifier.notify(tx, {
        userId,
        workspaceId: policy.workspaceId,
        title: `${n} ${METRIC_LABEL[policy.metric]}`,
        body: `Past the "${policy.name}" service level.`,
        kind: 'recruit.sla_breach',
        actionUrl: ws ? staffPageUrl(ws.organizationId, policy.workspaceId, 'analytics/sla?mine=true') : null,
        metadata: { policyId: policy.id, count: n },
      });
    }
    return inserted.length;
  }

  private async missingFeedback(tx: SqlExecutor, interviewId: string): Promise<string[]> {
    const rows = await tx.query<{ userId: string }>(
      `SELECT p.user_id AS "userId" FROM ats_interview_participants p
        WHERE p.interview_id = $1 AND p.role <> 'observer'
          AND NOT EXISTS (SELECT 1 FROM ats_feedback f WHERE f.interview_id = p.interview_id AND f.author_id = p.user_id AND f.status = 'submitted')`,
      [interviewId],
    );
    return rows.map((r) => r.userId);
  }

  private async escalate(tx: SqlExecutor): Promise<number> {
    const rows = await tx.query<{ workspaceId: string; policyName: string; jobId: string | null }>(
      `UPDATE ats_sla_breaches b SET escalated_at = now()
         FROM ats_sla_policies p
        WHERE p.id = b.policy_id AND b.resolved_at IS NULL AND b.escalated_at IS NULL AND p.escalate_after_hours IS NOT NULL
          AND b.breached_at < now() - make_interval(hours => p.escalate_after_hours)
        RETURNING b.workspace_id AS "workspaceId", p.name AS "policyName", b.job_id AS "jobId"`,
    );
    const groups = new Map<string, { workspaceId: string; policyName: string; count: number; jobIds: Set<string> }>();
    for (const row of rows) {
      const key = `${row.workspaceId}:${row.policyName}`;
      const group = groups.get(key) ?? { workspaceId: row.workspaceId, policyName: row.policyName, count: 0, jobIds: new Set<string>() };
      group.count += 1;
      if (row.jobId) group.jobIds.add(row.jobId);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const [ws] = await tx.query<{ organizationId: string }>(`SELECT organization_id AS "organizationId" FROM core_workspaces WHERE id = $1`, [group.workspaceId]);
      const managers = await tx.query<{ id: string }>(
        `SELECT DISTINCT hiring_manager_id AS id FROM ats_jobs WHERE id = ANY($1::uuid[]) AND hiring_manager_id IS NOT NULL`,
        [[...group.jobIds]],
      );
      const recipients = new Set([...(await this.notifier.hrRecipients(tx, group.workspaceId, RECRUIT_SLUGS.settings)), ...managers.map((m) => m.id)]);
      for (const userId of recipients) {
        await this.notifier.notify(tx, {
          userId,
          workspaceId: group.workspaceId,
          title: `Escalation: ${group.count} item${group.count === 1 ? '' : 's'} still past "${group.policyName}"`,
          kind: 'recruit.sla_escalation',
          actionUrl: ws ? staffPageUrl(ws.organizationId, group.workspaceId, 'analytics/sla?state=escalated') : null,
        });
      }
    }
    return rows.length;
  }
}
