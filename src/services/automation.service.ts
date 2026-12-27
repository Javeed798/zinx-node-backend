import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type {
  CopilotDraftBody,
  CreateCredentialBody,
  CreateFolderBody,
  CreateTagBody,
  CreateWorkflowBody,
  ExecuteWorkflowBody,
  UpdateCredentialBody,
  DataTableRowBody,
  UpdateFolderBody,
  UpdateTagBody,
  UpdateWorkflowBody,
  WorkflowGraph,
} from '../dtos/automation.schema.js';
import { AUTOMATION_TEMPLATES } from '../catalog/automation-templates.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { pageFields, queryText, requestedPage, type ListQuery } from '../http/list-page.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import {
  AutomationCredentialRepository,
  AutomationExecutionRepository,
  AutomationFolderRepository,
  AutomationTagRepository,
  AutomationVersionRepository,
  AutomationWorkflowRepository,
  type ExecutionRow,
} from '../repositories/automation.repository.js';
import { AutomationDataTableRepository } from '../repositories/automation-data-table.repository.js';
import { AutomationEventSubscriptionRepository } from '../repositories/automation-event-subscription.repository.js';
import {
  AutomationAuditRepository,
  AutomationKvRepository,
  AutomationVariableRepository,
} from '../repositories/automation-platform.repository.js';
import {
  AUTOMATION_APP_EVENT_CATALOG,
  appEventKeysFromGraph,
  graphAcceptsAppEvent,
} from './automation-app-events.js';
import { appNodeCatalog } from './automation-app-connectors.js';
import { nextCronRun, nextCronRuns, scheduleRuleFromNode } from './automation-cron.js';
import { verifyApprovalDecisionToken } from './automation-approval-tokens.js';
import { dispatchExternalApprovalNotifications } from './automation-external-approval.js';
import {
  findFormTriggerNode,
  formFieldsFromTrigger,
  graphUsesTriggerType,
  validateFormSubmission,
} from './automation-form.js';
import type { ProductKey } from '../catalog/product-modules.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import {
  buildConnectorExecutorDeps,
  connectorNodesForProducts,
} from './automation-connectors.js';
import { decryptJson, encryptJson } from './automation-crypto.js';
import { aiCredFromSecret, testAiModel, type AiModelCred } from './automation-ai.js';
import { draftWorkflow } from './automation-copilot.js';
import {
  executeWorkflowGraph,
  type AutomationExecutorDeps,
  type ExecuteGraphResult,
  type ExecutionContext,
  type ExecutionMode,
  type ExecutionWaitState,
  type NodeRunLog,
} from './automation-executor.js';

const MAX_SUBWORKFLOW_DEPTH = 5;
import type { WorkspaceProductService } from './workspace-product.service.js';
import type { Actor } from '../types/actor.js';
import type { AutomationOpsService, WebhookInvokeMeta } from './automation-ops.service.js';
import type { AutomationScaleService } from './automation-scale.service.js';
import { oauthAccessToken } from './automation-oauth.js';
import { redactValue } from './automation-redact.js';

const DEFAULT_GRAPH: WorkflowGraph = {
  nodes: [],
  edges: [],
};

function newWebhookToken(): string {
  return randomBytes(24).toString('base64url');
}

export class AutomationService {
  private readonly workflows = new AutomationWorkflowRepository();
  private readonly executions = new AutomationExecutionRepository();
  private readonly credentials = new AutomationCredentialRepository();
  private readonly dataTables = new AutomationDataTableRepository();
  private readonly eventSubs = new AutomationEventSubscriptionRepository();
  private readonly projects = new ProjectRepository();
  private readonly folders = new AutomationFolderRepository();
  private readonly tags = new AutomationTagRepository();
  private readonly versions = new AutomationVersionRepository();
  private readonly kv = new AutomationKvRepository();
  private readonly variableRepo = new AutomationVariableRepository();
  private readonly auditRepo = new AutomationAuditRepository();
  private ops: AutomationOpsService | null = null;
  private scale: AutomationScaleService | null = null;

  bindOps(ops: AutomationOpsService) {
    this.ops = ops;
  }

  bindScale(scale: AutomationScaleService) {
    this.scale = scale;
  }

  constructor(
    private readonly sql: UnitOfWork,
    private readonly credentialSecret: string,
    private readonly workspaceProducts: WorkspaceProductService,
    private readonly frontendUrl: string,
    private readonly apiPublicOrigin: string,
  ) {}

  private async requireAutomationsProduct(workspaceId: string): Promise<void> {
    await this.workspaceProducts.requireEnabled(workspaceId, 'aut');
  }

