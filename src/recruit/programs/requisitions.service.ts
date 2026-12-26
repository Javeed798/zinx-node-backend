import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { optionalPage, pageMeta } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleNotifier } from '../../services/people/people-notifier.js';
import type { Actor } from '../../types/actor.js';
import { audit, RECRUIT_SLUGS, userName } from '../common.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import { loadPrograms } from './program-settings.js';
import type { requisitionBody, requisitionDecisionBody, requisitionListQuery, requisitionPatchBody } from './programs.schemas.js';
import { Filters, requireMembers } from './shared.js';

const S = RECRUIT_SLUGS.requisitions;

export type RequisitionStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'on_hold' | 'filled' | 'cancelled';

/** Statuses whose requisition still counts towards the hiring plan. */
const PLANNED: RequisitionStatus[] = ['pending_approval', 'approved', 'on_hold', 'filled'];
/** A job can only be opened against these. */
const LINKABLE: RequisitionStatus[] = ['approved', 'on_hold', 'draft', 'pending_approval'];
const EDITABLE: RequisitionStatus[] = ['draft', 'rejected'];

const SELECT = `
  SELECT r.id, r.code, r.title, r.department, r.location, r.employment_type AS "employmentType", r.headcount, r.reason,
         r.backfill_for AS "backfillFor", r.budget_min::float AS "budgetMin", r.budget_max::float AS "budgetMax", r.currency,
         r.target_start_date::text AS "targetStartDate", r.hiring_manager_id AS "hiringManagerId",
         trim(concat_ws(' ', hm.first_name, hm.last_name)) AS "hiringManagerName",
         r.recruiter_id AS "recruiterId", trim(concat_ws(' ', rc.first_name, rc.last_name)) AS "recruiterName",
         r.justification, r.status, r.created_by AS "createdBy", trim(concat_ws(' ', cb.first_name, cb.last_name)) AS "createdByName",
         r.submitted_at AS "submittedAt", r.approved_at AS "approvedAt", r.closed_at AS "closedAt",
         r.created_at AS "createdAt", r.updated_at AS "updatedAt",
         (SELECT count(*)::int FROM ats_jobs j WHERE j.requisition_id = r.id AND j.deleted_at IS NULL) AS "jobCount",
         (SELECT count(*)::int FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id
           WHERE j.requisition_id = r.id AND a.status = 'hired') AS "hired"
    FROM ats_requisitions r
    LEFT JOIN core_users hm ON hm.id = r.hiring_manager_id
    LEFT JOIN core_users rc ON rc.id = r.recruiter_id
    LEFT JOIN core_users cb ON cb.id = r.created_by`;

export type RequisitionRow = {
  id: string;
  code: string;
  title: string;
  department: string | null;
  headcount: number;
  status: RequisitionStatus;
  createdBy: string | null;
  hiringManagerId: string | null;
  recruiterId: string | null;
  hired: number;
  [key: string]: unknown;
};

type Body = z.infer<typeof requisitionBody>;
type Patch = z.infer<typeof requisitionPatchBody>;

const COLUMNS: [keyof Body, string][] = [
  ['title', 'title'],
  ['department', 'department'],
  ['location', 'location'],
  ['employmentType', 'employment_type'],
  ['headcount', 'headcount'],
  ['reason', 'reason'],
  ['backfillFor', 'backfill_for'],
  ['budgetMin', 'budget_min'],
  ['budgetMax', 'budget_max'],
  ['currency', 'currency'],
  ['targetStartDate', 'target_start_date'],
  ['hiringManagerId', 'hiring_manager_id'],
  ['recruiterId', 'recruiter_id'],
  ['justification', 'justification'],
];

/**
 * Job requisitions: the approved headcount a job is opened against.
 *  - Anyone with WRITE raises requisitions; UPDATE sees and manages every requisition.
 *  - Others see what they raised, own (hiring manager / recruiter) or must approve.
 *  - Approval is sequential: one step is `pending`, later ones `waiting`; a rejection ends the chain.
 *  - "Filled" follows hires on linked jobs, so the plan never drifts from what actually happened.
 */
