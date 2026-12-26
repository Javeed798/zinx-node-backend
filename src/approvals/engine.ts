import { randomUUID } from 'node:crypto';

import type { Logger } from '../common/logger.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';

export type ConditionOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin' | 'exists' | 'truthy';

export type ApprovalCondition = { field: string; op: ConditionOp; value?: unknown };

export type ApproverSpec =
  | { type: 'manager' }
  | { type: 'skip_manager' }
  | { type: 'workspace_admin' }
  | { type: 'user'; value: string }
  | { type: 'role'; value: string }
  | { type: 'permission'; value: string; level?: number };

export type ApprovalStepSpec = {
  name: string;
  mode?: 'any' | 'all';
  approvers: ApproverSpec[];
  slaHours?: number | null;
  escalateTo?: ApproverSpec[] | null;
  when?: ApprovalCondition[];
};

export type ApprovalPolicyDefault = {
  name: string;
  description?: string;
  priority: number;
  conditions: ApprovalCondition[];
  steps: ApprovalStepSpec[];
};

export type ApprovalOutcome = 'approved' | 'rejected' | 'returned' | 'cancelled';

export type ApprovalRequestRow = {
  id: string;
  organizationId: string;
  workspaceId: string;
  entityType: string;
  entityId: string;
  entityRef: string | null;
  title: string;
  amount: number | null;
  currency: string | null;
  context: Record<string, unknown>;
  status: string;
  currentStep: number;
  revision: number;
  actionUrl: string | null;
  requestedBy: string;
};

export type ApprovalHandler = (
  tx: SqlExecutor,
  request: ApprovalRequestRow,
  outcome: ApprovalOutcome,
  actorId: string | null,
  comment: string | null,
) => Promise<void>;

export type ApprovalRegistration = {
  label: string;
  /** Permission slug whose UPDATE level lets a user manage this entity type's policies. */
  manageSlug: string;
  handler: ApprovalHandler;
  defaults: readonly ApprovalPolicyDefault[];
};

export type SubmitApprovalInput = {
  organizationId: string;
  workspaceId: string;
  entityType: string;
  entityId: string;
  entityRef: string | null;
  title: string;
  amount: number | null;
  currency: string | null;
  context: Record<string, unknown>;
  requestedBy: string;
  requesterEmployeeId: string | null;
  actionUrl: string | null;
};

export type SubmitResult = { requestId: string; status: 'pending' | 'approved' };

type PolicyRow = {
  id: string;
  name: string;
  conditions: ApprovalCondition[];
  steps: ApprovalStepSpec[];
};

type StepRow = {
  id: string;
  requestId: string;
  position: number;
  name: string;
  mode: 'any' | 'all';
  status: string;
  escalateTo: ApproverSpec[] | null;
};

const REQUEST_SELECT = `
  SELECT r.id, r.organization_id AS "organizationId", r.workspace_id AS "workspaceId",
         r.entity_type AS "entityType", r.entity_id AS "entityId", r.entity_ref AS "entityRef",
         r.title, r.amount::float AS amount, r.currency, r.context, r.status,
         r.current_step AS "currentStep", r.revision, r.action_url AS "actionUrl", r.requested_by AS "requestedBy"
    FROM core_approval_requests r`;

