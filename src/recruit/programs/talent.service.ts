import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, json, RECRUIT_SLUGS } from '../common.js';
import type { RecruitComms } from '../comms.service.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import type { LinkSigner } from './link-signer.js';
import type { poolBody, poolMembersBody, poolMembersQuery, sequenceBody, sequencePatchBody, smartCriteria } from './programs.schemas.js';
import { DAY, pageOf } from './shared.js';

const S = RECRUIT_SLUGS.talent;
const UNSUBSCRIBE = 'unsubscribe';

export type SmartCriteria = z.infer<typeof smartCriteria>;
export type NurtureStep = { delayDays: number; subject: string; body: string };

/** Who may receive marketing email at all (also re-checked by `RecruitComms` at send time). */
const CONTACTABLE = `c.contact_blocked IS NULL AND c.marketing_opt_out_at IS NULL AND c.erased_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL`;

/**
 * SQL for a smart pool's criteria; every value is a bound parameter.
 * Silver medalists: rejected or withdrawn after reaching an interview or offer stage.
 */
export function criteriaSql(criteria: SmartCriteria, firstParam: number): { where: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (value: unknown) => {
    params.push(value);
    return `$${firstParam + params.length - 1}`;
  };
  if (criteria.skills?.length) where.push(`c.skills && ${p(criteria.skills)}::text[]`);
  if (criteria.tags?.length) where.push(`c.tags && ${p(criteria.tags)}::text[]`);
  if (criteria.sources?.length) where.push(`c.source = ANY(${p(criteria.sources)}::text[])`);
  if (criteria.locations?.length) where.push(`c.location ILIKE ANY(${p(criteria.locations.map((l) => `%${l}%`))}::text[])`);
  if (criteria.minYears != null) where.push(`c.total_experience_years >= ${p(criteria.minYears)}`);
  if (criteria.silverMedalists) {
    where.push(`EXISTS (
      SELECT 1 FROM ats_applications a
       WHERE a.candidate_id = c.id AND a.status IN ('rejected','withdrawn')
         AND EXISTS (SELECT 1 FROM ats_application_events e JOIN ats_pipeline_stages s ON s.id = e.to_stage_id
                      WHERE e.application_id = a.id AND s.category IN ('interview','final','selected','offer')))`);
  }
  return { where: where.length ? where.join(' AND ') : 'false', params };
}

/**
 * Talent CRM: pools of people worth keeping warm, and nurture sequences that email them.
 *  - Pools are manual, smart (criteria re-evaluated by the daily job) or both.
 *  - Nurture mail is marketing: one-click unsubscribe, never to blocked/erased/opted-out people,
 *    and an enrollment stops as soon as the person applies (the process takes over).
 */