export class RequisitionsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  private manages(scope: RecruitScope): boolean {
    return this.access.can(scope, S, AccessLevel.UPDATE);
  }

  private visibility(scope: RecruitScope, f: Filters): void {
    if (this.manages(scope)) return;
    f.add(
      `(r.created_by = $? OR r.hiring_manager_id = $? OR r.recruiter_id = $?
        OR EXISTS (SELECT 1 FROM ats_requisition_approvals ap WHERE ap.requisition_id = r.id AND ap.approver_id = $?))`,
      scope.userId,
    );
  }

  async list(actor: Actor, workspaceId: string, query: z.infer<typeof requisitionListQuery>) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const f = new Filters(workspaceId);
      f.raw('r.workspace_id = $1');
      this.visibility(scope, f);
      if (query.status) f.add('r.status = $?', query.status);
      if (query.department) f.add('r.department = $?', query.department);
      if (query.q) f.add(`(r.title ILIKE $? OR r.code ILIKE $?)`, `%${query.q}%`);
      if (query.awaitingMe) {
        f.add(`EXISTS (SELECT 1 FROM ats_requisition_approvals ap WHERE ap.requisition_id = r.id AND ap.approver_id = $? AND ap.status = 'pending')`, actor.userId);
      }
      const paging = optionalPage(query);
      const items = await tx.query<RequisitionRow>(
        `${SELECT} WHERE ${f.sql()} ORDER BY r.created_at DESC, r.id DESC LIMIT ${paging?.limit ?? 500} OFFSET ${paging?.offset ?? 0}`,
        f.params,
      );
      const total = paging ? ((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ats_requisitions r WHERE ${f.sql()}`, f.params))[0]?.n ?? 0) : items.length;
      const [awaiting] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_requisition_approvals ap JOIN ats_requisitions r ON r.id = ap.requisition_id
          WHERE r.workspace_id = $1 AND ap.approver_id = $2 AND ap.status = 'pending'`,
        [workspaceId, actor.userId],
      );
      return { items: items.map(withOpenings), ...pageMeta(paging, total), awaitingMe: awaiting?.n ?? 0, canManage: this.manages(scope), canCreate: this.access.can(scope, S, AccessLevel.WRITE) };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const row = await this.requireVisible(tx, scope, id);
      return this.detail(tx, scope, row);
    });
  }

  private async detail(tx: SqlExecutor, scope: RecruitScope, row: RequisitionRow) {
    const approvals = await tx.query<{ approverId: string; status: string }>(
      `SELECT ap.id, ap.step, ap.approver_id AS "approverId", trim(concat_ws(' ', u.first_name, u.last_name)) AS "approverName",
              ap.status, ap.comment, ap.decided_at AS "decidedAt"
         FROM ats_requisition_approvals ap JOIN core_users u ON u.id = ap.approver_id
        WHERE ap.requisition_id = $1 ORDER BY ap.step`,
      [row.id],
    );
    const jobs = await tx.query(
      `SELECT j.id, j.title, j.status, j.vacancies,
              (SELECT count(*)::int FROM ats_applications a WHERE a.job_id = j.id AND a.status = 'active') AS "activeApplications",
              (SELECT count(*)::int FROM ats_applications a WHERE a.job_id = j.id AND a.status = 'hired') AS hired
         FROM ats_jobs j WHERE j.requisition_id = $1 AND j.deleted_at IS NULL ORDER BY j.created_at`,
      [row.id],
    );
    const mine = approvals.find((a) => a.approverId === scope.userId && a.status === 'pending');
    const owner = row.createdBy === scope.userId || this.manages(scope);
    return {
      ...withOpenings(row),
      approvals,
      jobs,
      can: {
        edit: owner && EDITABLE.includes(row.status),
        submit: owner && EDITABLE.includes(row.status),
        decide: Boolean(mine),
        hold: this.manages(scope) && row.status === 'approved',
        resume: this.manages(scope) && row.status === 'on_hold',
        cancel: owner && !['cancelled', 'filled'].includes(row.status),
        linkJob: this.access.can(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE) && LINKABLE.includes(row.status),
      },
    };
  }

  private async requireVisible(tx: SqlExecutor, scope: RecruitScope, id: string, lock = false): Promise<RequisitionRow> {
    const [row] = await tx.query<RequisitionRow>(`${SELECT} WHERE r.id = $1 AND r.workspace_id = $2${lock ? ' FOR UPDATE OF r' : ''}`, [id, scope.workspaceId]);
    if (!row) throw new NotFoundError('Requisition', id);
    if (this.manages(scope)) return row;
    if ([row.createdBy, row.hiringManagerId, row.recruiterId].includes(scope.userId)) return row;
    const [approver] = await tx.query(`SELECT 1 FROM ats_requisition_approvals WHERE requisition_id = $1 AND approver_id = $2`, [id, scope.userId]);
    if (approver) return row;
    throw new NotFoundError('Requisition', id);
  }

  async create(actor: Actor, workspaceId: string, body: Body) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.access.require(scope, S, AccessLevel.WRITE, 'You cannot raise requisitions');
      validateBudget(body);
      await requireMembers(tx, workspaceId, [body.hiringManagerId, body.recruiterId].filter((v): v is string => Boolean(v)), 'hiringManagerId');
      const id = randomUUID();
      const code = await nextCode(tx, workspaceId);
      const cols = ['id', 'workspace_id', 'code', 'created_by'];
      const values: unknown[] = [id, workspaceId, code, actor.userId];
      for (const [key, column] of COLUMNS) {
        if (body[key] === undefined) continue;
        cols.push(column);
        values.push(body[key]);
      }
      await tx.query(`INSERT INTO ats_requisitions (${cols.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})`, values);
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'requisition', entityId: id, action: 'created', data: { code } });
      return this.detail(tx, scope, await this.requireVisible(tx, scope, id));
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: Patch) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const row = await this.requireVisible(tx, scope, id, true);
      this.requireOwner(scope, row);
      if (!EDITABLE.includes(row.status)) throw new ConflictError('REQUISITION_LOCKED', 'Only draft or rejected requisitions can be edited');
      validateBudget({ budgetMin: body.budgetMin ?? (row.budgetMin as number | null), budgetMax: body.budgetMax ?? (row.budgetMax as number | null) });
      await requireMembers(tx, workspaceId, [body.hiringManagerId, body.recruiterId].filter((v): v is string => Boolean(v)), 'hiringManagerId');
      const sets: string[] = [];
      const params: unknown[] = [id];
      for (const [key, column] of COLUMNS) {
        if (body[key] === undefined) continue;
        params.push(body[key]);
        sets.push(`${column} = $${params.length}`);
      }
      if (sets.length) await tx.query(`UPDATE ats_requisitions SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
      return this.detail(tx, scope, await this.requireVisible(tx, scope, id));
    });
  }

  /** Starts (or restarts, after a rejection) the approval chain. No chain configured: approved at once. */
  async submit(actor: Actor, workspaceId: string, id: string, approverIds: string[] | undefined) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const row = await this.requireVisible(tx, scope, id, true);
      this.requireOwner(scope, row);
      if (!EDITABLE.includes(row.status)) throw new ConflictError('INVALID_STATUS', 'This requisition is already submitted');
      const programs = await loadPrograms(tx, workspaceId);
      // The workspace default chain never asks the submitter to approve their own request.
      const chain = approverIds?.length ? [...new Set(approverIds)] : [...new Set(programs.requisitions.approverIds)].filter((u) => u !== actor.userId);
      if (chain.includes(actor.userId) && !scope.privileged) throw new ValidationError({ approverIds: 'You cannot approve your own requisition' });
      await requireMembers(tx, workspaceId, chain, 'approverIds');
      await tx.query(`DELETE FROM ats_requisition_approvals WHERE requisition_id = $1`, [id]);
      const by = { type: 'user' as const, id: actor.userId };
      if (chain.length === 0) {
        await tx.query(`UPDATE ats_requisitions SET status = 'approved', submitted_at = now(), approved_at = now(), updated_at = now() WHERE id = $1`, [id]);
        await audit(tx, { workspaceId, actor: by, entity: 'requisition', entityId: id, action: 'approved', data: { chain: 0 } });
      } else {
        for (const [index, approverId] of chain.entries()) {
          await tx.query(`INSERT INTO ats_requisition_approvals (id, requisition_id, step, approver_id, status) VALUES ($1,$2,$3,$4,$5)`, [
            randomUUID(),
            id,
            index + 1,
            approverId,
            index === 0 ? 'pending' : 'waiting',
          ]);
        }
        await tx.query(`UPDATE ats_requisitions SET status = 'pending_approval', submitted_at = now(), approved_at = NULL, updated_at = now() WHERE id = $1`, [id]);
        await this.askApprover(tx, scope, row, chain[0]!, actor);
        await audit(tx, { workspaceId, actor: by, entity: 'requisition', entityId: id, action: 'submitted', data: { approvers: chain.length } });
      }
      return this.detail(tx, scope, await this.requireVisible(tx, scope, id));
    });
  }

  async decide(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof requisitionDecisionBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const row = await this.requireVisible(tx, scope, id, true);
      if (row.status !== 'pending_approval') throw new ConflictError('INVALID_STATUS', 'This requisition is not awaiting approval');
      const [step] = await tx.query<{ id: string; step: number }>(
        `SELECT id, step FROM ats_requisition_approvals WHERE requisition_id = $1 AND approver_id = $2 AND status = 'pending' FOR UPDATE`,
        [id, actor.userId],
      );
      if (!step) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You are not the current approver for this requisition');
      if (body.decision === 'reject' && !body.comment?.trim()) throw new ValidationError({ comment: 'Say why the requisition is not approved' });
      await tx.query(`UPDATE ats_requisition_approvals SET status = $2, comment = $3, decided_at = now() WHERE id = $1`, [
        step.id,
        body.decision === 'approve' ? 'approved' : 'rejected',
        body.comment ?? null,
      ]);
      const by = { type: 'user' as const, id: actor.userId };
      const url = this.access.pageUrl(scope, `requisitions/${id}`);
      if (body.decision === 'reject') {
        await tx.query(`UPDATE ats_requisition_approvals SET status = 'skipped' WHERE requisition_id = $1 AND status = 'waiting'`, [id]);
        await tx.query(`UPDATE ats_requisitions SET status = 'rejected', updated_at = now() WHERE id = $1`, [id]);
        if (row.createdBy) {
          await this.notifier.notify(tx, {
            userId: row.createdBy,
            workspaceId,
            title: `Requisition ${row.code} was not approved`,
            body: body.comment ?? undefined,
            kind: 'recruit.requisition_rejected',
            actionUrl: url,
            actorId: actor.userId,
          });
        }
        await audit(tx, { workspaceId, actor: by, entity: 'requisition', entityId: id, action: 'rejected', data: { step: step.step } });
      } else {
        const [next] = await tx.query<{ id: string; approverId: string }>(
          `SELECT id, approver_id AS "approverId" FROM ats_requisition_approvals WHERE requisition_id = $1 AND status = 'waiting' ORDER BY step LIMIT 1`,
          [id],
        );
        if (next) {
          await tx.query(`UPDATE ats_requisition_approvals SET status = 'pending' WHERE id = $1`, [next.id]);
          await this.askApprover(tx, scope, row, next.approverId, actor);
        } else {
          await tx.query(`UPDATE ats_requisitions SET status = 'approved', approved_at = now(), updated_at = now() WHERE id = $1`, [id]);
          for (const userId of new Set([row.createdBy, row.recruiterId, row.hiringManagerId].filter((v): v is string => Boolean(v)))) {
            await this.notifier.notify(tx, {
              userId,
              workspaceId,
              title: `Requisition ${row.code} approved: ${row.title}`,
              kind: 'recruit.requisition_approved',
              actionUrl: url,
              actorId: actor.userId,
            });
          }
        }
        await audit(tx, { workspaceId, actor: by, entity: 'requisition', entityId: id, action: 'approval_granted', data: { step: step.step, final: !next } });
      }
      return this.detail(tx, scope, await this.requireVisible(tx, scope, id));
    });
  }

  async setStatus(actor: Actor, workspaceId: string, id: string, action: 'hold' | 'resume' | 'cancel', reason: string | null) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      const row = await this.requireVisible(tx, scope, id, true);
      if (action === 'cancel') {
        this.requireOwner(scope, row);
        if (['cancelled', 'filled'].includes(row.status)) throw new ConflictError('INVALID_STATUS', 'This requisition is already closed');
        await tx.query(`UPDATE ats_requisition_approvals SET status = 'skipped' WHERE requisition_id = $1 AND status IN ('pending','waiting')`, [id]);
        await tx.query(`UPDATE ats_requisitions SET status = 'cancelled', closed_at = now(), updated_at = now() WHERE id = $1`, [id]);
      } else {
        this.access.require(scope, S, AccessLevel.UPDATE, 'Only recruiting managers can put requisitions on hold');
        const from = action === 'hold' ? 'approved' : 'on_hold';
        if (row.status !== from) throw new ConflictError('INVALID_STATUS', action === 'hold' ? 'Only approved requisitions can be put on hold' : 'This requisition is not on hold');
        await tx.query(`UPDATE ats_requisitions SET status = $2, updated_at = now() WHERE id = $1`, [id, action === 'hold' ? 'on_hold' : 'approved']);
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'requisition', entityId: id, action, data: reason ? { reason: reason.slice(0, 500) } : {} });
      return this.detail(tx, scope, await this.requireVisible(tx, scope, id));
    });
  }

  async linkJob(actor: Actor, workspaceId: string, id: string, jobId: string, link: boolean) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.access.require(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE, 'You cannot change jobs');
      const row = await this.requireVisible(tx, scope, id, true);
      const [job] = await tx.query<{ requisitionId: string | null }>(
        `SELECT requisition_id AS "requisitionId" FROM ats_jobs WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [jobId, workspaceId],
      );
      if (!job) throw new NotFoundError('Job', jobId);
      if (link) {
        if (!LINKABLE.includes(row.status)) throw new ConflictError('REQUISITION_CLOSED', 'Jobs can only be opened against an active requisition');
        await tx.query(`UPDATE ats_jobs SET requisition_id = $2, updated_at = now() WHERE id = $1`, [jobId, id]);
      } else if (job.requisitionId === id) {
        await tx.query(`UPDATE ats_jobs SET requisition_id = NULL, updated_at = now() WHERE id = $1`, [jobId]);
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'requisition', entityId: id, action: link ? 'job_linked' : 'job_unlinked', data: { jobId } });
      return this.detail(tx, scope, await this.requireVisible(tx, scope, id));
    });
  }

  /** Headcount plan: requested vs approved vs hired, by department. */
  async plan(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S);
      this.access.require(scope, S, AccessLevel.UPDATE, 'Only recruiting managers can see the hiring plan');
      const rows = await tx.query<{ department: string; requested: number; approved: number; pending: number; hired: number; budget: number | null }>(
        `SELECT COALESCE(r.department, 'Unassigned') AS department,
                sum(r.headcount)::int AS requested,
                sum(r.headcount) FILTER (WHERE r.status IN ('approved','on_hold','filled'))::int AS approved,
                sum(r.headcount) FILTER (WHERE r.status = 'pending_approval')::int AS pending,
                COALESCE(sum(h.hired), 0)::int AS hired,
                sum(r.budget_max * r.headcount) FILTER (WHERE r.status IN ('approved','on_hold','filled'))::float AS budget
           FROM ats_requisitions r
           LEFT JOIN LATERAL (
             SELECT count(*) AS hired FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id WHERE j.requisition_id = r.id AND a.status = 'hired'
           ) h ON true
          WHERE r.workspace_id = $1 AND r.status = ANY($2::text[])
          GROUP BY 1 ORDER BY 2 DESC`,
        [workspaceId, PLANNED],
      );
      const totals = rows.reduce(
        (t, r) => ({ requested: t.requested + r.requested, approved: t.approved + (r.approved ?? 0), pending: t.pending + (r.pending ?? 0), hired: t.hired + r.hired }),
        { requested: 0, approved: 0, pending: 0, hired: 0 },
      );
      return { departments: rows.map((r) => ({ ...r, approved: r.approved ?? 0, pending: r.pending ?? 0, open: Math.max(0, (r.approved ?? 0) - r.hired) })), totals };
    });
  }

  /** Marks requisitions filled once linked jobs hired their headcount (called from the SLA/ops job). */
  async fillTick(): Promise<{ filled: number }> {
    return this.sql.run(async (tx) => {
      const rows = await tx.query(
        `UPDATE ats_requisitions r SET status = 'filled', closed_at = now(), updated_at = now()
          WHERE r.status IN ('approved','on_hold')
            AND (SELECT count(*) FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id WHERE j.requisition_id = r.id AND a.status = 'hired') >= r.headcount
          RETURNING r.id`,
      );
      return { filled: rows.length };
    });
  }

  private requireOwner(scope: RecruitScope, row: RequisitionRow): void {
    if (row.createdBy === scope.userId || this.manages(scope)) return;
    throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the person who raised this requisition can change it');
  }

  private async askApprover(tx: SqlExecutor, scope: RecruitScope, row: RequisitionRow, approverId: string, actor: Actor) {
    await this.notifier.notify(tx, {
      userId: approverId,
      workspaceId: scope.workspaceId,
      title: `Approve requisition ${row.code}: ${row.title}`,
      body: `${await userName(tx, actor.userId)} asks for ${row.headcount} hire${row.headcount === 1 ? '' : 's'}.`,
      kind: 'recruit.requisition_approval',
      actionUrl: this.access.pageUrl(scope, `requisitions/${row.id}`),
      actorId: actor.userId,
    });
  }
}

