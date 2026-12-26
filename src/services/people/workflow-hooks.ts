import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type WorkflowHookContext = {
  workspaceId: string;
  organizationId: string | null;
  kind: string;
  workflowId: string;
  employeeId: string;
  actorUserId: string;
};

export type WorkflowTaskHookContext = WorkflowHookContext & {
  taskId: string;
  taskType: string;
  taskName: string;
  via: 'submit' | 'review' | 'skip';
};

/**
 * Extension points other modules (e.g. Supply Chain asset recovery) use to take part in
 * onboarding / offboarding without the People workflow code depending on them.
 * Every hook runs inside the workflow's transaction; throwing aborts the action.
 */
export type WorkflowHooks = {
  readonly name: string;
  afterStart?(tx: SqlExecutor, ctx: WorkflowHookContext): Promise<void>;
  /** Called before a task is marked done (submitted without review, approved, or skipped). */
  beforeTaskDone?(tx: SqlExecutor, ctx: WorkflowTaskHookContext): Promise<void>;
  /** Called before HR force-completes a process. */
  beforeComplete?(tx: SqlExecutor, ctx: WorkflowHookContext): Promise<void>;
  /** Returning a reason keeps an otherwise-finished process open (shown as in progress). */
  holdCompletion?(tx: SqlExecutor, ctx: Omit<WorkflowHookContext, 'actorUserId' | 'employeeId' | 'organizationId'>): Promise<string | null>;
  afterCancel?(tx: SqlExecutor, ctx: WorkflowHookContext): Promise<void>;
};

class WorkflowHookRegistry {
  private readonly hooks: WorkflowHooks[] = [];

  register(hooks: WorkflowHooks): void {
    if (!this.hooks.some((h) => h.name === hooks.name)) this.hooks.push(hooks);
  }

  async afterStart(tx: SqlExecutor, ctx: WorkflowHookContext): Promise<void> {
    for (const h of this.hooks) await h.afterStart?.(tx, ctx);
  }

  async beforeTaskDone(tx: SqlExecutor, ctx: WorkflowTaskHookContext): Promise<void> {
    for (const h of this.hooks) await h.beforeTaskDone?.(tx, ctx);
  }

  async beforeComplete(tx: SqlExecutor, ctx: WorkflowHookContext): Promise<void> {
    for (const h of this.hooks) await h.beforeComplete?.(tx, ctx);
  }

  async holdCompletion(tx: SqlExecutor, ctx: { workspaceId: string; kind: string; workflowId: string }): Promise<string | null> {
    for (const h of this.hooks) {
      const reason = (await h.holdCompletion?.(tx, ctx)) ?? null;
      if (reason) return reason;
    }
    return null;
  }

  async afterCancel(tx: SqlExecutor, ctx: WorkflowHookContext): Promise<void> {
    for (const h of this.hooks) await h.afterCancel?.(tx, ctx);
  }
}

export const workflowHooks = new WorkflowHookRegistry();