function readPath(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source;
  for (const part of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function compare(actual: unknown, op: ConditionOp, expected: unknown): boolean {
  switch (op) {
    case 'exists':
      return actual !== undefined && actual !== null && actual !== '';
    case 'truthy':
      return Boolean(actual);
    case 'eq':
      return String(actual) === String(expected);
    case 'neq':
      return String(actual) !== String(expected);
    case 'in':
      return Array.isArray(expected) && expected.map(String).includes(String(actual));
    case 'nin':
      return Array.isArray(expected) && !expected.map(String).includes(String(actual));
    default: {
      const a = Number(actual);
      const b = Number(expected);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (op === 'gt') return a > b;
      if (op === 'gte') return a >= b;
      if (op === 'lt') return a < b;
      return a <= b;
    }
  }
}

export function conditionsMatch(conditions: readonly ApprovalCondition[] | undefined, context: Record<string, unknown>): boolean {
  if (!conditions || conditions.length === 0) return true;
  return conditions.every((condition) => compare(readPath(context, condition.field), condition.op, condition.value));
}

/**
 * One approval engine for the whole platform. Domains register an entity type
 * with a final-outcome handler and default policies; the engine picks the first
 * matching policy (by priority), materialises its steps, resolves approvers when
 * each step activates (honouring delegations), records every action immutably
 * and calls the domain handler inside the same transaction as the decision.
 */
export class ApprovalEngine {
  private readonly registry = new Map<string, ApprovalRegistration>();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly notifier: PeopleNotifier,
    private readonly logger: Logger,
  ) {}

  register(entityType: string, registration: ApprovalRegistration): void {
    this.registry.set(entityType, registration);
  }

  registrations(): { entityType: string; label: string; manageSlug: string }[] {
    return [...this.registry.entries()].map(([entityType, r]) => ({ entityType, label: r.label, manageSlug: r.manageSlug }));
  }

  registration(entityType: string): ApprovalRegistration {
    const found = this.registry.get(entityType);
    if (!found) throw new ValidationError({ entityType: `Unknown approval type ${entityType}` });
    return found;
  }

  // --- Submit -----------------------------------------------------------------

  async submit(tx: SqlExecutor, input: SubmitApprovalInput): Promise<SubmitResult> {
    const registration = this.registration(input.entityType);
    const open = await tx.query<{ id: string }>(
      `SELECT id FROM core_approval_requests WHERE entity_type = $1 AND entity_id = $2 AND status = 'pending' FOR UPDATE`,
      [input.entityType, input.entityId],
    );
    if (open.length > 0) throw new ConflictError('APPROVAL_PENDING', 'This record already has a pending approval');

    const revisionRows = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM core_approval_requests WHERE entity_type = $1 AND entity_id = $2`,
      [input.entityType, input.entityId],
    );
    const revision = (revisionRows[0]?.n ?? 0) + 1;
    const context: Record<string, unknown> = { ...input.context, amount: input.amount ?? 0, revision };

    await this.ensureDefaults(tx, input.organizationId, input.workspaceId, input.entityType, registration);
    const policy = await this.selectPolicy(tx, input.workspaceId, input.entityType, context);
    const steps = (policy?.steps ?? []).filter((step) => conditionsMatch(step.when, context));

    const requestId = randomUUID();
    await tx.query(
      `INSERT INTO core_approval_requests
         (id, organization_id, workspace_id, entity_type, entity_id, entity_ref, title, amount, currency, context,
          policy_id, policy_name, status, current_step, revision, action_url, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',0,$13,$14,$15)`,
      [
        requestId, input.organizationId, input.workspaceId, input.entityType, input.entityId, input.entityRef,
        input.title, input.amount, input.currency, JSON.stringify({ ...context, requesterEmployeeId: input.requesterEmployeeId }),
        policy?.id ?? null, policy?.name ?? null, revision, input.actionUrl, input.requestedBy,
      ],
    );
    await this.action(tx, requestId, null, input.requestedBy, revision > 1 ? 'resubmitted' : 'submitted', null, {
      policy: policy?.name ?? null,
    });

    if (steps.length === 0) {
      await this.finalize(tx, requestId, 'approved', null, 'No approval required by policy');
      await this.action(tx, requestId, null, null, 'auto_approved', 'No approval steps matched', {});
      return { requestId, status: 'approved' };
    }

    for (const [index, step] of steps.entries()) {
      await tx.query(
        `INSERT INTO core_approval_steps (id, request_id, position, name, mode, status, sla_hours, escalate_to)
         VALUES ($1,$2,$3,$4,$5,'waiting',$6,$7)`,
        [
          randomUUID(), requestId, index + 1, step.name, step.mode ?? 'any', step.slaHours ?? null,
          step.escalateTo ? JSON.stringify(step.escalateTo) : null,
        ],
      );
    }
    const stepSpecs = new Map(steps.map((step, index) => [index + 1, step]));
    const status = await this.advance(tx, requestId, stepSpecs);
    return { requestId, status: status === 'approved' ? 'approved' : 'pending' };
  }

  /** Activates the next waiting step, or approves the request when none remain. */
  private async advance(tx: SqlExecutor, requestId: string, specs?: Map<number, ApprovalStepSpec>): Promise<string> {
    const request = await this.requireRequest(tx, requestId, true);
    for (;;) {
      const next = await tx.query<StepRow>(
        `SELECT id, request_id AS "requestId", position, name, mode, status, escalate_to AS "escalateTo"
           FROM core_approval_steps WHERE request_id = $1 AND status = 'waiting' ORDER BY position LIMIT 1`,
        [requestId],
      );
      const step = next[0];
      if (!step) {
        await this.finalize(tx, requestId, 'approved', null, null);
        return 'approved';
      }
      const spec = specs?.get(step.position) ?? (await this.specFor(tx, request, step.position));
      const approvers = await this.resolveApprovers(tx, request, spec?.approvers ?? [{ type: 'workspace_admin' }]);
      await tx.query(
        `UPDATE core_approval_steps
            SET status = 'pending', activated_at = now(),
                due_at = CASE WHEN sla_hours IS NULL THEN NULL ELSE now() + make_interval(hours => sla_hours) END
          WHERE id = $1`,
        [step.id],
      );
      await tx.query(`UPDATE core_approval_requests SET current_step = $2, updated_at = now() WHERE id = $1`, [requestId, step.position]);
      for (const approver of approvers) {
        await tx.query(
          `INSERT INTO core_approval_step_approvers (id, step_id, request_id, user_id, delegated_from, source)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (step_id, user_id) DO NOTHING`,
          [randomUUID(), step.id, requestId, approver.userId, approver.delegatedFrom, approver.source],
        );
      }
      await this.action(tx, requestId, step.id, null, 'step_activated', null, {
        step: step.name,
        approvers: approvers.map((a) => a.userId),
      });
      await this.notifier.notifyMany(
        tx,
        approvers.map((a) => a.userId),
        {
          workspaceId: request.workspaceId,
          kind: 'approval.requested',
          title: `Approval needed: ${request.title}`,
          body: `${step.name}${request.entityRef ? ` · ${request.entityRef}` : ''}${request.amount ? ` · ${request.currency ?? ''} ${request.amount.toFixed(2)}` : ''}`,
          actionUrl: request.actionUrl,
          metadata: { approvalRequestId: requestId, entityType: request.entityType, entityId: request.entityId },
          actorId: request.requestedBy,
        },
      );
      return 'pending';
    }
  }

  private async specFor(tx: SqlExecutor, request: ApprovalRequestRow, position: number): Promise<ApprovalStepSpec | null> {
    const rows = await tx.query<{ steps: ApprovalStepSpec[] | null }>(
      `SELECT p.steps FROM core_approval_requests r JOIN core_approval_policies p ON p.id = r.policy_id WHERE r.id = $1`,
      [request.id],
    );
    const steps = (rows[0]?.steps ?? []).filter((step) => conditionsMatch(step.when, request.context));
    return steps[position - 1] ?? null;
  }

  // --- Decide -----------------------------------------------------------------

  async decide(
    tx: SqlExecutor,
    actorId: string,
    actorIsAdmin: boolean,
    requestId: string,
    decision: 'approve' | 'reject' | 'return',
    comment: string | null,
  ): Promise<ApprovalRequestRow> {
    const request = await this.requireRequest(tx, requestId, true);
    if (request.status !== 'pending') throw new ConflictError('APPROVAL_CLOSED', `This approval is already ${request.status}`);
    if ((decision === 'reject' || decision === 'return') && !comment?.trim()) {
      throw new ValidationError({ comment: 'A reason is required' });
    }
    const steps = await tx.query<StepRow>(
      `SELECT id, request_id AS "requestId", position, name, mode, status, escalate_to AS "escalateTo"
         FROM core_approval_steps WHERE request_id = $1 AND status = 'pending' FOR UPDATE`,
      [requestId],
    );
    const step = steps[0];
    if (!step) throw new ConflictError('APPROVAL_NO_STEP', 'No step is waiting for a decision');

    const mine = await tx.query<{ id: string }>(
      `SELECT id FROM core_approval_step_approvers WHERE step_id = $1 AND user_id = $2 AND status = 'pending'`,
      [step.id, actorId],
    );
    let approverRowId = mine[0]?.id ?? null;
    if (approverRowId === null) {
      if (!actorIsAdmin) throw new AuthorizationError('NOT_APPROVER', 'You are not an approver for this step');
      approverRowId = randomUUID();
      await tx.query(
        `INSERT INTO core_approval_step_approvers (id, step_id, request_id, user_id, source)
         VALUES ($1,$2,$3,$4,'override') ON CONFLICT (step_id, user_id) DO UPDATE SET status = 'pending'`,
        [approverRowId, step.id, requestId, actorId],
      );
      const again = await tx.query<{ id: string }>(
        `SELECT id FROM core_approval_step_approvers WHERE step_id = $1 AND user_id = $2`,
        [step.id, actorId],
      );
      approverRowId = again[0]!.id;
    }

    const approverStatus = decision === 'approve' ? 'approved' : 'rejected';
    await tx.query(
      `UPDATE core_approval_step_approvers SET status = $2, decided_at = now(), comment = $3 WHERE id = $1`,
      [approverRowId, approverStatus, comment],
    );
    await this.action(tx, requestId, step.id, actorId, decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'returned', comment, {
      step: step.name,
    });

    if (decision !== 'approve') {
      await tx.query(`UPDATE core_approval_steps SET status = 'rejected', completed_at = now() WHERE id = $1`, [step.id]);
      await this.supersedeOthers(tx, step.id);
      await this.closeRemaining(tx, requestId);
      const outcome: ApprovalOutcome = decision === 'reject' ? 'rejected' : 'returned';
      await this.finalize(tx, requestId, outcome, actorId, comment);
      return this.requireRequest(tx, requestId, false);
    }

    let stepDone = step.mode === 'any';
    if (step.mode === 'all') {
      const pending = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM core_approval_step_approvers WHERE step_id = $1 AND status = 'pending'`,
        [step.id],
      );
      stepDone = (pending[0]?.n ?? 0) === 0;
    }
    if (stepDone) {
      await tx.query(`UPDATE core_approval_steps SET status = 'approved', completed_at = now() WHERE id = $1`, [step.id]);
      await this.supersedeOthers(tx, step.id);
      await this.advance(tx, requestId);
    }
    return this.requireRequest(tx, requestId, false);
  }

  async delegate(tx: SqlExecutor, actorId: string, requestId: string, toUserId: string, comment: string | null): Promise<void> {
    const request = await this.requireRequest(tx, requestId, true);
    if (request.status !== 'pending') throw new ConflictError('APPROVAL_CLOSED', `This approval is already ${request.status}`);
    if (toUserId === actorId) throw new ValidationError({ userId: 'Choose someone else' });
    if (!(await this.isMember(tx, request.workspaceId, toUserId))) throw new ValidationError({ userId: 'That person is not in this workspace' });
    const rows = await tx.query<{ id: string; stepId: string }>(
      `SELECT a.id, a.step_id AS "stepId" FROM core_approval_step_approvers a
         JOIN core_approval_steps s ON s.id = a.step_id AND s.status = 'pending'
        WHERE a.request_id = $1 AND a.user_id = $2 AND a.status = 'pending'`,
      [requestId, actorId],
    );
    const mine = rows[0];
    if (!mine) throw new AuthorizationError('NOT_APPROVER', 'You are not an approver for this step');
    await tx.query(`UPDATE core_approval_step_approvers SET status = 'delegated', decided_at = now(), comment = $2 WHERE id = $1`, [mine.id, comment]);
    await tx.query(
      `INSERT INTO core_approval_step_approvers (id, step_id, request_id, user_id, delegated_from, source)
       VALUES ($1,$2,$3,$4,$5,'delegation') ON CONFLICT (step_id, user_id) DO UPDATE SET status = 'pending', delegated_from = EXCLUDED.delegated_from`,
      [randomUUID(), mine.stepId, requestId, toUserId, actorId],
    );
    await this.action(tx, requestId, mine.stepId, actorId, 'delegated', comment, { to: toUserId });
    await this.notifier.notify(tx, {
      userId: toUserId,
      workspaceId: request.workspaceId,
      kind: 'approval.delegated',
      title: `Approval delegated to you: ${request.title}`,
      body: comment ?? '',
      actionUrl: request.actionUrl,
      metadata: { approvalRequestId: requestId },
      actorId,
    });
  }

  async comment(tx: SqlExecutor, actorId: string, requestId: string, comment: string): Promise<void> {
    await this.requireRequest(tx, requestId, false);
    await this.action(tx, requestId, null, actorId, 'commented', comment, {});
  }

  /** The requester (or the owning domain) withdraws the record; no handler call for the caller's own cancel. */
  async cancelFor(tx: SqlExecutor, entityType: string, entityId: string, actorId: string | null, reason: string | null): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM core_approval_requests WHERE entity_type = $1 AND entity_id = $2 AND status = 'pending' FOR UPDATE`,
      [entityType, entityId],
    );
    const row = rows[0];
    if (!row) return false;
    await this.closeRemaining(tx, row.id);
    await tx.query(
      `UPDATE core_approval_requests SET status = 'cancelled', decided_at = now(), decided_by = $2, updated_at = now() WHERE id = $1`,
      [row.id, actorId],
    );
    await this.action(tx, row.id, null, actorId, 'cancelled', reason, {});
    return true;
  }

  // --- Escalation -------------------------------------------------------------

  async escalateOverdue(): Promise<number> {
    return this.sql.run(async (tx) => {
      const due = await tx.query<StepRow & { workspaceId: string }>(
        `SELECT s.id, s.request_id AS "requestId", s.position, s.name, s.mode, s.status, s.escalate_to AS "escalateTo",
                r.workspace_id AS "workspaceId"
           FROM core_approval_steps s JOIN core_approval_requests r ON r.id = s.request_id
          WHERE s.status = 'pending' AND s.escalated_at IS NULL AND s.due_at IS NOT NULL AND s.due_at < now()
            AND r.status = 'pending'
          ORDER BY s.due_at LIMIT 100
          FOR UPDATE OF s SKIP LOCKED`,
      );
      for (const step of due) {
        const request = await this.requireRequest(tx, step.requestId, false);
        const specs: ApproverSpec[] = step.escalateTo && step.escalateTo.length > 0 ? step.escalateTo : [{ type: 'skip_manager' }, { type: 'workspace_admin' }];
        const extra = await this.resolveApprovers(tx, request, specs);
        for (const approver of extra) {
          await tx.query(
            `INSERT INTO core_approval_step_approvers (id, step_id, request_id, user_id, source)
             VALUES ($1,$2,$3,$4,'escalation') ON CONFLICT (step_id, user_id) DO NOTHING`,
            [randomUUID(), step.id, step.requestId, approver.userId],
          );
        }
        await tx.query(`UPDATE core_approval_steps SET escalated_at = now() WHERE id = $1`, [step.id]);
        await this.action(tx, step.requestId, step.id, null, 'escalated', 'Approval deadline passed', {
          to: extra.map((a) => a.userId),
        });
        const pendingApprovers = await tx.query<{ userId: string }>(
          `SELECT user_id AS "userId" FROM core_approval_step_approvers WHERE step_id = $1 AND status = 'pending'`,
          [step.id],
        );
        await this.notifier.notifyMany(tx, pendingApprovers.map((a) => a.userId), {
          workspaceId: request.workspaceId,
          kind: 'approval.escalated',
          title: `Overdue approval: ${request.title}`,
          body: `${step.name} has passed its deadline.`,
          actionUrl: request.actionUrl,
          metadata: { approvalRequestId: request.id },
        });
      }
      if (due.length > 0) this.logger.info({ count: due.length }, 'approval steps escalated');
      return due.length;
    });
  }

  // --- Queries ----------------------------------------------------------------

  async inbox(tx: SqlExecutor, workspaceId: string, userId: string, status: 'pending' | 'decided' | 'mine', limit: number, offset: number, entityPrefix: string | null = null) {
    const where =
      status === 'pending'
        ? `r.status = 'pending' AND EXISTS (SELECT 1 FROM core_approval_step_approvers a JOIN core_approval_steps s ON s.id = a.step_id
             WHERE a.request_id = r.id AND a.user_id = $2 AND a.status = 'pending' AND s.status = 'pending')`
        : status === 'decided'
          ? `EXISTS (SELECT 1 FROM core_approval_step_approvers a WHERE a.request_id = r.id AND a.user_id = $2 AND a.status IN ('approved','rejected','delegated'))`
          : `r.requested_by = $2`;
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT r.id, r.entity_type AS "entityType", r.entity_id AS "entityId", r.entity_ref AS "entityRef", r.title,
              r.amount::float AS amount, r.currency, r.status, r.current_step AS "currentStep", r.action_url AS "actionUrl",
              r.requested_at AS "requestedAt", r.decided_at AS "decidedAt", r.policy_name AS "policyName",
              trim(concat_ws(' ', u.first_name, u.last_name)) AS "requestedByName",
              (SELECT s.name FROM core_approval_steps s WHERE s.request_id = r.id AND s.position = r.current_step) AS "stepName",
              (SELECT s.due_at FROM core_approval_steps s WHERE s.request_id = r.id AND s.position = r.current_step) AS "dueAt",
              count(*) OVER()::int AS "totalCount"
         FROM core_approval_requests r JOIN core_users u ON u.id = r.requested_by
        WHERE r.workspace_id = $1 AND ${where} AND ($5::text IS NULL OR left(r.entity_type, length($5)) = $5)
        ORDER BY r.requested_at DESC LIMIT $3 OFFSET $4`,
      [workspaceId, userId, limit, offset, entityPrefix],
    );
    const total = Number(rows[0]?.totalCount ?? 0);
    return { items: rows.map(({ totalCount: _t, ...rest }) => rest), total };
  }

  async detail(tx: SqlExecutor, requestId: string, viewerId: string) {
    const request = await this.requireRequest(tx, requestId, false);
    const steps = await tx.query<Record<string, unknown>>(
      `SELECT s.id, s.position, s.name, s.mode, s.status, s.due_at AS "dueAt", s.activated_at AS "activatedAt",
              s.completed_at AS "completedAt", s.escalated_at AS "escalatedAt",
              coalesce(json_agg(json_build_object(
                'userId', a.user_id, 'name', trim(concat_ws(' ', u.first_name, u.last_name)), 'status', a.status,
                'source', a.source, 'decidedAt', a.decided_at, 'comment', a.comment, 'delegatedFrom', a.delegated_from
              ) ORDER BY a.created_at) FILTER (WHERE a.id IS NOT NULL), '[]') AS approvers
         FROM core_approval_steps s
         LEFT JOIN core_approval_step_approvers a ON a.step_id = s.id
         LEFT JOIN core_users u ON u.id = a.user_id
        WHERE s.request_id = $1 GROUP BY s.id ORDER BY s.position`,
      [requestId],
    );
    const actions = await tx.query<Record<string, unknown>>(
      `SELECT a.id, a.action, a.comment, a.data, a.created_at AS "createdAt", a.actor_id AS "actorId",
              coalesce(trim(concat_ws(' ', u.first_name, u.last_name)), 'System') AS "actorName"
         FROM core_approval_actions a LEFT JOIN core_users u ON u.id = a.actor_id
        WHERE a.request_id = $1 ORDER BY a.created_at, a.id`,
      [requestId],
    );
    const canDecide = await tx.query<{ ok: boolean }>(
      `SELECT true AS ok FROM core_approval_step_approvers a JOIN core_approval_steps s ON s.id = a.step_id
        WHERE a.request_id = $1 AND a.user_id = $2 AND a.status = 'pending' AND s.status = 'pending' LIMIT 1`,
      [requestId, viewerId],
    );
    return { ...request, steps, actions, canDecide: request.status === 'pending' && canDecide.length > 0 };
  }

  async historyFor(tx: SqlExecutor, entityType: string, entityId: string, viewerId: string) {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM core_approval_requests WHERE entity_type = $1 AND entity_id = $2 ORDER BY requested_at DESC`,
      [entityType, entityId],
    );
    const result = [];
    for (const row of rows) result.push(await this.detail(tx, row.id, viewerId));
    return result;
  }

  // --- Policies ---------------------------------------------------------------

  async ensureDefaults(
    tx: SqlExecutor,
    organizationId: string,
    workspaceId: string,
    entityType: string,
    registration: ApprovalRegistration = this.registration(entityType),
  ): Promise<void> {
    const existing = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM core_approval_policies WHERE workspace_id = $1 AND entity_type = $2`,
      [workspaceId, entityType],
    );
    if ((existing[0]?.n ?? 0) > 0) return;
    for (const policy of registration.defaults) {
      await tx.query(
        `INSERT INTO core_approval_policies
           (id, organization_id, workspace_id, entity_type, name, description, priority, conditions, steps, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)`,
        [
          randomUUID(), organizationId, workspaceId, entityType, policy.name, policy.description ?? null,
          policy.priority, JSON.stringify(policy.conditions), JSON.stringify(policy.steps),
        ],
      );
    }
  }

  private async selectPolicy(tx: SqlExecutor, workspaceId: string, entityType: string, context: Record<string, unknown>) {
    const policies = await tx.query<PolicyRow>(
      `SELECT id, name, conditions, steps FROM core_approval_policies
        WHERE workspace_id = $1 AND entity_type = $2 AND is_active AND deleted_at IS NULL
        ORDER BY priority ASC, created_at ASC`,
      [workspaceId, entityType],
    );
    return policies.find((policy) => conditionsMatch(policy.conditions, context)) ?? null;
  }

  // --- Approver resolution ----------------------------------------------------

  private async resolveApprovers(
    tx: SqlExecutor,
    request: ApprovalRequestRow,
    specs: readonly ApproverSpec[],
  ): Promise<{ userId: string; delegatedFrom: string | null; source: string }[]> {
    const requesterEmployeeId = (request.context.requesterEmployeeId as string | null | undefined) ?? null;
    const found = new Set<string>();
    for (const spec of specs) {
      for (const userId of await this.usersFor(tx, request, spec, requesterEmployeeId)) found.add(userId);
    }
    found.delete(request.requestedBy);
    if (found.size === 0) {
      for (const userId of await this.usersFor(tx, request, { type: 'workspace_admin' }, requesterEmployeeId)) found.add(userId);
      found.delete(request.requestedBy);
    }
    let selfApproval = false;
    if (found.size === 0) {
      found.add(request.requestedBy);
      selfApproval = true;
    }

    const result: { userId: string; delegatedFrom: string | null; source: string }[] = [];
    for (const userId of found) {
      const delegate = await tx.query<{ delegateId: string }>(
        `SELECT delegate_id AS "delegateId" FROM core_approval_delegations
          WHERE workspace_id = $1 AND delegator_id = $2 AND is_active
            AND CURRENT_DATE BETWEEN starts_on AND ends_on AND (entity_type IS NULL OR entity_type = $3)
          ORDER BY created_at DESC LIMIT 1`,
        [request.workspaceId, userId, request.entityType],
      );
      const to = delegate[0]?.delegateId;
      if (to && to !== request.requestedBy) result.push({ userId: to, delegatedFrom: userId, source: 'delegation' });
      else result.push({ userId, delegatedFrom: null, source: selfApproval ? 'self_fallback' : 'policy' });
    }
    return result;
  }

  private async usersFor(tx: SqlExecutor, request: ApprovalRequestRow, spec: ApproverSpec, requesterEmployeeId: string | null): Promise<string[]> {
    const ws = request.workspaceId;
    switch (spec.type) {
      case 'manager':
      case 'skip_manager': {
        if (!requesterEmployeeId) return [];
        const rows = await tx.query<{ userId: string | null }>(
          spec.type === 'manager'
            ? `SELECT m.user_id AS "userId" FROM peo_employees e JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL
                WHERE e.id = $1 AND e.workspace_id = $2`
            : `SELECT g.user_id AS "userId" FROM peo_employees e
                 JOIN peo_employees m ON m.id = e.manager_id AND m.deleted_at IS NULL
                 JOIN peo_employees g ON g.id = m.manager_id AND g.deleted_at IS NULL
                WHERE e.id = $1 AND e.workspace_id = $2`,
          [requesterEmployeeId, ws],
        );
        return rows.map((r) => r.userId).filter((id): id is string => id !== null);
      }
      case 'user':
        return (await this.isMember(tx, ws, spec.value)) ? [spec.value] : [];
      case 'role': {
        const rows = await tx.query<{ userId: string }>(
          `SELECT DISTINCT ur.user_id AS "userId" FROM core_user_roles ur
             JOIN core_roles r ON r.id = ur.role_id AND r.deleted_at IS NULL AND (r.organization_id IS NULL OR r.organization_id = $3)
             JOIN core_members m ON m.user_id = ur.user_id AND m.workspace_id = $1 AND m.deleted_at IS NULL
            WHERE r.slug = $2`,
          [ws, spec.value, request.organizationId],
        );
        return rows.map((r) => r.userId);
      }
      case 'permission': {
        const level = spec.level ?? 500;
        const rows = await tx.query<{ userId: string }>(
          `SELECT DISTINCT m.user_id AS "userId" FROM core_members m
             JOIN core_nav_nodes n ON n.slug = $2 AND n.deleted_at IS NULL
            WHERE m.workspace_id = $1 AND m.deleted_at IS NULL AND (
              EXISTS (SELECT 1 FROM core_user_roles ur JOIN core_role_nav_grants g ON g.role_id = ur.role_id JOIN core_roles rl ON rl.id = g.role_id AND rl.deleted_at IS NULL
                       WHERE ur.user_id = m.user_id AND g.nav_node_id = n.id AND g.level >= $3)
              OR EXISTS (SELECT 1 FROM core_user_nav_grants g WHERE g.user_id = m.user_id AND g.nav_node_id = n.id AND g.level >= $3))`,
          [ws, spec.value, level],
        );
        return rows.map((r) => r.userId);
      }
      case 'workspace_admin': {
        const rows = await tx.query<{ userId: string }>(
          `SELECT DISTINCT m.user_id AS "userId" FROM core_members m
            WHERE m.workspace_id = $1 AND m.deleted_at IS NULL AND (
              m.role = 'admin' OR EXISTS (SELECT 1 FROM core_user_roles ur JOIN core_roles r ON r.id = ur.role_id
                                            WHERE ur.user_id = m.user_id AND r.slug IN ('owner','admin') AND r.is_system AND r.deleted_at IS NULL))`,
          [ws],
        );
        return rows.map((r) => r.userId);
      }
      default:
        return [];
    }
  }

  // --- Internals ----------------------------------------------------------------

  private async finalize(tx: SqlExecutor, requestId: string, outcome: ApprovalOutcome, actorId: string | null, comment: string | null) {
    await tx.query(
      `UPDATE core_approval_requests SET status = $2, decided_at = now(), decided_by = $3, updated_at = now() WHERE id = $1`,
      [requestId, outcome, actorId],
    );
    const request = await this.requireRequest(tx, requestId, false);
    await this.registration(request.entityType).handler(tx, request, outcome, actorId, comment);
    if (outcome !== 'cancelled') {
      await this.notifier.notify(tx, {
        userId: request.requestedBy,
        workspaceId: request.workspaceId,
        kind: `approval.${outcome}`,
        title: `${request.title} was ${outcome === 'returned' ? 'sent back for changes' : outcome}`,
        body: comment ?? '',
        actionUrl: request.actionUrl,
        metadata: { approvalRequestId: requestId, entityType: request.entityType, entityId: request.entityId },
        actorId,
      });
    }
  }

  private async supersedeOthers(tx: SqlExecutor, stepId: string) {
    await tx.query(
      `UPDATE core_approval_step_approvers SET status = 'superseded' WHERE step_id = $1 AND status = 'pending'`,
      [stepId],
    );
  }

  private async closeRemaining(tx: SqlExecutor, requestId: string) {
    await tx.query(
      `UPDATE core_approval_steps SET status = 'cancelled', completed_at = now() WHERE request_id = $1 AND status IN ('waiting','pending')`,
      [requestId],
    );
    await tx.query(
      `UPDATE core_approval_step_approvers SET status = 'superseded' WHERE request_id = $1 AND status = 'pending'`,
      [requestId],
    );
  }

  private async action(
    tx: SqlExecutor,
    requestId: string,
    stepId: string | null,
    actorId: string | null,
    action: string,
    comment: string | null,
    data: Record<string, unknown>,
  ) {
    await tx.query(
      `INSERT INTO core_approval_actions (id, request_id, step_id, actor_id, action, comment, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), requestId, stepId, actorId, action, comment, JSON.stringify(data)],
    );
  }

  async isMember(tx: SqlExecutor, workspaceId: string, userId: string): Promise<boolean> {
    const rows = await tx.query<{ ok: boolean }>(
      `SELECT true AS ok FROM core_members WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL LIMIT 1`,
      [workspaceId, userId],
    );
    return rows.length > 0;
  }

  async requireRequest(tx: SqlExecutor, requestId: string, lock: boolean): Promise<ApprovalRequestRow> {
    const rows = await tx.query<ApprovalRequestRow>(
      `${REQUEST_SELECT} WHERE r.id = $1${lock ? ' FOR UPDATE' : ''}`,
      [requestId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Approval', requestId);
    return row;
  }
}
