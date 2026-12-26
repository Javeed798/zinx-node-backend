import { randomUUID } from 'node:crypto';

import type {
  ReassignTaskBody,
  ReviewTaskBody,
  SubmitTaskBody,
  WorkflowKind,
} from '../../dtos/people/workflow.schema.js';
import { validateTaskData } from '../../dtos/people/workflow-task-data.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { DocumentRepository } from '../../repositories/people/document.repository.js';
import { WorkflowRepository } from '../../repositories/people/workflow.repository.js';
import {
  WorkflowTaskRepository,
  type TaskContext,
} from '../../repositories/people/workflow-task.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';
import type { PeopleNotifier } from './people-notifier.js';
import { canActOnTask, canViewWorkflow, detailUrl, mineUrl, redactTask, slugFor } from './workflow-common.js';
import { workflowHooks } from './workflow-hooks.js';
import type { WorkflowProgress } from './workflow-progress.js';
import type { WorkflowService } from './workflow.service.js';

const OPEN_WORKFLOW = ['pending', 'in_progress', 'overdue'];
const WORKABLE = ['pending', 'in_progress', 'rejected'];
const FINISHED = ['verified', 'completed', 'skipped'];

export class WorkflowTaskService {
  private readonly tasks = new WorkflowTaskRepository();
  private readonly workflows = new WorkflowRepository();
  private readonly documents = new DocumentRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
    private readonly notifier: PeopleNotifier,
    private readonly progress: WorkflowProgress,
    private readonly workflowService: WorkflowService,
  ) {}

  async get(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string) {
    return this.sql.read(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.assertCanView(scope, ctx);
      return this.view(tx, scope, ctx);
    });
  }

  async start(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string) {
    await this.sql.run(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.assertCanAct(scope, ctx);
      this.assertWorkable(ctx);
      if (ctx.status === 'in_progress') return;
      await this.tasks.patch(tx, ctx.id, { status: 'in_progress', startedAt: ctx.startedAt ?? new Date() });
      await this.progress.recompute(tx, workspaceId, kind, ctx.workflowId, actor.userId);
    });
    return this.get(actor, workspaceId, kind, taskId);
  }

  async submit(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string, input: SubmitTaskBody) {
    await this.sql.run(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.assertCanAct(scope, ctx);
      this.assertWorkable(ctx);

      const data = validateTaskData(ctx.taskType, input.data, ctx.formFields);
      if (ctx.taskType === 'document_upload') {
        const files = await this.documents.forTask(tx, ctx.id);
        if (!files.some((file) => file.currentVersion > 0)) {
          throw new ValidationError({ file: 'Upload the document before submitting this task' });
        }
      }

      const now = new Date();
      // HR entering a submission for someone else is its own review; everyone else waits for HR.
      const onBehalf = scope.isHr && scope.selfEmployeeId !== ctx.employeeId;
      const next = !ctx.requiresReview ? 'completed' : onBehalf ? 'verified' : 'submitted';
      if (next !== 'submitted') await workflowHooks.beforeTaskDone(tx, this.hookContext(ctx, actor.userId, 'submit'));
      await this.tasks.patch(tx, ctx.id, {
        status: next,
        data,
        submissionNotes: input.notes ?? null,
        startedAt: ctx.startedAt ?? now,
        submittedAt: now,
        completedAt: next === 'submitted' ? null : now,
        ...(next === 'verified' ? { reviewedBy: actor.userId, reviewedAt: now, reviewerNotes: null } : { reviewerNotes: null }),
      });

      if (next === 'submitted') {
        await this.notifier.notifyMany(tx, await this.notifier.hrRecipients(tx, workspaceId, slugFor(kind)), {
          workspaceId,
          kind: `${kind}.task_submitted`,
          title: 'Task awaiting review',
          body: `${ctx.employeeName} submitted "${ctx.name}" for review.`,
          actionUrl: detailUrl(ctx.organizationId, workspaceId, kind, ctx.workflowId),
          metadata: { workflowId: ctx.workflowId, taskId: ctx.id },
          actorId: actor.userId,
        });
      }
      await this.afterChange(tx, ctx, kind, actor.userId);
    });
    return this.get(actor, workspaceId, kind, taskId);
  }

  async review(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string, input: ReviewTaskBody) {
    await this.sql.run(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.access.requireHr(scope, 'Only HR can review tasks');
      if (ctx.status !== 'submitted') {
        throw new ConflictError('TASK_NOT_SUBMITTED', `Task is ${ctx.status.replace('_', ' ')}; only submitted tasks can be reviewed`);
      }
      const now = new Date();
      const approved = input.action === 'approve';
      const status = approved ? 'verified' : input.action === 'reject' ? 'rejected' : 'in_progress';
      if (approved) await workflowHooks.beforeTaskDone(tx, this.hookContext(ctx, actor.userId, 'review'));
      await this.tasks.patch(tx, ctx.id, {
        status,
        reviewerNotes: input.notes ?? (approved ? null : input.action === 'reject' ? 'Task rejected' : 'Changes requested'),
        reviewedBy: actor.userId,
        reviewedAt: now,
        completedAt: approved ? now : null,
      });
      const recipient = this.submitterUser(ctx);
      if (recipient) {
        await this.notifier.notify(tx, {
          userId: recipient,
          workspaceId,
          kind: `${kind}.task_${approved ? 'verified' : 'rejected'}`,
          title: approved ? 'Task approved' : input.action === 'reject' ? 'Task rejected' : 'Changes requested',
          body: `"${ctx.name}" was ${approved ? 'approved' : input.action === 'reject' ? 'rejected' : 'sent back for changes'}${input.notes ? `: ${input.notes}` : ''}`,
          actionUrl: mineUrl(ctx.organizationId, workspaceId, kind),
          metadata: { workflowId: ctx.workflowId, taskId: ctx.id },
          actorId: actor.userId,
        });
      }
      await this.afterChange(tx, ctx, kind, actor.userId);
    });
    return this.get(actor, workspaceId, kind, taskId);
  }

  async skip(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string, notes: string | null | undefined) {
    await this.sql.run(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.access.requireHr(scope, 'Only HR can skip tasks');
      this.assertOpenWorkflow(ctx);
      if (FINISHED.includes(ctx.status)) throw new ConflictError('TASK_FINISHED', 'This task is already finished');
      await workflowHooks.beforeTaskDone(tx, this.hookContext(ctx, actor.userId, 'skip'));
      await this.tasks.patch(tx, ctx.id, {
        status: 'skipped',
        reviewerNotes: notes ?? null,
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
      });
      await this.afterChange(tx, ctx, kind, actor.userId);
    });
    return this.get(actor, workspaceId, kind, taskId);
  }

  async reassign(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string, input: ReassignTaskBody) {
    await this.sql.run(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.access.requireHr(scope, 'Only HR can reassign tasks');
      this.assertOpenWorkflow(ctx);
      if (FINISHED.includes(ctx.status) || ctx.status === 'submitted') {
        throw new ConflictError('TASK_FINISHED', 'This task can no longer be reassigned');
      }
      let assigneeUserId: string | null = null;
      if (input.assigneeEmployeeId) {
        const person = await this.workflows.employee(tx, workspaceId, input.assigneeEmployeeId);
        if (person === null) throw new ValidationError({ assigneeEmployeeId: 'Employee not found in this workspace' });
        assigneeUserId = person.userId;
      }
      await this.tasks.patch(tx, ctx.id, {
        assigneeEmployeeId: input.assigneeEmployeeId === undefined && input.assigneeRole ? null : input.assigneeEmployeeId,
        assigneeRole: input.assigneeRole,
        dueDate: input.dueDate,
      });
      if (assigneeUserId) {
        await this.notifier.notify(tx, {
          userId: assigneeUserId,
          workspaceId,
          kind: `${kind}.task_assigned`,
          title: 'A task was assigned to you',
          body: `"${ctx.name}" in ${ctx.employeeName}'s ${kind}.`,
          actionUrl: detailUrl(ctx.organizationId, workspaceId, kind, ctx.workflowId),
          metadata: { workflowId: ctx.workflowId, taskId: ctx.id },
          actorId: actor.userId,
        });
      }
    });
    return this.get(actor, workspaceId, kind, taskId);
  }

  async comment(actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string, body: string) {
    return this.sql.run(async (tx) => {
      const { scope, ctx } = await this.context(tx, actor, workspaceId, kind, taskId);
      this.assertCanView(scope, ctx);
      await this.tasks.addComment(tx, { id: randomUUID(), taskId, authorId: actor.userId, body });
      const recipients = [ctx.employeeUserId, ctx.managerUserId, ctx.assigneeUserId].filter(
        (user): user is string => user !== null,
      );
      const hr = scope.isHr ? [] : await this.notifier.hrRecipients(tx, workspaceId, slugFor(kind));
      await this.notifier.notifyMany(tx, [...recipients, ...hr], {
        workspaceId,
        kind: `${kind}.task_comment`,
        title: `New comment on "${ctx.name}"`,
        body: body.length > 140 ? `${body.slice(0, 137)}...` : body,
        actionUrl: detailUrl(ctx.organizationId, workspaceId, kind, ctx.workflowId),
        metadata: { workflowId: ctx.workflowId, taskId },
        actorId: actor.userId,
      });
      return { comments: await this.tasks.comments(tx, taskId) };
    });
  }

  // --- internals -----------------------------------------------------------

  private async context(tx: SqlExecutor, actor: Actor, workspaceId: string, kind: WorkflowKind, taskId: string) {
    const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
    const ctx = await this.tasks.findContext(tx, workspaceId, kind, taskId);
    if (ctx === null) throw new NotFoundError('Task', taskId);
    return { scope, ctx };
  }

  private assertCanView(scope: PeopleScope, ctx: TaskContext): void {
    const explicit = scope.selfEmployeeId !== null && scope.selfEmployeeId === ctx.assigneeEmployeeId;
    if (!canViewWorkflow(scope, ctx) && !explicit) throw new NotFoundError('Task', ctx.id);
  }

  private assertCanAct(scope: PeopleScope, ctx: TaskContext): void {
    this.assertCanView(scope, ctx);
    if (!canActOnTask(scope, ctx)) {
      throw new AuthorizationError('TASK_NOT_ASSIGNED', 'This task is not assigned to you');
    }
  }

  private assertOpenWorkflow(ctx: TaskContext): void {
    if (!OPEN_WORKFLOW.includes(ctx.workflowStatus)) {
      throw new ConflictError('WORKFLOW_CLOSED', `This ${ctx.kind} process is ${ctx.workflowStatus}`);
    }
  }

  /**
   * Completes open tasks of one type that another module has just satisfied for this employee
   * (policy acknowledged, course completed, exit interview held, settlement paid). A task linked
   * to a specific record completes only for that record; `includeUnlinked` also completes tasks
   * of the type that carry no link. Runs inside the caller's transaction.
   */
  async completeSatisfied(
    tx: SqlExecutor,
    input: {
      workspaceId: string;
      employeeId: string;
      taskType: string;
      link: { kind: string; id: string } | null;
      includeUnlinked: boolean;
      actorUserId: string;
      note: string;
    },
  ): Promise<number> {
    const rows = await tx.query<{ id: string; kind: WorkflowKind }>(
      `SELECT t.id, w.kind
         FROM peo_workflow_tasks t
         JOIN peo_workflows w ON w.id = t.workflow_id AND w.deleted_at IS NULL
         LEFT JOIN peo_workflow_template_tasks tt ON tt.id = t.template_task_id
        WHERE w.workspace_id = $1 AND w.employee_id = $2
          AND w.status = ANY($3::text[]) AND t.status = ANY($4::text[]) AND t.task_type = $5
          AND (($6::text IS NOT NULL AND coalesce(t.link_kind, tt.link_kind) = $6 AND coalesce(t.link_id, tt.link_id) = $7::uuid)
               OR ($8::boolean AND coalesce(t.link_kind, tt.link_kind) IS NULL))
        ORDER BY t.position`,
      [
        input.workspaceId,
        input.employeeId,
        OPEN_WORKFLOW,
        [...WORKABLE, 'submitted'],
        input.taskType,
        input.link?.kind ?? null,
        input.link?.id ?? null,
        input.includeUnlinked,
      ],
    );
    let completed = 0;
    for (const row of rows) {
      const ctx = await this.tasks.findContext(tx, input.workspaceId, row.kind, row.id);
      if (ctx === null || ctx.blocked) continue;
      await workflowHooks.beforeTaskDone(tx, this.hookContext(ctx, input.actorUserId, 'submit'));
      const now = new Date();
      await this.tasks.patch(tx, ctx.id, {
        status: 'completed',
        submissionNotes: input.note,
        startedAt: ctx.startedAt ?? now,
        submittedAt: now,
        completedAt: now,
      });
      await this.afterChange(tx, ctx, row.kind, input.actorUserId);
      completed += 1;
    }
    return completed;
  }

  private assertWorkable(ctx: TaskContext): void {
    this.assertOpenWorkflow(ctx);
    if (!WORKABLE.includes(ctx.status)) {
      throw new ConflictError('TASK_LOCKED', `This task is ${ctx.status.replace('_', ' ')}`);
    }
    if (ctx.blocked) {
      throw new DomainError('TASK_BLOCKED', `Finish "${ctx.dependsOnName ?? 'the previous task'}" first`);
    }
  }

  private hookContext(ctx: TaskContext, actorUserId: string, via: 'submit' | 'review' | 'skip') {
    return {
      workspaceId: ctx.workspaceId,
      organizationId: ctx.organizationId,
      kind: ctx.kind,
      workflowId: ctx.workflowId,
      employeeId: ctx.employeeId,
      actorUserId,
      taskId: ctx.id,
      taskType: ctx.taskType,
      taskName: ctx.name,
      via,
    };
  }

  private submitterUser(ctx: TaskContext): string | null {
    if (ctx.assigneeUserId) return ctx.assigneeUserId;
    return ctx.assigneeRole === 'manager' ? ctx.managerUserId : ctx.employeeUserId;
  }

  /** Progress, and the "all done" announcement when this change finished the process. */
  private async afterChange(tx: SqlExecutor, ctx: TaskContext, kind: WorkflowKind, actorId: string): Promise<void> {
    const result = await this.progress.recompute(tx, ctx.workspaceId, kind, ctx.workflowId, actorId);
    if (result.justCompleted) {
      await this.workflowService.announceCompleted(tx, ctx, kind, {
        id: ctx.workflowId,
        employeeId: ctx.employeeId,
        employeeName: ctx.employeeName,
        employeeUserId: ctx.employeeUserId,
        templateName: await this.templateName(tx, ctx.workflowId),
      }, actorId);
    }
  }

  private async templateName(tx: SqlExecutor, workflowId: string): Promise<string> {
    const rows = await tx.query<{ name: string }>(`SELECT template_name AS name FROM peo_workflows WHERE id = $1`, [
      workflowId,
    ]);
    return rows[0]?.name ?? 'process';
  }

  private async view(tx: SqlExecutor, scope: PeopleScope, ctx: TaskContext) {
    const [comments, documents] = await Promise.all([this.tasks.comments(tx, ctx.id), this.documents.forTask(tx, ctx.id)]);
    const open = OPEN_WORKFLOW.includes(ctx.workflowStatus);
    const { kind: _k, workflowStatus: _w, organizationId: _o, workspaceId: _s, employeeUserId: _e, managerUserId: _m, ...task } = ctx;
    void [_k, _w, _o, _s, _e, _m];
    return {
      task: {
        ...redactTask(scope, ctx.employeeId, task),
        canAct: open && !ctx.blocked && WORKABLE.includes(ctx.status) && canActOnTask(scope, ctx),
        canReview: scope.isHr && ctx.status === 'submitted',
      },
      workflow: {
        id: ctx.workflowId,
        kind: ctx.kind,
        status: ctx.workflowStatus,
        employeeId: ctx.employeeId,
        employeeName: ctx.employeeName,
      },
      comments,
      documents,
    };
  }
}