  async listWorkflows(actor: Actor, workspaceId: string, page: PageQuery) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.workflows.list(tx, workspaceId, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async getWorkflow(actor: Actor, workspaceId: string, workflowId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.workflows.find(tx, workspaceId, workflowId);
      if (row === null) throw new NotFoundError('Workflow', workflowId);
      return row;
    });
  }

  async createWorkflow(actor: Actor, workspaceId: string, body: CreateWorkflowBody) {
    await this.requireAutomationsProduct(workspaceId);
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.workflows.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        description: body.description,
        status: body.status ?? 'draft',
        graph: body.graph ?? DEFAULT_GRAPH,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      });
      if (body.status === 'active') {
        const graph = (body.graph ?? DEFAULT_GRAPH) as WorkflowGraph;
        const tokens: Record<string, unknown> = {};
        if (graphUsesTriggerType(graph, 'trigger.webhook')) tokens.webhookToken = newWebhookToken();
        if (graphUsesTriggerType(graph, 'trigger.form')) tokens.formToken = newWebhookToken();
        if (Object.keys(tokens).length) await this.workflows.update(tx, workspaceId, id, tokens);
      }
    });
    const created = await this.getWorkflow(actor, workspaceId, id);
    await this.syncEventSubscriptions(workspaceId, id, created.graph as WorkflowGraph, created.status);
    await this.audit(actor, workspaceId, 'workflow.created', { type: 'workflow', id, name: created.name });
    return created;
  }

  async updateWorkflow(actor: Actor, workspaceId: string, workflowId: string, body: UpdateWorkflowBody) {
    await this.requireAutomationsProduct(workspaceId);
    if (body.status === 'active' && this.ops) await this.ops.assertCanActivate(workspaceId, workflowId);
    let previousStatus: string | null = null;
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.workflows.find(tx, workspaceId, workflowId);
      if (existing === null) throw new NotFoundError('Workflow', workflowId);
      previousStatus = existing.status;

      const patch: Record<string, unknown> = { ...body, updatedBy: actor.userId };
      if (body.settings !== undefined) {
        patch.settings = { ...existing.settings, ...body.settings };
      }
      if (body.scheduleIntervalMinutes !== undefined) {
        patch.scheduleIntervalMinutes = body.scheduleIntervalMinutes;
      }
      const graph = (body.graph ?? existing.graph) as WorkflowGraph;
      if (body.status === 'active') {
        if (graphUsesTriggerType(graph, 'trigger.webhook') && !existing.webhookToken) {
          patch.webhookToken = newWebhookToken();
        }
        if (graphUsesTriggerType(graph, 'trigger.form') && !existing.formToken) {
          patch.formToken = newWebhookToken();
        }
      }
      await this.workflows.update(tx, workspaceId, workflowId, patch);
    });
    const updated = await this.getWorkflow(actor, workspaceId, workflowId);
    await this.syncEventSubscriptions(workspaceId, workflowId, updated.graph as WorkflowGraph, updated.status);
    const statusChanged = body.status !== undefined && body.status !== previousStatus;
    const action = statusChanged
      ? body.status === 'active'
        ? 'workflow.activated'
        : body.status === 'archived'
          ? 'workflow.archived'
          : 'workflow.deactivated'
      : 'workflow.updated';
    await this.audit(actor, workspaceId, action, { type: 'workflow', id: workflowId, name: updated.name }, {
      fields: Object.keys(body),
    });
    return updated;
  }

  async deleteWorkflow(actor: Actor, workspaceId: string, workflowId: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.workflows.find(tx, workspaceId, workflowId)) === null) {
        throw new NotFoundError('Workflow', workflowId);
      }
      await this.eventSubs.deleteForWorkflow(tx, workflowId);
      await this.workflows.softDelete(tx, workspaceId, workflowId);
    });
    await this.audit(actor, workspaceId, 'workflow.deleted', { type: 'workflow', id: workflowId });
  }

  async listExecutions(actor: Actor, workspaceId: string, workflowId: string | null, page: PageQuery) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.executions.list(tx, workspaceId, workflowId, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async getExecution(actor: Actor, workspaceId: string, executionId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.executions.find(tx, workspaceId, executionId);
      if (row === null) throw new NotFoundError('Execution', executionId);
      return row;
    });
  }

  async executeWorkflow(actor: Actor, workspaceId: string, workflowId: string, body: ExecuteWorkflowBody) {
    const workflow = await this.getWorkflow(actor, workspaceId, workflowId);
    const asyncRuns = this.ops ? (await this.ops.settingsInternal(workspaceId)).asyncRuns : false;
    if ((body.queue || asyncRuns) && !body.nodeId) {
      return this.enqueueWorkflow({
        workspaceId,
        workflowId,
        graph: workflow.graph as WorkflowGraph,
        mode: 'manual',
        triggerData: body.triggerData ?? {},
        startedBy: actor.userId,
      });
    }
    return this.runWorkflow({
      workspaceId,
      workflowId,
      workflowName: workflow.name,
      graph: workflow.graph as WorkflowGraph,
      mode: 'manual',
      triggerData: body.triggerData ?? {},
      startedBy: actor.userId,
      stopAtNodeId: body.nodeId,
    });
  }

  async runEvalCase(workspaceId: string, workflowId: string, triggerData: Record<string, unknown>, startedBy: string | null) {
    const workflow = await this.sql.read((tx) => this.workflows.find(tx, workspaceId, workflowId));
    if (!workflow) throw new NotFoundError('Workflow', workflowId);
    return this.runWorkflow({
      workspaceId,
      workflowId,
      workflowName: workflow.name,
      graph: workflow.graph as WorkflowGraph,
      mode: 'manual',
      triggerData,
      startedBy,
    });
  }

  async enqueueWorkflow(input: {
    workspaceId: string;
    workflowId: string;
    graph: WorkflowGraph;
    mode: ExecutionMode;
    triggerData: Record<string, unknown>;
    startedBy: string | null;
  }) {
    await this.assertRunBudget(input.workspaceId);
    const executionId = randomUUID();
    const jobId = randomUUID();
    await this.sql.run(async (tx) => {
      await this.executions.insert(tx, {
        id: executionId,
        workspaceId: input.workspaceId,
        workflowId: input.workflowId,
        status: 'queued',
        mode: input.mode,
        triggerData: input.triggerData,
        runData: {},
        startedBy: input.startedBy,
      });
    });
    if (!this.scale) throw new AuthorizationError('AUT_QUEUE_UNAVAILABLE', 'The run queue is not available.');
    await this.scale.insertQueuedJob({
      id: jobId,
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      executionId,
    });
    return this.sql.read(async (tx) => {
      const row = await this.executions.find(tx, input.workspaceId, executionId);
      if (!row) throw new NotFoundError('Execution', executionId);
      return row;
    });
  }

  async drainQueue(limit = 5): Promise<number> {
    if (!this.scale) return 0;
    let ran = 0;
    for (let i = 0; i < limit; i++) {
      const job = await this.scale.claimJob();
      if (!job) break;
      try {
        if (this.ops) await this.ops.assertConcurrency(job.workspaceId);
        const workflow = await this.sql.read((tx) => this.workflows.find(tx, job.workspaceId, job.workflowId));
        if (!workflow) throw new NotFoundError('Workflow', job.workflowId);
        const execution = await this.sql.read((tx) => this.executions.find(tx, job.workspaceId, job.executionId));
        if (!execution) throw new NotFoundError('Execution', job.executionId);
        await this.sql.run((tx) => this.executions.markRunning(tx, job.workspaceId, job.executionId));
        const result = await this.runWorkflow({
          workspaceId: job.workspaceId,
          workflowId: job.workflowId,
          workflowName: workflow.name,
          graph: workflow.graph as WorkflowGraph,
          mode: (execution.mode as ExecutionMode) ?? 'manual',
          triggerData: (execution.triggerData as Record<string, unknown>) ?? {},
          startedBy: execution.startedBy ?? null,
          existingExecutionId: job.executionId,
        });
        await this.scale.finishJob(job.id, result.status === 'error' ? 'error' : 'success', result.errorMessage ?? null);
        ran += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const retry = err instanceof AuthorizationError && err.code === 'AUT_CONCURRENCY';
        await this.scale.finishJob(job.id, retry ? 'queued' : 'error', message);
        if (!retry) {
          await this.sql.run((tx) =>
            this.executions.finish(tx, job.workspaceId, job.executionId, {
              status: 'error',
              runData: {},
              errorMessage: message,
            }),
          );
        }
      }
    }
    return ran;
  }

  async resumeWaitCallback(workspaceId: string, executionId: string, payload: Record<string, unknown>) {
    const prior = await this.sql.read(async (tx) => this.executions.find(tx, workspaceId, executionId));
    if (!prior) throw new NotFoundError('Execution', executionId);
    if (prior.status !== 'waiting') {
      throw new AuthorizationError('AUT_NOT_WAITING', 'This run is not waiting for a callback.');
    }
    const runData = (prior.runData ?? {}) as { logs?: NodeRunLog[]; waiting?: ExecutionWaitState };
    const waiting = runData.waiting;
    if (!waiting || waiting.nodeType !== 'human.waitCallback') {
      throw new AuthorizationError('AUT_NOT_WAITING', 'This run is not waiting for a callback.');
    }
    const claimed = await this.sql.run(async (tx) => this.executions.claimWaiting(tx, workspaceId, executionId));
    if (!claimed) throw new AuthorizationError('AUT_NOT_WAITING', 'This run was already resumed.');
    const wf = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, prior.workflowId));
    if (!wf) throw new NotFoundError('Workflow', prior.workflowId);
    const decidedAt = new Date().toISOString();
    const json = { ...waiting.context.json, callback: payload, resumedAt: decidedAt };
    const context: ExecutionContext = { items: [json], json };
    const logs = (runData.logs ?? []).map((l) =>
      l.nodeId === waiting.nodeId && l.status === 'waiting'
        ? { ...l, status: 'success' as const, finishedAt: decidedAt, output: json }
        : l,
    );
    const result = await executeWorkflowGraph(
      wf.graph as WorkflowGraph,
      {},
      await this.executorDeps(workspaceId, prior.startedBy ?? null, 0, wf.id),
      {
        mode: 'manual',
        executionId,
        workflow: { id: wf.id, name: wf.name },
        variables: await this.variableMap(workspaceId),
        resume: {
          afterNodeId: waiting.nodeId,
          handle: null,
          context,
          priorLogs: logs,
          pending: waiting.pending,
        },
      },
    );
    await this.persistResult(workspaceId, prior.workflowId, executionId, result);
    return this.sql.read(async (tx) => {
      const row = await this.executions.find(tx, workspaceId, executionId);
      if (!row) throw new NotFoundError('Execution', executionId);
      return row;
    });
  }

  async listPendingApprovals(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const page = requestedPage(query);
      const total = await this.executions.countWaiting(tx, workspaceId);
      const rows = await this.executions.listWaiting(tx, workspaceId, page?.pageSize ?? Math.max(total, 1), page?.offset ?? 0);
      return {
        items: rows.map((r) => {
          const waiting = (r.runData as { waiting?: ExecutionWaitState } | null)?.waiting;
          return {
            executionId: r.id,
            workflowId: r.workflowId,
            workflowName: r.workflowName,
            startedAt: r.startedAt,
            nodeId: waiting?.nodeId ?? null,
            prompt: waiting?.prompt ?? '',
            channel: waiting?.channel ?? 'inbox',
            payload: waiting?.context.json ?? {},
          };
        }),
        ...pageFields(total, page),
      };
    });
  }

  async decideApproval(
    actor: Actor,
    workspaceId: string,
    executionId: string,
    decision: 'approved' | 'rejected',
    comment: string | null,
  ) {
    await this.getExecution(actor, workspaceId, executionId);
    return this.applyApprovalDecision(workspaceId, executionId, decision, comment, {
      approvedBy: actor.userId,
      startedBy: actor.userId,
    });
  }

  async decideApprovalByLinkToken(token: string) {
    const payload = verifyApprovalDecisionToken(this.credentialSecret, token);
    if (!payload) {
      throw new AuthorizationError('AUT_APPROVAL_LINK_INVALID', 'This approval link is invalid or expired.');
    }
    const row = await this.applyApprovalDecision(
      payload.workspaceId,
      payload.executionId,
      payload.decision,
      null,
      { approvedBy: null, startedBy: null },
    );
    return { decision: payload.decision, execution: row };
  }

  async handleTelegramApprovalWebhook(
    workspaceId: string,
    credentialId: string,
    update: Record<string, unknown>,
  ) {
    const secret = await this.resolveCredentialSecret(workspaceId, credentialId);
    if (!secret || secret.type !== 'telegramBot' || typeof secret.botToken !== 'string') {
      throw new NotFoundError('Credential', credentialId);
    }
    const cq = update.callback_query as Record<string, unknown> | undefined;
    if (!cq || typeof cq.id !== 'string' || typeof cq.data !== 'string') {
      return { handled: false };
    }
    const { parseTelegramApprovalCallback, telegramAnswerCallbackQuery } = await import(
      './automation-telegram.js'
    );
    const parsed = parseTelegramApprovalCallback(cq.data);
    if (!parsed) return { handled: false };

    const nodeData = (await this.sql.read(async (tx) => {
      const row = await this.executions.find(tx, workspaceId, parsed.executionId);
      return row;
    })) as ExecutionRow | null;
    if (!nodeData || nodeData.status !== 'waiting') {
      await telegramAnswerCallbackQuery(secret.botToken, cq.id, 'This approval is no longer pending.');
      return { handled: true };
    }
    const runData = (nodeData.runData ?? {}) as { waiting?: ExecutionWaitState };
    const waiting = runData.waiting;
    if (waiting?.nodeType !== 'human.telegramApproval') {
      await telegramAnswerCallbackQuery(secret.botToken, cq.id, 'Not a Telegram approval run.');
      return { handled: true };
    }

    const from = cq.from as Record<string, unknown> | undefined;
    const telegramUserId = typeof from?.id === 'number' ? String(from.id) : null;
    try {
      await this.applyApprovalDecision(workspaceId, parsed.executionId, parsed.decision, null, {
        approvedBy: null,
        startedBy: null,
        externalSource: 'telegram',
        externalActorId: telegramUserId,
      });
      await telegramAnswerCallbackQuery(
        secret.botToken,
        cq.id,
        parsed.decision === 'approved' ? 'Approved — workflow resumed.' : 'Rejected — workflow resumed.',
      );
    } catch {
      await telegramAnswerCallbackQuery(secret.botToken, cq.id, 'Could not apply this decision.');
    }
    return { handled: true };
  }

  private async applyApprovalDecision(
    workspaceId: string,
    executionId: string,
    decision: 'approved' | 'rejected',
    comment: string | null,
    meta: {
      approvedBy: string | null;
      startedBy: string | null;
      externalSource?: string;
      externalActorId?: string | null;
    },
  ) {
    const prior = await this.sql.read(async (tx) => this.executions.find(tx, workspaceId, executionId));
    if (!prior) throw new NotFoundError('Execution', executionId);
    if (prior.status !== 'waiting') {
      throw new AuthorizationError('AUT_NOT_WAITING', 'This run is not waiting for a decision.');
    }
    const runData = (prior.runData ?? {}) as { logs?: NodeRunLog[]; waiting?: ExecutionWaitState };
    const waiting = runData.waiting;
    if (!waiting) throw new AuthorizationError('AUT_NOT_WAITING', 'This run has no pending approval step.');

    const claimed = await this.sql.run(async (tx) => this.executions.claimWaiting(tx, workspaceId, executionId));
    if (!claimed) throw new AuthorizationError('AUT_NOT_WAITING', 'This run was already decided.');

    const wf = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, prior.workflowId));
    if (!wf) throw new NotFoundError('Workflow', prior.workflowId);
    const graph = wf.graph as WorkflowGraph;
    const approved = decision === 'approved';
    const decidedAt = new Date().toISOString();
    const json = {
      ...waiting.context.json,
      approved,
      approvalDecision: decision,
      approvalComment: comment,
      approvedBy: meta.approvedBy,
      approvalExternalSource: meta.externalSource ?? null,
      approvalExternalActorId: meta.externalActorId ?? null,
      decidedAt,
    };
    const context: ExecutionContext = { items: [json], json };
    const logs = (runData.logs ?? []).map((l) =>
      l.nodeId === waiting.nodeId && l.status === 'waiting'
        ? { ...l, status: 'success' as const, finishedAt: decidedAt, output: json }
        : l,
    );
    const resumeStartMs = Date.now();
    const result = await executeWorkflowGraph(
      graph,
      {},
      await this.executorDeps(workspaceId, meta.startedBy, 0, wf.id),
      {
        mode: 'manual',
        executionId,
        workflow: { id: wf.id, name: wf.name },
        variables: await this.variableMap(workspaceId),
        resume: {
          afterNodeId: waiting.nodeId,
          handle: approved ? 'true' : 'false',
          context,
          priorLogs: logs,
          pending: waiting.pending,
        },
      },
    );
    const resumeDurationMs = Date.now() - resumeStartMs;
    await this.persistResult(workspaceId, prior.workflowId, executionId, result, resumeDurationMs);
    if (result.error) {
      void this.runErrorWorkflow(workspaceId, prior.workflowId, executionId, prior.mode, result).catch(
        () => undefined,
      );
    }
    if (result.waiting) {
      void this.notifyExternalApprovalWait(workspaceId, executionId, graph, result.waiting).catch(() => undefined);
    }
    return this.sql.read(async (tx) => {
      const row = await this.executions.find(tx, workspaceId, executionId);
      if (!row) throw new NotFoundError('Execution', executionId);
      return row;
    });
  }

  async duplicateWorkflow(actor: Actor, workspaceId: string, workflowId: string) {
    const src = await this.getWorkflow(actor, workspaceId, workflowId);
    const copyName = src.name.length > 180 ? `${src.name.slice(0, 177)}… copy` : `${src.name} copy`;
    return this.createWorkflow(actor, workspaceId, {
      name: copyName,
      description: src.description,
      status: 'draft',
      graph: src.graph as WorkflowGraph,
    });
  }

  async retryExecution(actor: Actor, workspaceId: string, executionId: string) {
    return this.replayExecution(actor, workspaceId, executionId);
  }

  async replayExecution(actor: Actor, workspaceId: string, executionId: string, fromNodeId?: string) {
    const prior = await this.getExecution(actor, workspaceId, executionId);
    const workflow = await this.getWorkflow(actor, workspaceId, prior.workflowId);
    const full = prior as ExecutionRow & { triggerData?: Record<string, unknown> };
    const triggerData = full.triggerData && typeof full.triggerData === 'object' ? (full.triggerData as Record<string, unknown>) : {};
    const logs = ((prior.runData as { logs?: NodeRunLog[] } | null)?.logs ?? []) as NodeRunLog[];
    const failed = logs.find((l) => l.status === 'error');
    const resumeNode = fromNodeId ?? failed?.nodeId;
    const priorOutput = failed
      ? logs.filter((l) => l.status === 'success').at(-1)?.output
      : null;
    return this.runWorkflow({
      workspaceId,
      workflowId: prior.workflowId,
      workflowName: workflow.name,
      graph: workflow.graph as WorkflowGraph,
      mode: 'replay',
      triggerData,
      startedBy: actor.userId,
      resumeFrom:
        resumeNode && priorOutput && typeof priorOutput === 'object'
          ? {
              fromNodeId: resumeNode,
              context: { items: [priorOutput as Record<string, unknown>], json: priorOutput as Record<string, unknown> },
              priorLogs: logs.filter((l) => l.nodeId !== resumeNode),
            }
          : undefined,
    });
  }

  async invokeApi(workspaceId: string, workflowId: string, payload: Record<string, unknown>, mode: 'api' | 'mcp') {
    await this.requireAutomationsProduct(workspaceId);
    const workflow = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, workflowId));
    if (workflow === null || workflow.status !== 'active') throw new NotFoundError('Workflow', workflowId);
    return this.runWorkflow({
      workspaceId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      graph: workflow.graph as WorkflowGraph,
      mode,
      triggerData: payload,
      startedBy: workflow.createdBy,
    });
  }

  async invokeWebhook(
    workspaceId: string,
    token: string,
    payload: Record<string, unknown>,
    meta?: WebhookInvokeMeta,
  ) {
    await this.requireAutomationsProduct(workspaceId);
    const workflow = await this.sql.read(async (tx) => this.workflows.findByWebhookToken(tx, workspaceId, token));
    if (workflow === null) throw new NotFoundError('Webhook', token);
    let idempotencyKey: string | null = null;
    if (this.ops && meta) {
      const gate = await this.ops.assertWebhookAllowed(workspaceId, workflow.id, meta);
      idempotencyKey = gate.idempotencyKey;
      if (gate.replayExecutionId) {
        const prior = await this.sql.read((tx) => this.executions.find(tx, workspaceId, gate.replayExecutionId!));
        if (prior) return prior;
      }
    }
    const run = await this.runWorkflow({
      workspaceId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      graph: workflow.graph as WorkflowGraph,
      mode: 'webhook',
      triggerData: payload,
      startedBy: workflow.createdBy,
    });
    if (this.ops && idempotencyKey) await this.ops.attachReceipt(workspaceId, workflow.id, idempotencyKey, run.id);
    return run;
  }

  async getPublicForm(workspaceId: string, token: string) {
    await this.requireAutomationsProduct(workspaceId);
    const workflow = await this.sql.read(async (tx) => this.workflows.findByFormToken(tx, workspaceId, token));
    if (workflow === null) throw new NotFoundError('Form', token);
    const graph = workflow.graph as WorkflowGraph;
    const trigger = findFormTriggerNode(graph);
    const fields = trigger ? formFieldsFromTrigger(trigger.data) : [];
    const title =
      typeof trigger?.data.formTitle === 'string' && trigger.data.formTitle.trim()
        ? trigger.data.formTitle
        : workflow.name;
    return {
      workflowId: workflow.id,
      title,
      description:
        typeof trigger?.data.formDescription === 'string' ? trigger.data.formDescription : workflow.description,
      fields,
    };
  }

  async invokeForm(workspaceId: string, token: string, payload: Record<string, unknown>) {
    await this.requireAutomationsProduct(workspaceId);
    const workflow = await this.sql.read(async (tx) => this.workflows.findByFormToken(tx, workspaceId, token));
    if (workflow === null) throw new NotFoundError('Form', token);
    const graph = workflow.graph as WorkflowGraph;
    const trigger = findFormTriggerNode(graph);
    const fields = trigger ? formFieldsFromTrigger(trigger.data) : [];
    const normalized = fields.length > 0 ? validateFormSubmission(fields, payload) : payload;
    return this.runWorkflow({
      workspaceId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      graph,
      mode: 'form',
      triggerData: { ...normalized, submittedAt: new Date().toISOString() },
      startedBy: workflow.createdBy,
    });
  }

  async listDataTables(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const page = requestedPage(query);
      const q = queryText(query.q ?? query.search);
      const summary = await this.dataTables.countTables(tx, workspaceId, q);
      const items = await this.dataTables.listWithCounts(tx, workspaceId, {
        q,
        ...(page ? { skip: page.offset, take: page.pageSize } : {}),
      });
      return { items, summary: { rows: summary.rows }, ...pageFields(summary.count, page) };
    });
  }

  private async requireDataTable(tx: SqlExecutor, workspaceId: string, tableId: string) {
    const table = await this.dataTables.find(tx, workspaceId, tableId);
    if (!table) throw new NotFoundError('Data table', tableId);
    return table;
  }

  async renameDataTable(actor: Actor, workspaceId: string, tableId: string, name: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.requireDataTable(tx, workspaceId, tableId);
      const row = await this.dataTables.rename(tx, workspaceId, tableId, name.trim());
      if (!row) throw new NotFoundError('Data table', tableId);
      return row;
    });
  }

  async deleteDataTable(actor: Actor, workspaceId: string, tableId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.dataTables.softDelete(tx, workspaceId, tableId);
      if (!ok) throw new NotFoundError('Data table', tableId);
    });
  }

  async listDataTableRows(actor: Actor, workspaceId: string, tableId: string, limit: number, offset: number) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.requireDataTable(tx, workspaceId, tableId);
      const result = await this.dataTables.listRows(tx, tableId, limit, offset);
      return { ...result, page: Math.floor(offset / Math.max(limit, 1)) + 1, pageSize: limit, totalPages: result.total === 0 ? 1 : Math.ceil(result.total / limit) };
    });
  }

  async insertDataTableRow(actor: Actor, workspaceId: string, tableId: string, body: DataTableRowBody) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.requireDataTable(tx, workspaceId, tableId);
      return this.dataTables.insertRow(tx, tableId, body.data);
    });
  }

  async updateDataTableRow(actor: Actor, workspaceId: string, tableId: string, rowId: string, body: DataTableRowBody) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.requireDataTable(tx, workspaceId, tableId);
      const row = await this.dataTables.updateRow(tx, tableId, rowId, body.data);
      if (!row) throw new NotFoundError('Data table row', rowId);
      return row;
    });
  }

  async deleteDataTableRow(actor: Actor, workspaceId: string, tableId: string, rowId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.requireDataTable(tx, workspaceId, tableId);
      const ok = await this.dataTables.deleteRow(tx, tableId, rowId);
      if (!ok) throw new NotFoundError('Data table row', rowId);
    });
  }

  async copilotDraft(actor: Actor, workspaceId: string, body: CopilotDraftBody) {
    await this.requireAutomationsProduct(workspaceId);
    const credentials = await this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.credentials.list(tx, workspaceId);
    });
    const summaries = credentials.map((c) => ({ id: c.id, name: c.name, type: c.type }));
    let ai: AiModelCred | null = null;
    if (body.useAi !== false) {
      const aiCredId = body.credentialId ?? summaries.find((c) => c.type === 'aiModel')?.id;
      if (aiCredId) ai = aiCredFromSecret(await this.resolveCredentialSecret(workspaceId, aiCredId));
    }
    const { items: events } = await this.appEventCatalog(actor, workspaceId);
    return draftWorkflow({
      prompt: body.prompt,
      credentials: summaries,
      appEvents: events.map((e) => e.key),
      ai,
    });
  }

  async appEventCatalog(_actor: Actor, workspaceId: string) {
    await this.requireAutomationsProduct(workspaceId);
    const enabled = await this.enabledProductSet(workspaceId);
    const items = AUTOMATION_APP_EVENT_CATALOG.filter((row) => {
      if (row.module === 'crm') return enabled.has('crm');
      if (row.module === 'wrk') return enabled.has('wrk');
      if (row.module === 'scm') return enabled.has('scm');
      return true;
    });
    return { items };
  }

  /** Fire-and-forget entry for CRM / Work controllers. */
  async dispatchAppEvent(workspaceId: string, eventKey: string, payload: Record<string, unknown>) {
    try {
      await this.requireAutomationsProduct(workspaceId);
    } catch {
      return;
    }
    const targets = await this.sql.read(async (tx) =>
      this.eventSubs.listWorkflowsForEvent(tx, workspaceId, eventKey),
    );
    for (const target of targets) {
      try {
        const wf = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, target.workflowId));
        if (!wf) continue;
        if (!graphAcceptsAppEvent(wf.graph as WorkflowGraph, eventKey, payload)) continue;
        await this.runWorkflow({
          workspaceId,
          workflowId: target.workflowId,
          workflowName: wf.name,
          graph: wf.graph as WorkflowGraph,
          mode: 'app-event',
          triggerData: { event: eventKey, ...payload },
          startedBy: target.createdBy,
        });
      } catch {
        /* do not block the originating app action */
      }
    }
  }

  async createDataTable(actor: Actor, workspaceId: string, name: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.dataTables.create(tx, workspaceId, name.trim());
    });
  }

  /** Called by the in-process scheduler; returns count of workflows started. */
  async runDueSchedules(): Promise<number> {
    const due = await this.sql.read(async (tx) => this.workflows.listDueSchedules(tx));
    let started = 0;
    for (const row of due) {
      const wf = await this.sql.read(async (tx) => this.workflows.find(tx, row.workspaceId, row.id));
      if (!wf) continue;
      if (row.scheduleCron) {
        let next: Date | null = null;
        try {
          next = nextCronRun(row.scheduleCron, row.scheduleTimezone ?? 'UTC');
        } catch {
          next = null;
        }
        const fire = row.nextRunAt !== null;
        const claimed = await this.sql.run(async (tx) =>
          this.workflows.advanceCron(tx, row.workspaceId, row.id, row.nextRunAt, next, fire),
        );
        if (!claimed || !fire) continue;
      } else {
        await this.sql.run(async (tx) => this.workflows.touchScheduled(tx, row.workspaceId, row.id));
      }
      started++;
      await this.runWorkflow({
        workspaceId: row.workspaceId,
        workflowId: row.id,
        workflowName: wf.name,
        graph: wf.graph as WorkflowGraph,
        mode: 'schedule',
        triggerData: {
          scheduledAt: new Date().toISOString(),
          ...(row.scheduleCron ? { cron: row.scheduleCron, timezone: row.scheduleTimezone ?? 'UTC', slot: row.nextRunAt } : {}),
        },
        startedBy: wf.createdBy,
      });
    }
    return started;
  }

  /** Next fire times for a schedule trigger config, for the editor preview. */
  async previewSchedule(actor: Actor, workspaceId: string, config: Record<string, unknown>) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.read(async (tx) => this.requireMember(tx, actor, workspaceId));
    let rule;
    try {
      rule = scheduleRuleFromNode(config);
    } catch (error) {
      throw new DomainError('INVALID_SCHEDULE', error instanceof Error ? error.message : 'Invalid schedule');
    }
    if (!rule) return { cron: null, timezone: null, next: [] };
    return { ...rule, next: nextCronRuns(rule.cron, rule.timezone, 5).map((d) => d.toISOString()) };
  }

  async listCredentials(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const page = requestedPage(query);
      const q = queryText(query.q ?? query.search);
      const type = queryText(query.type);
      const filter = { q: q || undefined, type: type && type !== 'all' ? type : undefined };
      const summary = await this.credentials.summary(tx, workspaceId);
      const total = page || q || filter.type ? await this.credentials.count(tx, workspaceId, filter) : summary.total;
      const items = await this.credentials.list(tx, workspaceId, {
        ...filter,
        ...(page ? { skip: page.offset, take: page.pageSize } : {}),
      });
      return {
        items,
        types: summary.types ?? [],
        summary: { total: summary.total, apps: summary.apps, oauth: summary.oauth },
        ...pageFields(total, page),
      };
    });
  }

  async createCredential(actor: Actor, workspaceId: string, body: CreateCredentialBody) {
    await this.requireAutomationsProduct(workspaceId);
    const id = randomUUID();
    const secretPayload = this.credentialPayload(body);
    const data = { ciphertext: encryptJson(this.credentialSecret, secretPayload) };
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.credentials.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        type: body.type ?? 'generic',
        data,
        createdBy: actor.userId,
      });
    });
    await this.audit(actor, workspaceId, 'credential.created', { type: 'credential', id, name: body.name }, {
      credentialType: body.type ?? 'generic',
    });
    return this.sql.read(async (tx) => {
      const row = await this.credentials.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('Credential', id);
      return row;
    });
  }

  async updateCredential(actor: Actor, workspaceId: string, id: string, body: UpdateCredentialBody) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.credentials.find(tx, workspaceId, id)) === null) {
        throw new NotFoundError('Credential', id);
      }
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.type !== undefined) patch.type = body.type;
      if (
        body.baseUrl !== undefined ||
        body.model !== undefined ||
        body.apiKey !== undefined ||
        body.password !== undefined ||
        body.username !== undefined ||
        body.host !== undefined ||
        body.database !== undefined ||
        body.botToken !== undefined ||
        body.apiSecret !== undefined ||
        body.fromEmail !== undefined ||
        body.fromName !== undefined ||
        body.webhookUrl !== undefined ||
        body.accessToken !== undefined ||
        body.refreshToken !== undefined ||
        body.tokenUrl !== undefined ||
        body.clientId !== undefined ||
        body.clientSecret !== undefined ||
        body.scopes !== undefined
      ) {
        const merged = { ...body };
        patch.data = { ciphertext: encryptJson(this.credentialSecret, this.credentialPayload(merged)) };
      }
      await this.credentials.update(tx, workspaceId, id, patch);
    });
    await this.audit(actor, workspaceId, 'credential.updated', { type: 'credential', id, name: body.name ?? null });
    return this.sql.read(async (tx) => {
      const row = await this.credentials.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('Credential', id);
      return row;
    });
  }

  async deleteCredential(actor: Actor, workspaceId: string, id: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.credentials.find(tx, workspaceId, id)) === null) {
        throw new NotFoundError('Credential', id);
      }
      await this.credentials.softDelete(tx, workspaceId, id);
    });
    await this.audit(actor, workspaceId, 'credential.deleted', { type: 'credential', id });
  }

  async usage(actor: Actor, workspaceId: string) {
    await this.requireAutomationsProduct(workspaceId);
    const snapshot = await this.runMeter(workspaceId);
    return snapshot;
  }

  async templates(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.requireAutomationsProduct(workspaceId);
    const page = requestedPage(query);
    const q = queryText(query.q ?? query.search).toLowerCase();
    const category = queryText(query.category);
    const categories = ['All', ...Array.from(new Set(AUTOMATION_TEMPLATES.map((t) => t.category ?? 'General')))];
    const filtered = AUTOMATION_TEMPLATES.filter((t) => {
      if (category && category !== 'All' && (t.category ?? 'General') !== category) return false;
      if (!q) return true;
      return `${t.name} ${t.description} ${(t.apps ?? []).join(' ')}`.toLowerCase().includes(q);
    });
    const items = page ? filtered.slice(page.offset, page.offset + page.pageSize) : filtered;
    return { items, categories, ...pageFields(filtered.length, page) };
  }

  async nodeCatalog(_actor: Actor, workspaceId: string) {
    await this.requireAutomationsProduct(workspaceId);
    const core = [
      {
        type: 'trigger.manual',
        label: 'Manual trigger',
        group: 'Triggers',
        description: 'Start a run from the editor or execute API.',
      },
      {
        type: 'trigger.webhook',
        label: 'Webhook trigger',
        group: 'Triggers',
        description: 'Start when HTTP POST hits the workflow URL.',
      },
      {
        type: 'trigger.schedule',
        label: 'Schedule trigger',
        group: 'Triggers',
        description: 'Start on the workspace interval schedule.',
      },
      {
        type: 'trigger.form',
        label: 'On form submission',
        group: 'Triggers',
        description: 'Start when someone submits the hosted form for this workflow.',
      },
      {
        type: 'trigger.app.event',
        label: 'On app event',
        group: 'Triggers',
        description: 'Start when CRM or Work emits a workspace event you select.',
      },
      {
        type: 'flow.if',
        label: 'If / branch',
        group: 'Flow',
        description: 'Route to true or false branches by field comparison.',
      },
      {
        type: 'flow.switch',
        label: 'Switch',
        group: 'Flow',
        description: 'Route to the first matching rule, or the default branch.',
      },
      {
        type: 'flow.sticky',
        label: 'Sticky note',
        group: 'Flow',
        description: 'Annotate the canvas; notes are not executed.',
      },
      {
        type: 'action.set',
        label: 'Edit Fields (Set)',
        group: 'Data transformation',
        description: 'Modify, add, or remove item fields.',
      },
      {
        type: 'action.data.filter',
        label: 'Filter',
        group: 'Data transformation',
        description: 'Remove items matching a condition.',
      },
      {
        type: 'action.data.limit',
        label: 'Limit',
        group: 'Data transformation',
        description: 'Restrict the number of items.',
      },
      {
        type: 'action.data.removeDuplicates',
        label: 'Remove Duplicates',
        group: 'Data transformation',
        description: 'Delete items with matching field values.',
      },
      {
        type: 'action.data.splitOut',
        label: 'Split Out',
        group: 'Data transformation',
        description: 'Turn a list inside item(s) into separate items.',
      },
      {
        type: 'action.data.aggregate',
        label: 'Aggregate',
        group: 'Data transformation',
        description: 'Combine a field from many items into a list in a single item.',
      },
      {
        type: 'action.data.summarize',
        label: 'Summarize',
        group: 'Data transformation',
        description: 'Sum, count, max, etc. across items.',
      },
      {
        type: 'action.data.renameKeys',
        label: 'Rename Keys',
        group: 'Data transformation',
        description: 'Update item field names.',
      },
      {
        type: 'action.data.sort',
        label: 'Sort',
        group: 'Data transformation',
        description: 'Change items order.',
      },
      {
        type: 'action.data.markdown',
        label: 'Markdown / HTML',
        group: 'Data transformation',
        description: 'Convert data between Markdown, HTML, and plain text.',
      },
      {
        type: 'action.json.parse',
        label: 'Parse JSON',
        group: 'Data transformation',
        description: 'Parse a JSON string into the run payload.',
      },
      {
        type: 'action.json.stringify',
        label: 'Stringify JSON',
        group: 'Data transformation',
        description: 'Serialize a value from the payload to a JSON string.',
      },
      {
        type: 'action.util.pick',
        label: 'Pick fields',
        group: 'Data transformation',
        description: 'Keep only selected keys on the payload.',
      },
      {
        type: 'action.util.omit',
        label: 'Omit fields',
        group: 'Data transformation',
        description: 'Remove keys from the payload.',
      },
      {
        type: 'action.crypto.hash',
        label: 'Crypto (Hash)',
        group: 'Data transformation',
        description: 'SHA-256 or SHA-512 cryptographic utilities.',
      },
      {
        type: 'action.crypto.uuid',
        label: 'Generate UUID',
        group: 'Data transformation',
        description: 'Add a random UUID v4 to the payload.',
      },
      {
        type: 'action.crypto.base64',
        label: 'Base64',
        group: 'Data transformation',
        description: 'Encode or decode text with base64.',
      },
      {
        type: 'action.date.now',
        label: 'Date & Time',
        group: 'Data transformation',
        description: 'Manipulate date and time values.',
      },
      {
        type: 'action.code',
        label: 'Code',
        group: 'Core',
        description: 'Run custom JavaScript code (sandboxed, 250ms).',
      },
      {
        type: 'flow.merge',
        label: 'Merge',
        group: 'Flow',
        description: 'Merges data of multiple streams once data from both is available.',
      },
      {
        type: 'flow.loop',
        label: 'Loop Over Items (Split in Batches)',
        group: 'Flow',
        description: 'Split data into batches and iterate over each batch.',
      },
      {
        type: 'flow.executeWorkflow',
        label: 'Execute Sub-workflow',
        group: 'Flow',
        description: 'Run another workflow in this workspace and merge its output.',
      },
      {
        type: 'trigger.subworkflow',
        label: 'When called by another workflow',
        group: 'Triggers',
        description: 'Start when another workflow runs this one as a sub-workflow.',
      },
      {
        type: 'trigger.error',
        label: 'When a workflow fails',
        group: 'Triggers',
        description: 'Error handler: start when a workflow that points here in its settings fails.',
      },
      {
        type: 'action.data.compression',
        label: 'Compression',
        group: 'Data transformation',
        description: 'Compress text to gzip (base64) or decompress it.',
      },
      {
        type: 'action.data.xml',
        label: 'XML',
        group: 'Data transformation',
        description: 'Convert data from and to XML.',
      },
      {
        type: 'flow.compareDatasets',
        label: 'Compare Datasets',
        group: 'Flow',
        description: 'Compare two inputs for changes.',
      },
      {
        type: 'flow.stopAndError',
        label: 'Stop and Error',
        group: 'Flow',
        description: 'Throw an error in the workflow.',
      },
      {
        type: 'flow.noop',
        label: 'No Operation, do nothing',
        group: 'Core',
        description: 'Pass data through unchanged.',
      },
      {
        type: 'action.delay',
        label: 'Wait',
        group: 'Flow',
        description: 'Wait before continuing with execution.',
      },
      {
        type: 'action.http',
        label: 'HTTP Request',
        group: 'Core',
        description: 'Makes an HTTP request and returns the response data.',
      },
      {
        type: 'core.respondToWebhook',
        label: 'Respond to Webhook',
        group: 'Core',
        description: 'Returns custom status and body data for Webhook runs.',
      },
      {
        type: 'core.executionData',
        label: 'Execution Data',
        group: 'Core',
        description: 'Add execution data tags for search.',
      },
      {
        type: 'core.dataTable',
        label: 'Data table',
        group: 'Core',
        description: 'Insert, list, update, or delete rows in a workspace data table.',
      },
      {
        type: 'core.form',
        label: 'Form',
        group: 'Core',
        description: 'Validate and shape submitted form fields on the run payload.',
      },
      {
        type: 'human.approval',
        label: 'Approval & Human Input',
        group: 'Human in the loop',
        description: 'Wait for an approval decision and route to Approved or Rejected.',
      },
      {
        type: 'human.telegramApproval',
        label: 'Telegram approval',
        group: 'Human in the loop',
        description: 'Pause the run and send Approve/Reject buttons in Telegram; resume when tapped.',
      },
      {
        type: 'human.emailApproval',
        label: 'Email approval',
        group: 'Human in the loop',
        description: 'Pause the run and email signed approve/reject links to a recipient.',
      },
      {
        type: 'ai.agent',
        label: 'AI Agent',
        group: 'AI',
        description: 'Generates an action plan and executes it with workflow context.',
      },
      {
        type: 'ai.transform',
        label: 'AI Transform',
        group: 'AI',
        description: 'Modify data based on instructions written in plain English.',
      },
      {
        type: 'action.db.postgres',
        label: 'Postgres',
        group: 'Action in an app',
        description: 'Run a parameterized SQL query against an external Postgres database.',
      },
      {
        type: 'action.db.mysql',
        label: 'MySQL',
        group: 'Action in an app',
        description: 'Run a parameterized SQL query against an external MySQL database.',
      },
      {
        type: 'action.msg.sendEmail',
        label: 'Send email',
        group: 'Action in an app',
        description: 'Send email through an SMTP credential.',
      },
      {
        type: 'action.msg.slack',
        label: 'Post to Slack',
        group: 'Action in an app',
        description: 'Post a message to a Slack incoming webhook.',
      },
      {
        type: 'action.msg.discord',
        label: 'Post to Discord',
        group: 'Action in an app',
        description: 'Post a message to a Discord incoming webhook.',
      },
      {
        type: 'ai.chain.summarize',
        label: 'Summarize text',
        group: 'AI',
        description: 'Summarize long text with an AI model credential.',
      },
      {
        type: 'ai.chain.sentiment',
        label: 'Sentiment',
        group: 'AI',
        description: 'Classify sentiment of text with an AI model credential.',
      },
      {
        type: 'ai.chain.extract',
        label: 'Extract fields',
        group: 'AI',
        description: 'Pull structured JSON from text using instructions and an AI model.',
      },
      {
        type: 'action.telegram.sendMessage',
        label: 'Telegram',
        group: 'Action in an app',
        description: 'Send a message or wait for response with a workspace bot token.',
      },
      { type: 'flow.filter', label: 'Filter (only continue if)', group: 'Flow', description: 'Stop this branch quietly unless conditions match.' },
      { type: 'flow.dedupe', label: 'Only new items', group: 'Flow', description: 'Remember keys across runs and skip ones already seen.' },
      { type: 'flow.lookup', label: 'Lookup table', group: 'Flow', description: 'Map a value to another using a small table.' },
      { type: 'flow.rateLimit', label: 'Rate limit', group: 'Flow', description: 'Allow at most N runs per time window.' },
      { type: 'action.storage', label: 'Storage', group: 'Data transformation', description: 'Get, set, increment or append workspace key-value data.' },
      { type: 'action.digest', label: 'Digest', group: 'Data transformation', description: 'Collect items and release them together by count or age.' },
      { type: 'action.format.text', label: 'Format text', group: 'Data transformation', description: 'Case, trim, extract email/URL/number, split, slugify and more.' },
      { type: 'action.format.number', label: 'Format number', group: 'Data transformation', description: 'Formulas, rounding, currency and percentages.' },
      { type: 'action.format.date', label: 'Format date', group: 'Data transformation', description: 'Format, add, subtract, diff, time zones and business days.' },
      { type: 'action.validate', label: 'Validate data', group: 'Data transformation', description: 'Check required fields, emails, URLs and ranges; route invalid data.' },
      { type: 'action.rss.read', label: 'Read RSS feed', group: 'Action in an app', description: 'Fetch RSS or Atom items, optionally only new ones.' },
      { type: 'ai.chain.classify', label: 'Classify text', group: 'AI', description: 'Pick a category with AI and route to a branch per category.' },
      { type: 'ai.chain.translate', label: 'Translate', group: 'AI', description: 'Translate text into another language with AI.' },
      { type: 'trigger.poll', label: 'Poll HTTP', group: 'Triggers', description: 'Fetch a URL on a schedule and start only when the payload changes.' },
      { type: 'action.graphql', label: 'GraphQL', group: 'Core', description: 'Run a GraphQL query or mutation against an HTTP endpoint.' },
      { type: 'action.crypto.hmac', label: 'HMAC sign', group: 'Data transformation', description: 'Sign a payload with HMAC SHA-256 or SHA-512.' },
      { type: 'action.crypto.jwt', label: 'JWT', group: 'Data transformation', description: 'Create or decode a signed JWT.' },
      { type: 'action.custom.call', label: 'Custom connector', group: 'Action in an app', description: 'Call an operation on a workspace custom connector.' },
      { type: 'human.slackApproval', label: 'Slack approval', group: 'Human in the loop', description: 'Pause the run and post an approval request; resume from the inbox.' },
      { type: 'human.waitCallback', label: 'Wait for callback', group: 'Human in the loop', description: 'Pause until an external system POSTs to the resume URL.' },
      { type: 'action.csv.parse', label: 'Parse CSV', group: 'Data transformation', description: 'Turn CSV text into rows.' },
      { type: 'action.csv.stringify', label: 'CSV stringify', group: 'Data transformation', description: 'Turn rows into CSV text.' },
      { type: 'action.html.extract', label: 'Extract HTML', group: 'Data transformation', description: 'Pull text, links, emails or CSS-like matches from HTML.' },
    ];
    const enabled = await this.enabledProductSet(workspaceId);
    const connectors = connectorNodesForProducts(enabled).map((n) => ({
      type: n.type,
      label: n.label,
      group: n.group,
      description:
        n.type === 'action.crm.createLead'
          ? 'Create a CRM lead when the CRM module is licensed.'
          : 'Create a Work task when the Work module is licensed.',
    }));
    return { nodes: [...core, ...connectors, ...appNodeCatalog()] };
  }

  /* ── Phase 1: Dashboard ─────────────────────────────────────── */

  async dashboardStats(actor: Actor, workspaceId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const workflowCounts = await this.workflows.countByStatus(tx, workspaceId);
      const executionCounts = await this.executions.countByStatus(tx, workspaceId);
      const successRate =
        executionCounts.total > 0
          ? Math.round((executionCounts.success / executionCounts.total) * 10000) / 100
          : 0;
      const recentExecutions = await this.executions.list(tx, workspaceId, null, 5, 0);
      const recentWorkflows = await this.workflows.list(tx, workspaceId, 5, 0);
      return {
        totalWorkflows: workflowCounts.total,
        activeWorkflows: workflowCounts.active,
        inactiveWorkflows: workflowCounts.total - workflowCounts.active,
        totalExecutions: executionCounts.total,
        successfulExecutions: executionCounts.success,
        failedExecutions: executionCounts.error,
        successRate,
        recentExecutions: recentExecutions.items,
        recentWorkflows: recentWorkflows.items,
      };
    });
  }

  /* ── Phase 1: Folders ──────────────────────────────────────── */

  async listFolders(actor: Actor, workspaceId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const items = await this.folders.list(tx, workspaceId);
      return { items };
    });
  }

  async createFolder(actor: Actor, workspaceId: string, input: CreateFolderBody) {
    await this.requireAutomationsProduct(workspaceId);
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.folders.insert(tx, id, workspaceId, input.name, input.parentId ?? null, 0, actor.userId);
    });
    return this.sql.read(async (tx) => {
      const row = await this.folders.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('Folder', id);
      return row;
    });
  }

  async updateFolder(actor: Actor, workspaceId: string, folderId: string, input: UpdateFolderBody) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.folders.find(tx, workspaceId, folderId);
      if (!existing) throw new NotFoundError('Folder', folderId);
      await this.folders.update(
        tx,
        workspaceId,
        folderId,
        input.name ?? existing.name,
        input.parentId !== undefined ? input.parentId : existing.parentId,
        input.sortOrder ?? existing.sortOrder,
      );
    });
    return this.sql.read(async (tx) => {
      const row = await this.folders.find(tx, workspaceId, folderId);
      if (!row) throw new NotFoundError('Folder', folderId);
      return row;
    });
  }

  async deleteFolder(actor: Actor, workspaceId: string, folderId: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.folders.find(tx, workspaceId, folderId);
      if (!existing) throw new NotFoundError('Folder', folderId);
      await this.folders.softDelete(tx, workspaceId, folderId);
    });
  }

  /* ── Phase 1: Tags ─────────────────────────────────────────── */

  async listTags(actor: Actor, workspaceId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const items = await this.tags.list(tx, workspaceId);
      return { items };
    });
  }

  async createTag(actor: Actor, workspaceId: string, input: CreateTagBody) {
    await this.requireAutomationsProduct(workspaceId);
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.tags.insert(tx, id, workspaceId, input.name, input.color ?? '#6366f1');
    });
    return this.sql.read(async (tx) => {
      const row = await this.tags.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('Tag', id);
      return row;
    });
  }

  async updateTag(actor: Actor, workspaceId: string, tagId: string, input: UpdateTagBody) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.tags.find(tx, workspaceId, tagId);
      if (!existing) throw new NotFoundError('Tag', tagId);
      await this.tags.update(
        tx,
        workspaceId,
        tagId,
        input.name ?? existing.name,
        input.color ?? existing.color,
      );
    });
    return this.sql.read(async (tx) => {
      const row = await this.tags.find(tx, workspaceId, tagId);
      if (!row) throw new NotFoundError('Tag', tagId);
      return row;
    });
  }

  async deleteTag(actor: Actor, workspaceId: string, tagId: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.tags.find(tx, workspaceId, tagId);
      if (!existing) throw new NotFoundError('Tag', tagId);
      await this.tags.delete(tx, workspaceId, tagId);
    });
  }

  async addTagToWorkflow(actor: Actor, workspaceId: string, workflowId: string, tagId: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const wf = await this.workflows.find(tx, workspaceId, workflowId);
      if (!wf) throw new NotFoundError('Workflow', workflowId);
      const tag = await this.tags.find(tx, workspaceId, tagId);
      if (!tag) throw new NotFoundError('Tag', tagId);
      await this.tags.linkWorkflow(tx, workflowId, tagId);
    });
  }

  async removeTagFromWorkflow(actor: Actor, workspaceId: string, workflowId: string, tagId: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.tags.unlinkWorkflow(tx, workflowId, tagId);
    });
  }

  /* ── Phase 1: Versions ─────────────────────────────────────── */

  async publishVersion(actor: Actor, workspaceId: string, workflowId: string, comment: string | null) {
    await this.requireAutomationsProduct(workspaceId);
    const versionId = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const wf = await this.workflows.find(tx, workspaceId, workflowId);
      if (!wf) throw new NotFoundError('Workflow', workflowId);
      const versionNumber = await this.versions.nextVersionNumber(tx, workflowId);
      const graphStr = JSON.stringify(wf.graph);
      const checksum = createHash('sha256').update(graphStr).digest('hex');
      await this.versions.insert(
        tx,
        versionId,
        workflowId,
        versionNumber,
        wf.graph,
        wf.settings,
        {},
        checksum,
        comment,
        actor.userId,
      );
      await this.workflows.setActiveVersionId(tx, workspaceId, workflowId, versionId);
    });
    await this.audit(actor, workspaceId, 'workflow.published', { type: 'workflow', id: workflowId }, {
      versionId,
      comment,
    });
    return this.sql.read(async (tx) => {
      const row = await this.versions.find(tx, workflowId, versionId);
      if (!row) throw new NotFoundError('Version', versionId);
      return row;
    });
  }

  async listVersions(actor: Actor, workspaceId: string, workflowId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const wf = await this.workflows.find(tx, workspaceId, workflowId);
      if (!wf) throw new NotFoundError('Workflow', workflowId);
      const items = await this.versions.listForWorkflow(tx, workflowId);
      return { items };
    });
  }

  async getVersion(actor: Actor, workspaceId: string, workflowId: string, versionId: string) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const wf = await this.workflows.find(tx, workspaceId, workflowId);
      if (!wf) throw new NotFoundError('Workflow', workflowId);
      const row = await this.versions.find(tx, workflowId, versionId);
      if (!row) throw new NotFoundError('Version', versionId);
      return row;
    });
  }

  async restoreVersion(actor: Actor, workspaceId: string, workflowId: string, versionId: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const wf = await this.workflows.find(tx, workspaceId, workflowId);
      if (!wf) throw new NotFoundError('Workflow', workflowId);
      const version = await this.versions.find(tx, workflowId, versionId);
      if (!version) throw new NotFoundError('Version', versionId);
      await this.workflows.update(tx, workspaceId, workflowId, {
        graph: version.graph,
        settings: version.settings,
        updatedBy: actor.userId,
      });
      await this.workflows.setActiveVersionId(tx, workspaceId, workflowId, versionId);
    });
    await this.audit(actor, workspaceId, 'workflow.restored', { type: 'workflow', id: workflowId }, { versionId });
    return this.getWorkflow(actor, workspaceId, workflowId);
  }

  /* ── Phase 1: Filtered list & bulk operations ──────────────── */

  async listWorkflowsFiltered(
    actor: Actor,
    workspaceId: string,
    params: {
      search?: string;
      status?: string;
      folderId?: string;
      tagId?: string;
      sortBy?: string;
      sortDir?: string;
      page?: number;
      pageSize?: number;
    },
  ) {
    await this.requireAutomationsProduct(workspaceId);
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.workflows.listFiltered(tx, workspaceId, params);
    });
  }

  async bulkUpdateWorkflowStatus(
    actor: Actor,
    workspaceId: string,
    workflowIds: string[],
    action: 'activate' | 'deactivate' | 'archive',
  ) {
    await this.requireAutomationsProduct(workspaceId);
    const statusMap = { activate: 'active', deactivate: 'draft', archive: 'archived' } as const;
    const status = statusMap[action];
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.workflows.bulkUpdateStatus(tx, workspaceId, workflowIds, status);
    });
    await this.audit(actor, workspaceId, `workflows.bulk_${action}`, { type: 'workflow' }, { workflowIds });
  }

  async bulkDeleteWorkflows(actor: Actor, workspaceId: string, workflowIds: string[]) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.workflows.bulkDelete(tx, workspaceId, workflowIds);
    });
    await this.audit(actor, workspaceId, 'workflows.bulk_delete', { type: 'workflow' }, { workflowIds });
  }

  private credentialPayload(body: Partial<CreateCredentialBody>): Record<string, unknown> {
    const type = body.type ?? 'apiKey';
    if (type.startsWith('app:')) {
      return {
        type,
        apiKey: body.apiKey ?? '',
        apiSecret: body.apiSecret ?? '',
        username: body.username ?? '',
        password: body.password ?? '',
        baseUrl: body.baseUrl ?? '',
      };
    }
    if (type === 'basic') {
      return { type: 'basic', username: body.username ?? '', password: body.password ?? '' };
    }
    if (type === 'postgres' || type === 'mysql') {
      return {
        type,
        host: body.host ?? '',
        port: body.port ?? (type === 'mysql' ? 3306 : 5432),
        database: body.database ?? '',
        user: body.username ?? '',
        password: body.password ?? '',
        ssl: body.ssl === true,
      };
    }
    if (type === 'smtp') {
      return {
        type: 'smtp',
        host: body.host ?? '',
        port: body.port ?? 587,
        secure: body.ssl === true,
        user: body.username ?? '',
        password: body.password ?? '',
        fromEmail: body.fromEmail ?? body.username ?? '',
        fromName: body.fromName ?? '',
      };
    }
    if (type === 'slackWebhook') {
      return { type: 'slackWebhook', webhookUrl: body.webhookUrl ?? '' };
    }
    if (type === 'discordWebhook') {
      return { type: 'discordWebhook', webhookUrl: body.webhookUrl ?? '' };
    }
    if (type === 'telegramBot') {
      return { type: 'telegramBot', botToken: body.botToken ?? '' };
    }
    if (type === 'aiModel') {
      return {
        type: 'aiModel',
        baseUrl: body.baseUrl ?? '',
        apiKey: body.apiKey ?? '',
        model: body.model ?? '',
      };
    }
    if (type === 'oauth2') {
      return {
        type: 'oauth2',
        accessToken: body.accessToken ?? body.apiKey ?? '',
        refreshToken: body.refreshToken ?? '',
        tokenUrl: body.tokenUrl ?? '',
        clientId: body.clientId ?? '',
        clientSecret: body.clientSecret ?? '',
        scopes: body.scopes ?? '',
        expiresAt: body.expiresAt ?? '',
      };
    }
    return {
      type: 'apiKey',
      headerName: body.headerName ?? 'Authorization',
      apiKey: body.apiKey ?? '',
    };
  }

  async testCredential(actor: Actor, workspaceId: string, id: string) {
    await this.requireAutomationsProduct(workspaceId);
    await this.sql.read(async (tx) => this.requireMember(tx, actor, workspaceId));
    const secret = await this.resolveCredentialSecret(workspaceId, id);
    if (!secret) throw new NotFoundError('Credential', id);

    if (secret.type === 'slackWebhook') {
      const { slackWebhookFromSecret, testSlackWebhook } = await import('./automation-slack.js');
      const url = slackWebhookFromSecret(secret);
      if (!url) throw new AuthorizationError('AUT_CRED_INCOMPLETE', 'Slack webhook URL is required.');
      await testSlackWebhook(url);
      return { ok: true, message: 'Slack webhook accepted the test message' };
    }
    if (secret.type === 'discordWebhook') {
      const { discordWebhookFromSecret, testDiscordWebhook } = await import('./automation-discord.js');
      const url = discordWebhookFromSecret(secret);
      if (!url) throw new AuthorizationError('AUT_CRED_INCOMPLETE', 'Discord webhook URL is required.');
      await testDiscordWebhook(url);
      return { ok: true, message: 'Discord webhook accepted the test message' };
    }
    if (secret.type === 'mysql') {
      const { testMysqlConnection, mysqlCredFromSecret } = await import('./automation-mysql.js');
      const cred = mysqlCredFromSecret(secret);
      if (!cred) throw new AuthorizationError('AUT_CRED_INCOMPLETE', 'Host, database, and user are required.');
      await testMysqlConnection(cred);
      return { ok: true, message: 'MySQL connection succeeded' };
    }
    if (secret.type === 'smtp') {
      const { smtpCredFromSecret, testSmtpConnection } = await import('./automation-email.js');
      const cred = smtpCredFromSecret(secret);
      if (!cred) throw new AuthorizationError('AUT_CRED_INCOMPLETE', 'SMTP host and from address are required.');
      await testSmtpConnection(cred);
      return { ok: true, message: 'SMTP connection verified' };
    }
    if (secret.type === 'postgres') {
      const { testPostgresConnection } = await import('./automation-external-db.js');
      const host = typeof secret.host === 'string' ? secret.host : '';
      const database = typeof secret.database === 'string' ? secret.database : '';
      const user = typeof secret.user === 'string' ? secret.user : '';
      const password = typeof secret.password === 'string' ? secret.password : '';
      await testPostgresConnection({
        host,
        port: typeof secret.port === 'number' ? secret.port : Number(secret.port ?? 5432),
        database,
        user,
        password,
        ssl: secret.ssl === true,
      });
      return { ok: true, message: 'Database connection succeeded' };
    }
    if (secret.type === 'telegramBot' && typeof secret.botToken === 'string') {
      const { telegramGetMe, telegramSetWebhook } = await import('./automation-telegram.js');
      const me = await telegramGetMe(secret.botToken);
      const hookUrl = `${this.apiPublicOrigin.replace(/\/$/, '')}/api/v1/workspaces/${workspaceId}/automations/telegram/${id}/webhook`;
      await telegramSetWebhook(secret.botToken, hookUrl);
      return {
        ok: true,
        message: me.username
          ? `Connected as @${me.username}. Webhook registered for approval buttons.`
          : 'Bot token is valid; webhook registered.',
      };
    }
    if (secret.type === 'aiModel') {
      const cred = aiCredFromSecret(secret);
      if (!cred) throw new AuthorizationError('AUT_CRED_INCOMPLETE', 'Base URL and model are required.');
      const reply = await testAiModel(cred);
      return { ok: true, message: `Model replied: ${reply}` };
    }
    if (secret.type === 'apiKey' || secret.type === 'basic') {
      return { ok: true, message: 'Credential stored; HTTP steps will apply it on the next request.' };
    }
    if (secret.type === 'oauth2') {
      const token = await oauthAccessToken(secret);
      if (!token) throw new AuthorizationError('AUT_CRED_INCOMPLETE', 'OAuth2 needs an access token or a token URL with client credentials.');
      return { ok: true, message: 'OAuth2 token is ready for HTTP and GraphQL steps.' };
    }
    return { ok: true, message: 'Credential is stored.' };
  }

  private async notifyExternalApprovalWait(
    workspaceId: string,
    executionId: string,
    graph: WorkflowGraph,
    waiting: ExecutionWaitState,
  ) {
    if (waiting.nodeType !== 'human.telegramApproval' && waiting.nodeType !== 'human.emailApproval') {
      return;
    }
    await dispatchExternalApprovalNotifications({
      workspaceId,
      executionId,
      graph,
      waiting,
      resolveCredential: (credentialId) => this.resolveCredentialSecret(workspaceId, credentialId),
      apiPublicOrigin: this.apiPublicOrigin,
      tokenSecret: this.credentialSecret,
    });
  }

  approvalLinkRedirectHtml(decision: 'approved' | 'rejected'): string {
    const label = decision === 'approved' ? 'Approved' : 'Rejected';
    const desk = `${this.frontendUrl.replace(/\/$/, '')}`;
    return `<!DOCTYPE html><html><head><meta charset="utf-8"/><title>${label}</title></head><body><p>Decision recorded: ${label}.</p><p>You can close this tab or return to <a href="${desk}">Holqen</a>.</p></body></html>`;
  }

  private async persistResult(
    workspaceId: string,
    workflowId: string,
    executionId: string,
    result: ExecuteGraphResult,
    durationMs?: number,
  ) {
    const status = result.error ? 'error' : result.waiting ? 'waiting' : 'success';
    const keys = this.ops ? await this.ops.redactKeys(workspaceId) : [];
    const runData = {
      logs: redactValue(result.logs, keys),
      output: redactValue(result.context.json, keys),
      ...(result.waiting ? { waiting: result.waiting } : {}),
    };
    if (result.waiting?.nodeType === 'human.waitCallback' && this.scale) {
      const issued = await this.scale.issueWaitToken(workspaceId, executionId, result.waiting.nodeId, this.apiPublicOrigin);
      (runData as Record<string, unknown>).callbackUrl = issued.callbackUrl;
      result.context.json.callbackUrl = issued.callbackUrl;
      (runData as { output: unknown }).output = redactValue(result.context.json, keys);
    }
    await this.sql.run(async (tx) => {
      await this.executions.finish(tx, workspaceId, executionId, {
        status,
        runData: runData as Record<string, unknown>,
        errorMessage: result.error ?? null,
      });
      if (durationMs !== undefined) {
        await this.executions.setDurationMs(tx, workspaceId, executionId, durationMs);
      }
      if (status === 'success' || status === 'error') {
        await this.workflows.incrementExecutionCount(tx, workspaceId, workflowId, status === 'success');
      }
    });
    if (this.ops && (status === 'success' || status === 'error')) {
      const wf = await this.sql.read((tx) => this.workflows.find(tx, workspaceId, workflowId));
      void this.ops
        .onRunFinished({
          workspaceId,
          workflowId,
          workflowName: wf?.name ?? '',
          executionId,
          status,
          error: result.error ?? null,
          failedNodeId: result.failedNodeId ?? null,
          durationMs,
        })
        .catch(() => undefined);
    }
  }

  private async executorDeps(
    workspaceId: string,
    startedBy: string | null,
    depth: number,
    workflowId?: string,
  ): Promise<AutomationExecutorDeps> {
    const enabled = await this.enabledProductSet(workspaceId);
    const connectorDeps = buildConnectorExecutorDeps(workspaceId, enabled, (fn) => this.sql.run(fn), startedBy);
    const kv = this.kv;
    return {
      workspaceId,
      workflowId,
      ...connectorDeps,
      kv: {
        get: (ns, key) => this.sql.read((tx) => kv.get(tx, workspaceId, ns, key)),
        set: (ns, key, value, ttl) => this.sql.run((tx) => kv.set(tx, workspaceId, ns, key, value, ttl ?? null)),
        delete: (ns, key) => this.sql.run((tx) => kv.delete(tx, workspaceId, ns, key)),
        increment: (ns, key, by, ttl) => this.sql.run((tx) => kv.increment(tx, workspaceId, ns, key, by, ttl ?? null)),
        append: (ns, key, value, max) => this.sql.run((tx) => kv.append(tx, workspaceId, ns, key, value, max ?? 1000)),
      },
      resolveCredential: (credentialId) => this.resolveCredentialSecret(workspaceId, credentialId),
      runCustomConnector: this.ops
        ? (connectorId, operationKey, payload) =>
            this.ops!.runCustomConnector(workspaceId, connectorId, operationKey, payload, (id) =>
              this.resolveCredentialSecret(workspaceId, id),
            )
        : undefined,
      dataTable: {
        insertRow: async (tableId, data) =>
          this.sql.run(async (tx) => {
            const table = await this.dataTables.find(tx, workspaceId, tableId);
            if (!table) throw new Error('Data table not found in this workspace');
            return this.dataTables.insertRow(tx, tableId, data);
          }),
        listRows: async (tableId, limit) =>
          this.sql.read(async (tx) => {
            const table = await this.dataTables.find(tx, workspaceId, tableId);
            if (!table) throw new Error('Data table not found in this workspace');
            const { items } = await this.dataTables.listRows(tx, tableId, limit, 0);
            return items;
          }),
        getRow: async (tableId, rowId) =>
          this.sql.read(async (tx) => {
            const table = await this.dataTables.find(tx, workspaceId, tableId);
            if (!table) throw new Error('Data table not found in this workspace');
            const row = await this.dataTables.getRow(tx, tableId, rowId);
            if (!row) throw new Error('Row not found in data table');
            return row;
          }),
        updateRow: async (tableId, rowId, data) =>
          this.sql.run(async (tx) => {
            const table = await this.dataTables.find(tx, workspaceId, tableId);
            if (!table) throw new Error('Data table not found in this workspace');
            const row = await this.dataTables.updateRow(tx, tableId, rowId, data);
            if (!row) throw new Error('Row not found in data table');
            return row;
          }),
        deleteRow: async (tableId, rowId) =>
          this.sql.run(async (tx) => {
            const table = await this.dataTables.find(tx, workspaceId, tableId);
            if (!table) throw new Error('Data table not found in this workspace');
            return this.dataTables.deleteRow(tx, tableId, rowId);
          }),
      },
      runSubWorkflow: async (workflowId, payload) => {
        if (depth >= MAX_SUBWORKFLOW_DEPTH) {
          throw new Error(`Sub-workflows can nest at most ${MAX_SUBWORKFLOW_DEPTH} levels`);
        }
        const child = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, workflowId));
        if (!child) throw new Error('Sub-workflow not found in this workspace');
        const result = await executeWorkflowGraph(
          child.graph as WorkflowGraph,
          payload,
          await this.executorDeps(workspaceId, startedBy, depth + 1, child.id),
          { mode: 'subworkflow', workflow: { id: child.id, name: child.name }, variables: await this.variableMap(workspaceId) },
        );
        if (result.error) throw new Error(`Sub-workflow "${child.name}" failed: ${result.error}`);
        if (result.waiting) throw new Error(`Sub-workflow "${child.name}" cannot pause for approval`);
        return result.context.json;
      },
    };
  }

  /**
   * Hands a failed production run to the workflow chosen in `settings.errorWorkflowId`.
   * Manual test runs are skipped so editing a workflow never pages anyone.
   */
  private async runErrorWorkflow(
    workspaceId: string,
    workflowId: string,
    executionId: string,
    mode: string,
    result: ExecuteGraphResult,
  ) {
    if (mode === 'manual' || mode === 'error') return;
    const failed = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, workflowId));
    const handlerId = failed?.settings?.errorWorkflowId;
    if (!failed || typeof handlerId !== 'string' || !handlerId || handlerId === workflowId) return;
    const handler = await this.sql.read(async (tx) => this.workflows.find(tx, workspaceId, handlerId));
    if (!handler || handler.status === 'archived') return;
    const failedNode = (failed.graph as WorkflowGraph).nodes.find((n) => n.id === result.failedNodeId);
    const failedLabel = failedNode?.data?.label;
    await this.runWorkflow({
      workspaceId,
      workflowId: handler.id,
      workflowName: handler.name,
      graph: handler.graph as WorkflowGraph,
      mode: 'error',
      triggerData: {
        workflow: { id: failed.id, name: failed.name },
        execution: {
          id: executionId,
          mode,
          url: `${this.frontendUrl.replace(/\/$/, '')}/automations/executions/${executionId}`,
        },
        error: {
          message: result.error ?? 'Unknown error',
          nodeId: result.failedNodeId ?? null,
          nodeName: typeof failedLabel === 'string' ? failedLabel : (failedNode?.type ?? null),
        },
        failedAt: new Date().toISOString(),
      },
      startedBy: handler.createdBy,
    });
  }

  private async runWorkflow(input: {
    workspaceId: string;
    workflowId: string;
    workflowName?: string;
    graph: WorkflowGraph;
    mode: ExecutionMode;
    triggerData: Record<string, unknown>;
    startedBy: string | null;
    stopAtNodeId?: string;
    existingExecutionId?: string;
    resumeFrom?: {
      fromNodeId: string;
      context: { items: unknown[]; json: Record<string, unknown> };
      priorLogs: NodeRunLog[];
    };
  }) {
    if (!input.existingExecutionId) {
      await this.assertRunBudget(input.workspaceId);
      if (this.ops) await this.ops.assertConcurrency(input.workspaceId);
    }
    let graph = input.graph;
    if (this.ops) {
      const live = await this.ops.productionGraph(input.workspaceId, input.workflowId, input.mode);
      if (live) graph = live;
      const pins = await this.ops.pinMap(input.workflowId);
      if (Object.keys(pins).length > 0) {
        graph = {
          ...graph,
          nodes: graph.nodes.map((n) =>
            pins[n.id] ? { ...n, data: { ...(n.data ?? {}), pinnedInput: pins[n.id] } } : n,
          ),
        };
      }
    }
    const executionId = input.existingExecutionId ?? randomUUID();
    if (!input.existingExecutionId) {
      await this.sql.run(async (tx) => {
        await this.executions.insert(tx, {
          id: executionId,
          workspaceId: input.workspaceId,
          workflowId: input.workflowId,
          status: 'running',
          mode: input.mode,
          triggerData: input.triggerData,
          runData: {},
          startedBy: input.startedBy,
        });
      });
    }

    const startMs = Date.now();
    const result = await executeWorkflowGraph(
      graph,
      input.triggerData,
      await this.executorDeps(input.workspaceId, input.startedBy, 0, input.workflowId),
      {
        mode: input.mode,
        stopAtNodeId: input.stopAtNodeId,
        resume: input.resumeFrom,
        executionId,
        workflow: { id: input.workflowId, name: input.workflowName ?? '' },
        variables: await this.variableMap(input.workspaceId),
      },
    );
    const durationMs = Date.now() - startMs;

    await this.persistResult(input.workspaceId, input.workflowId, executionId, result, durationMs);
    if (result.error && input.mode !== 'error' && !input.stopAtNodeId) {
      void this.runErrorWorkflow(input.workspaceId, input.workflowId, executionId, input.mode, result).catch(
        () => undefined,
      );
    }
    if (result.waiting) {
      void this.notifyExternalApprovalWait(
        input.workspaceId,
        executionId,
        input.graph,
        result.waiting,
      ).catch(() => undefined);
    }

    return this.sql.read(async (tx) => {
      const row = await this.executions.find(tx, input.workspaceId, executionId);
      if (!row) throw new NotFoundError('Execution', executionId);
      return row;
    });
  }

  private async variableMap(workspaceId: string): Promise<Record<string, string>> {
    return this.sql.read((tx) => this.variableRepo.asMap(tx, workspaceId));
  }

  private async audit(
    actor: Actor | null,
    workspaceId: string,
    action: string,
    entity: { type: string; id?: string | null; name?: string | null },
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await this.sql
      .run((tx) =>
        this.auditRepo.record(tx, {
          workspaceId,
          actorId: actor?.userId ?? null,
          action,
          entityType: entity.type,
          entityId: entity.id ?? null,
          entityName: entity.name ?? null,
          details,
        }),
      )
      .catch(() => undefined);
  }

  private async enabledProductSet(workspaceId: string): Promise<Set<ProductKey>> {
    const keys = await this.workspaceProducts.listProductKeys(workspaceId);
    return new Set(keys);
  }

  private monthStartIso(): string {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  }

  private async runMeter(workspaceId: string) {
    const since = this.monthStartIso();
    const runsThisMonth = await this.sql.read(async (tx) =>
      this.executions.countRunsSince(tx, workspaceId, since),
    );
    const limits = await this.workspaceProducts.limitsFor(workspaceId, 'aut');
    const runsPerMonth = Number(limits.runsPerMonth ?? 25_000);
    return {
      runsThisMonth,
      runsPerMonth,
      periodStart: since,
      remaining: Math.max(0, runsPerMonth - runsThisMonth),
    };
  }

  private async assertRunBudget(workspaceId: string): Promise<void> {
    const meter = await this.runMeter(workspaceId);
    if (meter.runsThisMonth >= meter.runsPerMonth) {
      throw new AuthorizationError(
        'AUT_RUN_LIMIT',
        'Monthly automation run limit reached for this workspace.',
      );
    }
  }

  private async resolveCredentialSecret(workspaceId: string, credentialId: string) {
    const row = await this.sql.read(async (tx) => this.credentials.findSecret(tx, workspaceId, credentialId));
    if (!row) return null;
    const ciphertext = row.data?.ciphertext;
    if (typeof ciphertext !== 'string') return null;
    try {
      return decryptJson(this.credentialSecret, ciphertext);
    } catch {
      return null;
    }
  }

  private async syncEventSubscriptions(
    workspaceId: string,
    workflowId: string,
    graph: WorkflowGraph,
    status: string,
  ): Promise<void> {
    const keys = appEventKeysFromGraph(graph);
    await this.sql.run(async (tx) => {
      if (status !== 'active' || keys.length === 0) {
        await this.eventSubs.deleteForWorkflow(tx, workflowId);
        return;
      }
      await this.eventSubs.replaceForWorkflow(tx, workspaceId, workflowId, keys);
    });
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}
