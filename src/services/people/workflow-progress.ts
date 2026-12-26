import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { WorkflowRepository } from '../../repositories/people/workflow.repository.js';
import type { WorkflowTaskRepository } from '../../repositories/people/workflow-task.repository.js';
import { todayIso } from './workflow-common.js';
import { workflowHooks } from './workflow-hooks.js';

export type ProgressResult = {
  status: string;
  progress: number;
  /** True when this recompute is what finished the process. */
  justCompleted: boolean;
};

/**
 * Recomputes counters and status after any task change.
 *
 * Rules (from `entire`, tightened): a task counts as done when it is verified,
 * completed or skipped (submitted-for-review does NOT count). Progress and
 * completion look at *required* tasks only; when every required task is done the
 * process completes by itself. A reopened task (rejected / changes requested)
 * moves a completed process back to in progress.
 */
export class WorkflowProgress {
  constructor(
    private readonly workflows: WorkflowRepository,
    private readonly tasks: WorkflowTaskRepository,
  ) {}

  async recompute(
    tx: SqlExecutor,
    workspaceId: string,
    kind: string,
    workflowId: string,
    actorUserId: string,
  ): Promise<ProgressResult> {
    const workflow = await this.workflows.find(tx, workspaceId, kind, workflowId);
    if (workflow === null) return { status: 'pending', progress: 0, justCompleted: false };
    if (workflow.status === 'cancelled') {
      return { status: 'cancelled', progress: workflow.progress, justCompleted: false };
    }

    const counts = await this.tasks.counts(tx, workflowId);
    const basis =
      counts.requiredTotal > 0
        ? { done: counts.requiredDone, total: counts.requiredTotal }
        : { done: counts.done, total: counts.total };
    const finished = basis.total > 0 && basis.done >= basis.total;
    const held = finished ? await workflowHooks.holdCompletion(tx, { workspaceId, kind, workflowId }) : null;
    const complete = finished && held === null;
    const progress = basis.total === 0 ? 0 : Math.round((100 * basis.done) / basis.total);

    let status: string;
    if (complete) status = 'completed';
    else if (workflow.dueDate < todayIso()) status = 'overdue';
    else status = counts.started > 0 ? 'in_progress' : 'pending';

    await this.workflows.setProgress(tx, workflowId, {
      status,
      total: counts.total,
      done: counts.done,
      progress,
      completedBy: actorUserId,
    });
    return { status, progress, justCompleted: status === 'completed' && workflow.status !== 'completed' };
  }
}