export class TalentService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly comms: RecruitComms,
    private readonly signer: LinkSigner,
    private readonly logger: Logger,
  ) {}

  private requireWrite(scope: RecruitScope) {
    this.access.require(scope, S, AccessLevel.WRITE, 'You cannot change talent pools');
    this.requireBrowse(scope);
  }

  /** Pool membership spans the whole candidate database, so it follows candidate-database access, not job visibility. */
  private requireBrowse(scope: RecruitScope) {
    if (!this.access.isRecruiter(scope) && !this.access.can(scope, S, AccessLevel.UPDATE)) {
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE, 'Only recruiters can browse talent pool members');
    }
  }

  async pools(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const items = await tx.query(
        `SELECT p.id, p.name, p.description, p.owner_id AS "ownerId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "ownerName",
                p.smart_criteria AS "smartCriteria", p.created_at AS "createdAt", p.updated_at AS "updatedAt",
                (SELECT count(*)::int FROM ats_talent_pool_members m WHERE m.pool_id = p.id) AS members,
                (SELECT count(*)::int FROM ats_nurture_sequences s WHERE s.pool_id = p.id AND s.status = 'active') AS "activeSequences"
           FROM ats_talent_pools p LEFT JOIN core_users u ON u.id = p.owner_id
          WHERE p.workspace_id = $1 AND p.deleted_at IS NULL ORDER BY p.updated_at DESC`,
        [workspaceId],
      );
      return { items, canEdit: this.access.can(scope, S, AccessLevel.WRITE) };
    });
  }

  async createPool(actor: Actor, workspaceId: string, body: z.infer<typeof poolBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_talent_pools (id, workspace_id, name, description, owner_id, smart_criteria) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
        [id, workspaceId, body.name, body.description ?? null, actor.userId, body.smartCriteria ? json(body.smartCriteria) : null],
      );
      if (body.smartCriteria) await this.applyCriteria(tx, workspaceId, id, body.smartCriteria);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'talent_pool', entityId: id, action: 'created' });
      return { id };
    });
  }

  async updatePool(actor: Actor, workspaceId: string, id: string, body: Partial<z.infer<typeof poolBody>>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      await this.requirePool(tx, workspaceId, id);
      await tx.query(
        `UPDATE ats_talent_pools SET name = COALESCE($3, name), description = CASE WHEN $4 THEN $5 ELSE description END,
                smart_criteria = CASE WHEN $6 THEN $7::jsonb ELSE smart_criteria END, updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, body.name ?? null, body.description !== undefined, body.description ?? null, body.smartCriteria !== undefined, body.smartCriteria ? json(body.smartCriteria) : null],
      );
      if (body.smartCriteria) await this.applyCriteria(tx, workspaceId, id, body.smartCriteria);
      return { id };
    });
  }

  async deletePool(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.access.require(scope, S, AccessLevel.UPDATE, 'Only recruiting managers can delete talent pools');
      await this.requirePool(tx, workspaceId, id);
      await tx.query(`UPDATE ats_nurture_enrollments SET status = 'stopped', stopped_reason = 'pool_deleted', next_send_at = NULL
                       WHERE status = 'active' AND sequence_id IN (SELECT id FROM ats_nurture_sequences WHERE pool_id = $1)`, [id]);
      await tx.query(`UPDATE ats_nurture_sequences SET status = 'archived', updated_at = now() WHERE pool_id = $1`, [id]);
      await tx.query(`UPDATE ats_talent_pools SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'talent_pool', entityId: id, action: 'deleted' });
      return { id };
    });
  }

  async members(actor: Actor, workspaceId: string, poolId: string, query: z.infer<typeof poolMembersQuery>) {
    return this.sql.read(async (tx) => {
      this.requireBrowse(await this.access.scope(tx, actor, workspaceId, S));
      await this.requirePool(tx, workspaceId, poolId);
      const { page, pageSize, limit, offset } = pageOf(query);
      const params: unknown[] = [poolId];
      let filter = '';
      if (query.q) {
        params.push(`%${query.q}%`);
        filter = ` AND (c.first_name ILIKE $2 OR c.last_name ILIKE $2 OR c.email ILIKE $2 OR c.headline ILIKE $2)`;
      }
      const [count] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_talent_pool_members m JOIN ats_candidates c ON c.id = m.candidate_id WHERE m.pool_id = $1${filter}`,
        params,
      );
      const items = await tx.query(
        `SELECT c.id AS "candidateId", trim(concat_ws(' ', c.first_name, c.last_name)) AS name, c.email, c.headline, c.location, c.skills,
                c.total_experience_years::float AS "experienceYears", m.source, m.note, m.added_at AS "addedAt",
                (c.contact_blocked IS NOT NULL OR c.marketing_opt_out_at IS NOT NULL OR c.erased_at IS NOT NULL) AS "doNotContact",
                EXISTS (SELECT 1 FROM ats_applications a WHERE a.candidate_id = c.id AND a.status = 'active') AS "inProcess",
                (SELECT max(e.last_sent_at) FROM ats_nurture_enrollments e WHERE e.candidate_id = c.id) AS "lastNurturedAt"
           FROM ats_talent_pool_members m JOIN ats_candidates c ON c.id = m.candidate_id
          WHERE m.pool_id = $1${filter} ORDER BY m.added_at DESC LIMIT ${limit} OFFSET ${offset}`,
        params,
      );
      return { items, total: count?.n ?? 0, page, pageSize };
    });
  }

  async addMembers(actor: Actor, workspaceId: string, poolId: string, body: z.infer<typeof poolMembersBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      await this.requirePool(tx, workspaceId, poolId);
      const rows = await tx.query(
        `INSERT INTO ats_talent_pool_members (pool_id, candidate_id, workspace_id, source, note, added_by)
         SELECT $1, c.id, $2, 'manual', $4, $5 FROM ats_candidates c
          WHERE c.id = ANY($3::uuid[]) AND c.workspace_id = $2 AND c.deleted_at IS NULL AND c.erased_at IS NULL
         ON CONFLICT DO NOTHING RETURNING candidate_id`,
        [poolId, workspaceId, body.candidateIds, body.note ?? null, actor.userId],
      );
      await tx.query(`UPDATE ats_talent_pools SET updated_at = now() WHERE id = $1`, [poolId]);
      return { added: rows.length };
    });
  }

  async removeMember(actor: Actor, workspaceId: string, poolId: string, candidateId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      await this.requirePool(tx, workspaceId, poolId);
      await tx.query(`DELETE FROM ats_talent_pool_members WHERE pool_id = $1 AND candidate_id = $2`, [poolId, candidateId]);
      await tx.query(
        `UPDATE ats_nurture_enrollments SET status = 'stopped', stopped_reason = 'removed_from_pool', next_send_at = NULL
          WHERE candidate_id = $2 AND status = 'active' AND sequence_id IN (SELECT id FROM ats_nurture_sequences WHERE pool_id = $1)`,
        [poolId, candidateId],
      );
      return { removed: true };
    });
  }

  /** Pools a candidate belongs to (candidate profile sidebar). */
  async poolsOf(actor: Actor, workspaceId: string, candidateId: string) {
    return this.sql.read(async (tx) => {
      this.requireBrowse(await this.access.scope(tx, actor, workspaceId, S));
      return tx.query(
        `SELECT p.id, p.name, m.source, m.added_at AS "addedAt" FROM ats_talent_pool_members m JOIN ats_talent_pools p ON p.id = m.pool_id
          WHERE m.candidate_id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL ORDER BY p.name`,
        [candidateId, workspaceId],
      );
    });
  }

  /** Preview how many people a criteria set matches, before saving it. */
  async previewCriteria(actor: Actor, workspaceId: string, criteria: SmartCriteria) {
    return this.sql.read(async (tx) => {
      this.requireBrowse(await this.access.scope(tx, actor, workspaceId, S));
      const { where, params } = criteriaSql(criteria, 2);
      const [row] = await tx.query<{ n: number; contactable: number }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${CONTACTABLE})::int AS contactable FROM ats_candidates c
          WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.erased_at IS NULL AND c.merged_into_id IS NULL AND ${where}`,
        [workspaceId, ...params],
      );
      return { matches: row?.n ?? 0, contactable: row?.contactable ?? 0 };
    });
  }

  private async applyCriteria(tx: SqlExecutor, workspaceId: string, poolId: string, criteria: SmartCriteria): Promise<number> {
    const { where, params } = criteriaSql(criteria, 4);
    const rows = await tx.query(
      `INSERT INTO ats_talent_pool_members (pool_id, candidate_id, workspace_id, source, added_by)
       SELECT $1, c.id, $2, CASE WHEN $3::boolean THEN 'silver_medalist' ELSE 'smart' END, NULL FROM ats_candidates c
        WHERE c.workspace_id = $2 AND c.deleted_at IS NULL AND c.erased_at IS NULL AND c.merged_into_id IS NULL AND ${where}
        LIMIT 5000
       ON CONFLICT DO NOTHING RETURNING candidate_id`,
      [poolId, workspaceId, Boolean(criteria.silverMedalists), ...params],
    );
    return rows.length;
  }

  private async requirePool(tx: SqlExecutor, workspaceId: string, id: string) {
    const [row] = await tx.query<{ id: string; name: string }>(`SELECT id, name FROM ats_talent_pools WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [id, workspaceId]);
    if (!row) throw new NotFoundError('Talent pool', id);
    return row;
  }

  // --- Nurture sequences -----------------------------------------------------------------------

  async sequences(actor: Actor, workspaceId: string, poolId: string | null) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S);
      return tx.query(
        `SELECT s.id, s.pool_id AS "poolId", p.name AS "poolName", s.name, s.status, s.steps, s.created_at AS "createdAt", s.updated_at AS "updatedAt",
                count(e.id)::int AS enrolled,
                count(e.id) FILTER (WHERE e.status = 'active')::int AS active,
                count(e.id) FILTER (WHERE e.status = 'completed')::int AS completed,
                count(e.id) FILTER (WHERE e.status = 'unsubscribed')::int AS unsubscribed,
                count(e.id) FILTER (WHERE e.stopped_reason = 'applied')::int AS applied
           FROM ats_nurture_sequences s
           LEFT JOIN ats_talent_pools p ON p.id = s.pool_id
           LEFT JOIN ats_nurture_enrollments e ON e.sequence_id = s.id
          WHERE s.workspace_id = $1 AND ($2::uuid IS NULL OR s.pool_id = $2) AND s.status <> 'archived'
          GROUP BY s.id, p.name ORDER BY s.updated_at DESC`,
        [workspaceId, poolId],
      );
    });
  }

  async createSequence(actor: Actor, workspaceId: string, body: z.infer<typeof sequenceBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      if (body.poolId) await this.requirePool(tx, workspaceId, body.poolId);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_nurture_sequences (id, workspace_id, pool_id, name, status, steps, created_by) VALUES ($1,$2,$3,$4,'draft',$5::jsonb,$6)`,
        [id, workspaceId, body.poolId ?? null, body.name, json(body.steps), actor.userId],
      );
      return { id };
    });
  }

  async updateSequence(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof sequencePatchBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      const [row] = await tx.query<{ status: string; steps: NurtureStep[] }>(`SELECT status, steps FROM ats_nurture_sequences WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      if (!row) throw new NotFoundError('Sequence', id);
      if (row.status === 'archived') throw new ConflictError('SEQUENCE_ARCHIVED', 'Archived sequences cannot change');
      const steps = body.steps ?? row.steps;
      if (body.status === 'active' && steps.length === 0) throw new ValidationError({ steps: 'Add at least one email before activating' });
      await tx.query(`UPDATE ats_nurture_sequences SET name = COALESCE($3, name), status = COALESCE($4, status), steps = $5::jsonb, updated_at = now() WHERE id = $1 AND workspace_id = $2`, [
        id,
        workspaceId,
        body.name ?? null,
        body.status ?? null,
        json(steps),
      ]);
      if (body.status === 'archived') {
        await tx.query(`UPDATE ats_nurture_enrollments SET status = 'stopped', stopped_reason = 'archived', next_send_at = NULL WHERE sequence_id = $1 AND status = 'active'`, [id]);
      }
      // Shortened sequences: people already past the new last step are done.
      await tx.query(`UPDATE ats_nurture_enrollments SET status = 'completed', next_send_at = NULL WHERE sequence_id = $1 AND status = 'active' AND step_index >= $2`, [id, steps.length]);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'nurture_sequence', entityId: id, action: body.status ? `status_${body.status}` : 'updated' });
      return { id };
    });
  }

  /** Enrolls pool members (or chosen candidates) who can receive marketing email and are not in a process. */
  async enroll(actor: Actor, workspaceId: string, id: string, candidateIds: string[] | undefined) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.requireWrite(scope);
      const [seq] = await tx.query<{ poolId: string | null; status: string; steps: NurtureStep[] }>(
        `SELECT pool_id AS "poolId", status, steps FROM ats_nurture_sequences WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
      );
      if (!seq) throw new NotFoundError('Sequence', id);
      if (seq.status === 'archived') throw new ConflictError('SEQUENCE_ARCHIVED', 'Archived sequences cannot enroll people');
      if (!candidateIds?.length && !seq.poolId) throw new ValidationError({ candidateIds: 'Choose people to enroll' });
      const firstDelay = (seq.steps[0]?.delayDays ?? 0) * DAY;
      const rows = await tx.query(
        `INSERT INTO ats_nurture_enrollments (id, workspace_id, sequence_id, candidate_id, next_send_at, enrolled_by)
         SELECT gen_random_uuid(), $1, $2, c.id, now() + make_interval(secs => $5::float / 1000), $6
           FROM ats_candidates c
          WHERE c.workspace_id = $1 AND ${CONTACTABLE}
            AND ($3::uuid[] IS NULL OR c.id = ANY($3::uuid[]))
            AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM ats_talent_pool_members m WHERE m.pool_id = $4 AND m.candidate_id = c.id))
            AND NOT EXISTS (SELECT 1 FROM ats_applications a WHERE a.candidate_id = c.id AND a.status = 'active')
         ON CONFLICT (sequence_id, candidate_id) DO NOTHING RETURNING id`,
        [workspaceId, id, candidateIds?.length ? candidateIds : null, candidateIds?.length ? null : seq.poolId, firstDelay, actor.userId],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'nurture_sequence', entityId: id, action: 'enrolled', data: { count: rows.length } });
      return { enrolled: rows.length };
    });
  }

  async enrollments(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      this.requireBrowse(await this.access.scope(tx, actor, workspaceId, S));
      return tx.query(
        `SELECT e.id, e.candidate_id AS "candidateId", trim(concat_ws(' ', c.first_name, c.last_name)) AS name, e.step_index AS "stepIndex",
                e.status, e.next_send_at AS "nextSendAt", e.last_sent_at AS "lastSentAt", e.stopped_reason AS "stoppedReason", e.enrolled_at AS "enrolledAt"
           FROM ats_nurture_enrollments e JOIN ats_candidates c ON c.id = e.candidate_id
          WHERE e.sequence_id = $1 AND e.workspace_id = $2 ORDER BY e.enrolled_at DESC LIMIT 500`,
        [id, workspaceId],
      );
    });
  }

  unsubscribeUrl(candidateId: string): string {
    // A page that confirms with a POST: mail scanners prefetch GET links.
    return this.comms.link(`/careers/unsubscribe/${this.signer.sign(UNSUBSCRIBE, candidateId)}`);
  }

  unsubscribeToken(candidateId: string): string {
    return this.signer.sign(UNSUBSCRIBE, candidateId);
  }

  /** One-click unsubscribe from marketing (nurture) email; transactional process email is unaffected. */
  async unsubscribe(token: string): Promise<{ ok: boolean }> {
    const candidateId = this.signer.verify(UNSUBSCRIBE, token);
    if (!candidateId || !/^[0-9a-f-]{36}$/i.test(candidateId)) return { ok: false };
    await this.sql.run(async (tx) => {
      const [row] = await tx.query<{ workspaceId: string }>(
        `UPDATE ats_candidates SET marketing_opt_out_at = COALESCE(marketing_opt_out_at, now()) WHERE id = $1 RETURNING workspace_id AS "workspaceId"`,
        [candidateId],
      );
      if (!row) return;
      await tx.query(`UPDATE ats_nurture_enrollments SET status = 'unsubscribed', next_send_at = NULL WHERE candidate_id = $1 AND status = 'active'`, [candidateId]);
      await tx.query(
        `UPDATE ats_mail_outbox SET status = 'cancelled', last_error = 'Unsubscribed', locked_until = NULL
          WHERE status = 'pending' AND category = 'nurture' AND communication_id IN (SELECT id FROM ats_communications WHERE candidate_id = $1)`,
        [candidateId],
      );
      await audit(tx, { workspaceId: row.workspaceId, actor: { type: 'candidate', id: null }, entity: 'candidate', entityId: candidateId, action: 'marketing_unsubscribed' });
    });
    return { ok: true };
  }

  /** Sends due nurture steps, at most `batch` per run, each in its own transaction. */
  async tick(batch = 100): Promise<{ sent: number; stopped: number }> {
    let sent = 0;
    let stopped = 0;
    const due = await this.sql.read((tx) =>
      tx.query<{ id: string }>(
        `SELECT e.id FROM ats_nurture_enrollments e JOIN ats_nurture_sequences s ON s.id = e.sequence_id
          WHERE e.status = 'active' AND e.next_send_at <= now() AND s.status = 'active' ORDER BY e.next_send_at LIMIT $1`,
        [batch],
      ),
    );
    for (const { id } of due) {
      try {
        const outcome = await this.sql.run((tx) => this.sendStep(tx, id));
        if (outcome === 'sent') sent += 1;
        else if (outcome === 'stopped') stopped += 1;
      } catch (err) {
        this.logger.error({ err, enrollmentId: id }, 'nurture step failed');
      }
    }
    return { sent, stopped };
  }

  private async sendStep(tx: SqlExecutor, enrollmentId: string): Promise<'sent' | 'stopped' | 'skipped'> {
    const [row] = await tx.query<{
      workspaceId: string;
      candidateId: string;
      stepIndex: number;
      steps: NurtureStep[];
      enrolledAt: string;
      contactable: boolean;
      appliedSince: boolean;
    }>(
      `SELECT e.workspace_id AS "workspaceId", e.candidate_id AS "candidateId", e.step_index AS "stepIndex", s.steps, e.enrolled_at AS "enrolledAt",
              (${CONTACTABLE}) AS contactable,
              EXISTS (SELECT 1 FROM ats_applications a WHERE a.candidate_id = c.id AND a.applied_at > e.enrolled_at) AS "appliedSince"
         FROM ats_nurture_enrollments e JOIN ats_nurture_sequences s ON s.id = e.sequence_id JOIN ats_candidates c ON c.id = e.candidate_id
        WHERE e.id = $1 AND e.status = 'active' AND s.status = 'active' AND e.next_send_at <= now()
        FOR UPDATE OF e SKIP LOCKED`,
      [enrollmentId],
    );
    if (!row) return 'skipped';
    const stop = async (reason: string) => {
      await tx.query(`UPDATE ats_nurture_enrollments SET status = $2, stopped_reason = $3, next_send_at = NULL WHERE id = $1`, [
        enrollmentId,
        reason === 'unsubscribed' ? 'unsubscribed' : 'stopped',
        reason,
      ]);
      return 'stopped' as const;
    };
    if (!row.contactable) return stop('unsubscribed');
    if (row.appliedSince) return stop('applied');
    const step = row.steps[row.stepIndex];
    if (!step) {
      await tx.query(`UPDATE ats_nurture_enrollments SET status = 'completed', next_send_at = NULL WHERE id = $1`, [enrollmentId]);
      return 'stopped';
    }
    const footer = `\n\n—\nYou are receiving this because you are in our talent community. Unsubscribe: ${this.unsubscribeUrl(row.candidateId)}`;
    await this.comms.send(tx, {
      workspaceId: row.workspaceId,
      category: 'nurture',
      candidateId: row.candidateId,
      subject: step.subject,
      body: `${step.body}${footer}`,
      inApp: null,
    });
    const next = row.steps[row.stepIndex + 1];
    await tx.query(
      `UPDATE ats_nurture_enrollments SET step_index = step_index + 1, last_sent_at = now(),
              status = CASE WHEN $2::boolean THEN 'active' ELSE 'completed' END,
              next_send_at = CASE WHEN $2::boolean THEN now() + make_interval(days => $3::int) ELSE NULL END
        WHERE id = $1`,
      [enrollmentId, Boolean(next), next?.delayDays ?? 0],
    );
    return 'sent';
  }

  /** Daily: smart pools pick up people who now match their criteria. */
  async refreshSmartPools(): Promise<{ added: number }> {
    const pools = await this.sql.read((tx) =>
      tx.query<{ id: string; workspaceId: string; criteria: SmartCriteria }>(
        `SELECT id, workspace_id AS "workspaceId", smart_criteria AS criteria FROM ats_talent_pools WHERE deleted_at IS NULL AND smart_criteria IS NOT NULL`,
      ),
    );
    let added = 0;
    for (const pool of pools) {
      added += await this.sql.run((tx) => this.applyCriteria(tx, pool.workspaceId, pool.id, pool.criteria));
    }
    return { added };
  }
}
