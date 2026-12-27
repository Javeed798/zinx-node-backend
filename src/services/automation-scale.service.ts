import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { EvalCaseBody, EvalDatasetBody } from '../dtos/automation-scale.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AutomationScaleRepository } from '../repositories/automation-scale.repository.js';
import { AutomationWorkflowRepository } from '../repositories/automation.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';
import type { AutomationService } from './automation.service.js';
import { expectedSubsetMatch } from './automation-data-nodes.js';
import type { AutomationOpsService } from './automation-ops.service.js';
import type { WorkspaceProductService } from './workspace-product.service.js';

export class AutomationScaleService {
  private readonly repo = new AutomationScaleRepository();
  private readonly workflows = new AutomationWorkflowRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly workspaceProducts: WorkspaceProductService,
    private readonly automations: AutomationService,
    private readonly ops: AutomationOpsService,
  ) {}

  private async guard(actor: Actor, workspaceId: string) {
    await this.workspaceProducts.requireEnabled(workspaceId, 'aut');
    await this.sql.read(async (tx) => this.requireMember(tx, actor, workspaceId));
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }

  async listDatasets(actor: Actor, workspaceId: string, workflowId: string) {
    await this.guard(actor, workspaceId);
    const datasets = await this.repo.listDatasets(workspaceId, workflowId);
    const items = [];
    for (const dataset of datasets) {
      const cases = await this.repo.listCases(dataset.id);
      items.push({
        id: dataset.id,
        name: dataset.name,
        workflowId: dataset.workflowId,
        caseCount: cases.length,
        updatedAt: dataset.updatedAt.toISOString(),
        cases: cases.map((c) => ({
          id: c.id,
          name: c.name,
          triggerData: c.triggerData as Record<string, unknown>,
          expected: c.expected as Record<string, unknown>,
        })),
      });
    }
    const runs = await this.repo.listEvalRuns(workspaceId, workflowId);
    return {
      items,
      runs: runs.map((r) => ({
        id: r.id,
        datasetId: r.datasetId,
        status: r.status,
        passed: r.passed,
        failed: r.failed,
        results: r.results,
        startedAt: r.startedAt.toISOString(),
        finishedAt: r.finishedAt?.toISOString() ?? null,
      })),
    };
  }

  async createDataset(actor: Actor, workspaceId: string, workflowId: string, body: EvalDatasetBody) {
    await this.guard(actor, workspaceId);
    const wf = await this.sql.read((tx) => this.workflows.find(tx, workspaceId, workflowId));
    if (!wf) throw new NotFoundError('Workflow', workflowId);
    const id = randomUUID();
    const now = new Date();
    await this.repo.insertDataset({
      id,
      workspaceId,
      workflowId,
      name: body.name,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    });
    return { id, name: body.name, workflowId, caseCount: 0, cases: [], updatedAt: now.toISOString() };
  }

  async deleteDataset(actor: Actor, workspaceId: string, datasetId: string) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findDataset(workspaceId, datasetId);
    if (!row) throw new NotFoundError('Dataset', datasetId);
    await this.repo.deleteDataset(workspaceId, datasetId);
    return { ok: true };
  }

  async addCase(actor: Actor, workspaceId: string, datasetId: string, body: EvalCaseBody) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findDataset(workspaceId, datasetId);
    if (!row) throw new NotFoundError('Dataset', datasetId);
    const id = randomUUID();
    await this.repo.insertCase({
      id,
      datasetId,
      name: body.name,
      triggerData: body.triggerData ?? {},
      expected: body.expected ?? {},
      createdAt: new Date(),
    });
    return { id, name: body.name, triggerData: body.triggerData ?? {}, expected: body.expected ?? {} };
  }

  async deleteCase(actor: Actor, workspaceId: string, datasetId: string, caseId: string) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findDataset(workspaceId, datasetId);
    if (!row) throw new NotFoundError('Dataset', datasetId);
    await this.repo.deleteCase(caseId);
    return { ok: true };
  }

  async runDataset(actor: Actor, workspaceId: string, datasetId: string) {
    await this.guard(actor, workspaceId);
    const dataset = await this.repo.findDataset(workspaceId, datasetId);
    if (!dataset) throw new NotFoundError('Dataset', datasetId);
    const cases = await this.repo.listCases(datasetId);
    if (cases.length === 0) throw new AuthorizationError('AUT_EVAL_EMPTY', 'Add at least one evaluation case first.');
    const runId = randomUUID();
    await this.repo.insertEvalRun({
      id: runId,
      workspaceId,
      datasetId,
      workflowId: dataset.workflowId,
      status: 'running',
      passed: 0,
      failed: 0,
      results: [],
      startedBy: actor.userId,
      startedAt: new Date(),
      finishedAt: null,
    });

    const results: {
      caseId: string;
      name: string;
      pass: boolean;
      executionId: string | null;
      error: string | null;
      output: unknown;
    }[] = [];
    let passed = 0;
    let failed = 0;
    for (const item of cases) {
      try {
        const execution = await this.automations.runEvalCase(
          workspaceId,
          dataset.workflowId,
          (item.triggerData ?? {}) as Record<string, unknown>,
          actor.userId,
        );
        const output = (execution.runData as { output?: unknown } | null)?.output ?? {};
        const pass = execution.status === 'success' && expectedSubsetMatch(output, (item.expected ?? {}) as Record<string, unknown>);
        if (pass) passed += 1;
        else failed += 1;
        results.push({
          caseId: item.id,
          name: item.name,
          pass,
          executionId: execution.id,
          error: pass ? null : (execution.errorMessage ?? 'Output did not match the expected fields'),
          output,
        });
      } catch (err) {
        failed += 1;
        results.push({
          caseId: item.id,
          name: item.name,
          pass: false,
          executionId: null,
          error: err instanceof Error ? err.message : String(err),
          output: null,
        });
      }
    }
    const status = failed === 0 ? 'success' : 'error';
    await this.repo.finishEvalRun(runId, { status, passed, failed, results });
    return { id: runId, status, passed, failed, results };
  }

  async listJobs(
    actor: Actor,
    workspaceId: string,
    query: { page?: number; pageSize?: number; status?: string } = {},
  ) {
    await this.guard(actor, workspaceId);
    const [list, counts] = await this.sql.read(async (tx) => [
      await this.repo.listJobs(tx, workspaceId, query),
      await this.repo.jobCounts(tx, workspaceId),
    ]);
    return { items: list.items, total: list.total, counts };
  }

  async drain(actor: Actor, workspaceId: string) {
    await this.guard(actor, workspaceId);
    const ran = await this.automations.drainQueue(8);
    return { ran };
  }

  async issueWaitToken(workspaceId: string, executionId: string, nodeId: string, apiPublicOrigin: string) {
    const token = randomBytes(24).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    await this.repo.insertWaitToken({
      tokenHash,
      workspaceId,
      executionId,
      nodeId,
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
      consumedAt: null,
      createdAt: new Date(),
    });
    return {
      token,
      callbackUrl: `${apiPublicOrigin.replace(/\/$/, '')}/api/v1/workspaces/${workspaceId}/automations/callbacks/${token}`,
    };
  }

  async resumeCallback(workspaceId: string, token: string, payload: Record<string, unknown>) {
    await this.workspaceProducts.requireEnabled(workspaceId, 'aut');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = await this.repo.findWaitToken(tokenHash);
    if (!row || row.workspaceId !== workspaceId) throw new NotFoundError('Callback', token);
    const consumed = await this.sql.run((tx) => this.repo.consumeWaitToken(tx, tokenHash));
    if (!consumed) throw new AuthorizationError('AUT_CALLBACK_USED', 'This callback was already used or expired.');
    return this.automations.resumeWaitCallback(workspaceId, row.executionId, payload);
  }

  async asyncRunsEnabled(workspaceId: string) {
    return (await this.ops.settingsInternal(workspaceId)).asyncRuns;
  }

  async insertQueuedJob(input: { id: string; workspaceId: string; workflowId: string; executionId: string }) {
    await this.repo.insertJob({
      id: input.id,
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      executionId: input.executionId,
      status: 'queued',
      attempts: 0,
      lastError: null,
      claimedAt: null,
      finishedAt: null,
      createdAt: new Date(),
    });
  }

  /** Used by the worker after a claimed job finishes. */
  async finishJob(id: string, status: 'success' | 'error' | 'queued', lastError: string | null) {
    await this.sql.run((tx) => this.repo.finishJob(tx, id, status, lastError));
  }

  async claimJob() {
    return this.sql.run((tx) => this.repo.claimNextJob(tx));
  }
}