function withOpenings<T extends RequisitionRow>(row: T) {
  return { ...row, openings: Math.max(0, row.headcount - row.hired) };
}

function validateBudget(body: { budgetMin?: number | null; budgetMax?: number | null }) {
  if (body.budgetMin != null && body.budgetMax != null && body.budgetMin > body.budgetMax) {
    throw new ValidationError({ budgetMax: 'Maximum budget must be at least the minimum' });
  }
}

async function nextCode(tx: SqlExecutor, workspaceId: string): Promise<string> {
  // Serialises code allocation per workspace for the rest of the transaction.
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('ats_requisition_code:' || $1::text))`, [workspaceId]);
  const [row] = await tx.query<{ n: number }>(
    `SELECT COALESCE(max(NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int), 0)::int AS n FROM ats_requisitions WHERE workspace_id = $1`,
    [workspaceId],
  );
  return `REQ-${String((row?.n ?? 0) + 1).padStart(4, '0')}`;
}

/**
 * Guards for jobs: a job can link only to an open requisition of its workspace, and when the
 * workspace requires it, a job can only be published against an approved one.
 */
export async function assertRequisitionLinkable(tx: SqlExecutor, workspaceId: string, requisitionId: string): Promise<void> {
  const [row] = await tx.query<{ status: RequisitionStatus }>(`SELECT status FROM ats_requisitions WHERE id = $1 AND workspace_id = $2`, [requisitionId, workspaceId]);
  if (!row) throw new ValidationError({ requisitionId: 'Choose a requisition from this workspace' });
  if (!LINKABLE.includes(row.status)) throw new ValidationError({ requisitionId: 'This requisition is closed' });
}

export async function assertPublishable(tx: SqlExecutor, workspaceId: string, requisitionId: string | null): Promise<void> {
  const programs = await loadPrograms(tx, workspaceId);
  if (!programs.requisitions.requireApproved) return;
  if (!requisitionId) throw new ConflictError('REQUISITION_REQUIRED', 'Link this job to an approved requisition before publishing');
  const [row] = await tx.query<{ status: RequisitionStatus }>(`SELECT status FROM ats_requisitions WHERE id = $1 AND workspace_id = $2`, [requisitionId, workspaceId]);
  if (row?.status !== 'approved') throw new ConflictError('REQUISITION_NOT_APPROVED', 'The linked requisition must be approved before the job is published');
}
