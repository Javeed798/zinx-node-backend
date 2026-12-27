import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type {
  AlertPolicyBody,
  ApiKeyBody,
  CommentBody,
  ConnectorBody,
  OpsSettingsBody,
  PinBody,
  PromoteBody,
  SnippetBody,
  WebhookGuardBody,
} from '../dtos/automation-ops.schema.js';
import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AutomationOpsRepository } from '../repositories/automation-ops.repository.js';
import { AutomationWorkflowRepository } from '../repositories/automation.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { pageFields, queryText, requestedPage, type ListQuery } from '../http/list-page.js';
import type { Actor } from '../types/actor.js';
import type { AutomationService } from './automation.service.js';
import { clientIp, headerValue } from './automation-redact.js';
import type { WorkspaceProductService } from './workspace-product.service.js';

const PRODUCTION_MODES = new Set(['webhook', 'form', 'schedule', 'app-event', 'api', 'mcp']);

export type WebhookInvokeMeta = {
  headers: Record<string, unknown>;
  ip?: string;
  rawBody?: string;
};

export class AutomationOpsService {
  private readonly repo = new AutomationOpsRepository();
  private readonly workflows = new AutomationWorkflowRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly workspaceProducts: WorkspaceProductService,
    private readonly automations: AutomationService,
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

  async settings(actor: Actor, workspaceId: string) {
    await this.guard(actor, workspaceId);
    return this.repo.getSettings(workspaceId);
  }

  async settingsInternal(workspaceId: string) {
    return this.repo.getSettings(workspaceId);
  }

  async saveSettings(actor: Actor, workspaceId: string, body: OpsSettingsBody) {
    await this.guard(actor, workspaceId);
    return this.repo.saveSettings(workspaceId, body, actor.userId);
  }

  async listEnvironments(actor: Actor, workspaceId: string, query: { page?: number; pageSize?: number } = {}) {
    await this.guard(actor, workspaceId);
    await this.ensureEnvironments(workspaceId);
    const environments = await this.repo.listEnvironments(workspaceId);
    const live = await this.repo.listLiveDeployments(workspaceId);
    const paged = query.page
      ? await this.repo.pageDeployments(workspaceId, query.page, query.pageSize ?? 25)
      : { items: await this.repo.listDeployments(workspaceId), total: 0 };
    const deployments = paged.items;
    const total = query.page ? paged.total : deployments.length;
    const pageSize = query.page ? (query.pageSize ?? 25) : Math.max(total, 1);
    return {
      items: environments.map((env) => ({
        id: env.id,
        slug: env.slug,
        name: env.name,
        isProduction: env.isProduction,
        live: live
          .filter((d) => d.environmentId === env.id)
          .reduce<Record<string, { deploymentId: string; deployedAt: string; comment: string | null }>>((acc, d) => {
            if (!acc[d.workflowId]) {
              acc[d.workflowId] = { deploymentId: d.id, deployedAt: d.deployedAt.toISOString(), comment: d.comment };
            }
            return acc;
          }, {}),
      })),
      deployments: deployments.map((d) => ({
        id: d.id,
        environmentId: d.environmentId,
        workflowId: d.workflowId,
        comment: d.comment,
        deployedAt: d.deployedAt.toISOString(),
        rolledBackAt: d.rolledBackAt?.toISOString() ?? null,
      })),
      total,
      page: query.page ?? 1,
      pageSize,
      totalPages: total === 0 ? 1 : Math.ceil(total / pageSize),
    };
  }

  async promote(actor: Actor, workspaceId: string, body: PromoteBody) {
    await this.guard(actor, workspaceId);
    await this.ensureEnvironments(workspaceId);
    const env = await this.repo.findEnvironment(workspaceId, body.environmentId);
    if (!env) throw new NotFoundError('Environment', body.environmentId);
    const workflow = await this.sql.read((tx) => this.workflows.find(tx, workspaceId, body.workflowId));
    if (!workflow) throw new NotFoundError('Workflow', body.workflowId);
    await this.repo.markDeploymentsRolledBack(workspaceId, env.id, workflow.id);
    const id = randomUUID();
    await this.repo.insertDeployment({
      id,
      workspaceId,
      environmentId: env.id,
      workflowId: workflow.id,
      versionId: null,
      graph: workflow.graph as Record<string, unknown>,
      settings: (workflow.settings ?? {}) as Record<string, unknown>,
      comment: body.comment ?? null,
      deployedBy: actor.userId,
      deployedAt: new Date(),
      rolledBackAt: null,
    });
    return { id, environmentId: env.id, workflowId: workflow.id };
  }

  async rollback(actor: Actor, workspaceId: string, environmentId: string, workflowId: string) {
    await this.guard(actor, workspaceId);
    const env = await this.repo.findEnvironment(workspaceId, environmentId);
    if (!env) throw new NotFoundError('Environment', environmentId);
    const history = (await this.repo.listDeployments(workspaceId, environmentId)).filter((d) => d.workflowId === workflowId);
    const previous = history.find((d) => d.rolledBackAt !== null) ?? history[1];
    await this.repo.markDeploymentsRolledBack(workspaceId, environmentId, workflowId);
    if (previous) {
      await this.repo.insertDeployment({
        ...previous,
        id: randomUUID(),
        deployedBy: actor.userId,
        deployedAt: new Date(),
        rolledBackAt: null,
        comment: `Rolled back to ${previous.deployedAt.toISOString()}`,
      });
    }
    return { ok: true };
  }

  async getGuard(actor: Actor, workspaceId: string, workflowId: string) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.getGuard(workflowId);
    if (!row || row.workspaceId !== workspaceId) {
      return { workflowId, hmacConfigured: false, headerName: null, headerConfigured: false, ipAllowlist: [], requireIdempotency: false };
    }
    return {
      workflowId,
      hmacConfigured: Boolean(row.hmacSecret),
      headerName: row.headerName,
      headerConfigured: Boolean(row.headerValue),
      ipAllowlist: row.ipAllowlist ?? [],
      requireIdempotency: row.requireIdempotency,
    };
  }

  async saveGuard(actor: Actor, workspaceId: string, workflowId: string, body: WebhookGuardBody) {
    await this.guard(actor, workspaceId);
    const workflow = await this.sql.read((tx) => this.workflows.find(tx, workspaceId, workflowId));
    if (!workflow) throw new NotFoundError('Workflow', workflowId);
    const existing = await this.repo.getGuard(workflowId);
    await this.repo.saveGuard({
      workflowId,
      workspaceId,
      hmacSecret: body.hmacSecret === undefined ? (existing?.hmacSecret ?? null) : body.hmacSecret,
      headerName: body.headerName === undefined ? (existing?.headerName ?? null) : body.headerName,
      headerValue: body.headerValue === undefined ? (existing?.headerValue ?? null) : body.headerValue,
      ipAllowlist: body.ipAllowlist ?? existing?.ipAllowlist ?? [],
      requireIdempotency: body.requireIdempotency ?? existing?.requireIdempotency ?? false,
      updatedAt: new Date(),
    });
    return this.getGuard(actor, workspaceId, workflowId);
  }

  async assertWebhookAllowed(
    workspaceId: string,
    workflowId: string,
    meta: WebhookInvokeMeta,
  ): Promise<{ idempotencyKey: string | null; replayExecutionId: string | null }> {
    const guard = await this.repo.getGuard(workflowId);
    if (!guard || guard.workspaceId !== workspaceId) return { idempotencyKey: null, replayExecutionId: null };

    if (guard.ipAllowlist?.length) {
      const ip = clientIp(meta.headers, meta.ip);
      if (!guard.ipAllowlist.includes(ip) && !guard.ipAllowlist.includes('*')) {
        throw new AuthorizationError('AUT_WEBHOOK_IP', 'This webhook only accepts calls from allowlisted addresses.');
      }
    }
    if (guard.headerName && guard.headerValue) {
      const got = headerValue(meta.headers, guard.headerName);
      if (got !== guard.headerValue) {
        throw new AuthorizationError('AUT_WEBHOOK_HEADER', 'Webhook header authentication failed.');
      }
    }
    if (guard.hmacSecret) {
      const signature =
        headerValue(meta.headers, 'x-holqen-signature') ||
        headerValue(meta.headers, 'x-hub-signature-256') ||
        headerValue(meta.headers, 'x-signature');
      const expected = createHmac('sha256', guard.hmacSecret).update(meta.rawBody ?? '').digest('hex');
      const got = signature.replace(/^sha256=/i, '');
      const a = Buffer.from(got);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new AuthorizationError('AUT_WEBHOOK_HMAC', 'Webhook signature did not match.');
      }
    }

    const key =
      headerValue(meta.headers, 'idempotency-key') || headerValue(meta.headers, 'x-idempotency-key') || null;
    if (guard.requireIdempotency && !key) {
      throw new DomainError('AUT_WEBHOOK_IDEMPOTENCY', 'This webhook requires an Idempotency-Key header.');
    }
    if (!key) return { idempotencyKey: null, replayExecutionId: null };
    const claimed = await this.sql.run((tx) => this.repo.claimReceipt(tx, workspaceId, workflowId, key));
    if (!claimed.created) return { idempotencyKey: key, replayExecutionId: claimed.executionId };
    return { idempotencyKey: key, replayExecutionId: null };
  }

  async attachReceipt(workspaceId: string, workflowId: string, key: string, executionId: string) {
    await this.sql.run((tx) => this.repo.attachReceipt(tx, workspaceId, workflowId, key, executionId));
  }

  async assertConcurrency(workspaceId: string) {
    const settings = await this.repo.getSettings(workspaceId);
    const running = await this.sql.read((tx) => this.repo.countRunning(tx, workspaceId));
    if (running >= settings.maxConcurrentRuns) {
      throw new AuthorizationError('AUT_CONCURRENCY', 'Too many automation runs are already in flight for this workspace.');
    }
  }

  async productionGraph(workspaceId: string, workflowId: string, mode: string): Promise<WorkflowGraph | null> {
    if (!PRODUCTION_MODES.has(mode)) return null;
    const settings = await this.repo.getSettings(workspaceId);
    if (!settings.useProductionGraph) return null;
    const env = await this.repo.productionEnvironment(workspaceId);
    if (!env) return null;
    const live = await this.repo.liveDeployment(workspaceId, env.id, workflowId);
    return live ? (live.graph as WorkflowGraph) : null;
  }

  async pinMap(workflowId: string): Promise<Record<string, Record<string, unknown>>> {
    const rows = await this.repo.listPins(workflowId);
    return Object.fromEntries(rows.map((r) => [r.nodeId, r.payload]));
  }

  async onRunFinished(input: {
    workspaceId: string;
    workflowId: string;
    workflowName: string;
    executionId: string;
    status: string;
    error?: string | null;
    failedNodeId?: string | null;
    durationMs?: number;
  }) {
    const settings = await this.repo.getSettings(input.workspaceId);
    if (input.status === 'error') {
      await this.repo.insertDeadLetter({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        workflowId: input.workflowId,
        executionId: input.executionId,
        failedNodeId: input.failedNodeId ?? null,
        errorMessage: input.error ?? null,
        status: 'open',
        createdAt: new Date(),
        resolvedAt: null,
        resolvedBy: null,
      });
    }
    const policies = (await this.repo.listPolicies(input.workspaceId)).filter(
      (p) => p.enabled && (p.workflowId === null || p.workflowId === input.workflowId),
    );
    for (const policy of policies) {
      const failed = input.status === 'error' && policy.onFailure;
      const sla = policy.slaMinutes ?? settings.slaMinutes;
      const slow = input.durationMs !== undefined && input.durationMs > sla * 60_000;
      if (!failed && !slow) continue;
      const kind = failed ? 'failure' : 'sla';
      const message = failed
        ? `${input.workflowName} failed: ${input.error ?? 'unknown error'}`
        : `${input.workflowName} ran for ${Math.round((input.durationMs ?? 0) / 1000)}s, over the ${sla} minute SLA.`;
      let delivered = false;
      if (policy.slackWebhook) {
        try {
          const res = await fetch(policy.slackWebhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: message }),
            signal: AbortSignal.timeout(8_000),
          });
          delivered = res.ok;
        } catch {
          delivered = false;
        }
      }
      await this.repo.insertAlertEvent({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        policyId: policy.id,
        workflowId: input.workflowId,
        executionId: input.executionId,
        kind,
        message,
        delivered,
        createdAt: new Date(),
      });
    }
  }

  async redactKeys(workspaceId: string) {
    return (await this.repo.getSettings(workspaceId)).redactKeys;
  }

  async deadLetters(
    actor: Actor,
    workspaceId: string,
    query: { page?: number; pageSize?: number; status?: string; q?: string } = {},
  ) {
    await this.guard(actor, workspaceId);
    const board = await this.sql.read((tx) => this.repo.deadLetterBoard(tx, workspaceId, query));
    return board;
  }

  async dismissDeadLetter(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findDeadLetter(workspaceId, id);
    if (!row) throw new NotFoundError('Dead letter', id);
    await this.repo.resolveDeadLetter(id, 'dismissed', actor.userId);
    return { ok: true };
  }

  async replayDeadLetter(actor: Actor, workspaceId: string, id: string, fromNodeId?: string) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findDeadLetter(workspaceId, id);
    if (!row) throw new NotFoundError('Dead letter', id);
    const run = await this.automations.replayExecution(actor, workspaceId, row.executionId, fromNodeId ?? row.failedNodeId ?? undefined);
    await this.repo.resolveDeadLetter(id, 'replayed', actor.userId);
    return run;
  }

  async listAlerts(actor: Actor, workspaceId: string) {
    await this.guard(actor, workspaceId);
    const [policies, events] = await Promise.all([this.repo.listPolicies(workspaceId), this.repo.listAlertEvents(workspaceId)]);
    return {
      policies: policies.map(serializePolicy),
      events: events.map((e) => ({
        id: e.id,
        policyId: e.policyId,
        workflowId: e.workflowId,
        executionId: e.executionId,
        kind: e.kind,
        message: e.message,
        delivered: e.delivered,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  async createAlert(actor: Actor, workspaceId: string, body: AlertPolicyBody) {
    await this.guard(actor, workspaceId);
    const id = randomUUID();
    await this.repo.insertPolicy({
      id,
      workspaceId,
      workflowId: body.workflowId ?? null,
      name: body.name,
      onFailure: body.onFailure ?? true,
      slaMinutes: body.slaMinutes ?? null,
      notifyEmail: body.notifyEmail || null,
      slackWebhook: body.slackWebhook || null,
      enabled: body.enabled ?? true,
      createdBy: actor.userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const row = await this.repo.findPolicy(workspaceId, id);
    return serializePolicy(row!);
  }

  async updateAlert(actor: Actor, workspaceId: string, id: string, body: Partial<AlertPolicyBody>) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findPolicy(workspaceId, id);
    if (!row) throw new NotFoundError('Alert policy', id);
    await this.repo.savePolicy({
      ...row,
      name: body.name ?? row.name,
      workflowId: body.workflowId === undefined ? row.workflowId : body.workflowId,
      onFailure: body.onFailure ?? row.onFailure,
      slaMinutes: body.slaMinutes === undefined ? row.slaMinutes : body.slaMinutes,
      notifyEmail: body.notifyEmail === undefined ? row.notifyEmail : body.notifyEmail || null,
      slackWebhook: body.slackWebhook === undefined ? row.slackWebhook : body.slackWebhook || null,
      enabled: body.enabled ?? row.enabled,
      updatedAt: new Date(),
    });
    return serializePolicy((await this.repo.findPolicy(workspaceId, id))!);
  }

  async deleteAlert(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    await this.repo.deletePolicy(workspaceId, id);
  }

  async listSnippets(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.guard(actor, workspaceId);
    const page = requestedPage(query);
    const q = queryText(query.q ?? query.search);
    const summary = await this.repo.snippetSummary(workspaceId, q);
    const items = await this.repo.listSnippets(workspaceId, {
      q: q || undefined,
      ...(page ? { skip: page.offset, take: page.pageSize } : {}),
    });
    return {
      items: items.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        graph: s.graph,
        updatedAt: s.updatedAt.toISOString(),
      })),
      summary: { withSteps: summary.withSteps, empty: Math.max(summary.total - summary.withSteps, 0) },
      ...pageFields(summary.total, page),
    };
  }

  async saveSnippet(actor: Actor, workspaceId: string, body: SnippetBody, id?: string) {
    await this.guard(actor, workspaceId);
    const now = new Date();
    if (id) {
      const existing = await this.repo.findSnippet(workspaceId, id);
      if (!existing) throw new NotFoundError('Snippet', id);
      await this.repo.saveSnippet({
        ...existing,
        name: body.name,
        description: body.description ?? null,
        graph: body.graph as Record<string, unknown>,
        updatedAt: now,
      });
      return { id };
    }
    const newId = randomUUID();
    await this.repo.saveSnippet({
      id: newId,
      workspaceId,
      name: body.name,
      description: body.description ?? null,
      graph: body.graph as Record<string, unknown>,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
    return { id: newId };
  }

  async deleteSnippet(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    const existing = await this.repo.findSnippet(workspaceId, id);
    if (!existing) throw new NotFoundError('Snippet', id);
    await this.repo.saveSnippet({ ...existing, deletedAt: new Date() });
  }

  async listConnectors(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.guard(actor, workspaceId);
    const page = requestedPage(query);
    const summary = await this.repo.connectorSummary(workspaceId);
    const items = await this.repo.listConnectors(workspaceId, page ? { skip: page.offset, take: page.pageSize } : null);
    return {
      items: items.map((c) => ({
        id: c.id,
        name: c.name,
        baseUrl: c.baseUrl,
        authKind: c.authKind,
        credentialId: c.credentialId,
        operations: c.operations,
        updatedAt: c.updatedAt.toISOString(),
      })),
      summary,
      ...pageFields(summary.total, page),
    };
  }

  async saveConnector(actor: Actor, workspaceId: string, body: ConnectorBody, id?: string) {
    await this.guard(actor, workspaceId);
    const now = new Date();
    if (id) {
      const existing = await this.repo.findConnector(workspaceId, id);
      if (!existing) throw new NotFoundError('Connector', id);
      await this.repo.saveConnector({
        ...existing,
        name: body.name,
        baseUrl: body.baseUrl,
        authKind: body.authKind ?? existing.authKind,
        credentialId: body.credentialId === undefined ? existing.credentialId : body.credentialId,
        operations: body.operations ?? existing.operations,
        updatedAt: now,
      });
      return { id };
    }
    const newId = randomUUID();
    await this.repo.saveConnector({
      id: newId,
      workspaceId,
      name: body.name,
      baseUrl: body.baseUrl,
      authKind: body.authKind ?? 'none',
      credentialId: body.credentialId ?? null,
      operations: body.operations ?? [],
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
    return { id: newId };
  }

  async deleteConnector(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    const existing = await this.repo.findConnector(workspaceId, id);
    if (!existing) throw new NotFoundError('Connector', id);
    await this.repo.saveConnector({ ...existing, deletedAt: new Date() });
  }

  async testConnector(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    const connector = await this.repo.findConnector(workspaceId, id);
    if (!connector) throw new NotFoundError('Connector', id);
    try {
      const res = await fetch(connector.baseUrl, { method: 'GET', signal: AbortSignal.timeout(8_000) });
      return { ok: res.ok, status: res.status, message: res.ok ? 'Base URL responded' : `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, status: 0, message: err instanceof Error ? err.message : 'Could not reach the base URL' };
    }
  }

  async runCustomConnector(
    workspaceId: string,
    connectorId: string,
    operationKey: string,
    input: Record<string, unknown>,
    resolveCredential: (id: string) => Promise<Record<string, unknown> | null>,
  ) {
    const connector = await this.repo.findConnector(workspaceId, connectorId);
    if (!connector) throw new Error('Custom connector not found');
    const operations = (connector.operations ?? []) as { key: string; method: string; path: string }[];
    const op = operations.find((o) => o.key === operationKey) ?? operations[0];
    if (!op) throw new Error('Custom connector has no operations');
    const path = op.path.replace(/\{(\w+)\}/g, (_, key: string) => encodeURIComponent(String(input[key] ?? '')));
    const url = `${connector.baseUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (connector.credentialId) {
      const cred = await resolveCredential(connector.credentialId);
      if (connector.authKind === 'bearer' && typeof cred?.apiKey === 'string') headers.Authorization = `Bearer ${cred.apiKey}`;
      if (connector.authKind === 'header' && typeof cred?.headerName === 'string' && typeof cred?.apiKey === 'string') {
        headers[cred.headerName] = cred.apiKey;
      }
      if (connector.authKind === 'basic' && typeof cred?.username === 'string' && typeof cred?.password === 'string') {
        headers.Authorization = `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString('base64')}`;
      }
    }
    const init: RequestInit = { method: op.method, headers, signal: AbortSignal.timeout(30_000) };
    if (op.method !== 'GET' && op.method !== 'DELETE') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(input);
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    if (!res.ok) throw new Error(`Connector ${connector.name} returned HTTP ${res.status}`);
    return { status: res.status, body };
  }

  async listPins(actor: Actor, workspaceId: string, workflowId: string) {
    await this.guard(actor, workspaceId);
    const items = await this.repo.listPins(workflowId);
    return { items: items.filter((p) => p.workspaceId === workspaceId).map((p) => ({ nodeId: p.nodeId, payload: p.payload })) };
  }

  async savePin(actor: Actor, workspaceId: string, workflowId: string, body: PinBody) {
    await this.guard(actor, workspaceId);
    await this.repo.savePin({
      workflowId,
      nodeId: body.nodeId,
      workspaceId,
      payload: body.payload,
      updatedBy: actor.userId,
      updatedAt: new Date(),
    });
    return body;
  }

  async deletePin(actor: Actor, workspaceId: string, workflowId: string, nodeId: string) {
    await this.guard(actor, workspaceId);
    await this.repo.deletePin(workflowId, nodeId);
  }

  async listComments(actor: Actor, workspaceId: string, workflowId: string) {
    await this.guard(actor, workspaceId);
    const items = await this.repo.listComments(workspaceId, workflowId);
    return {
      items: items.map((c) => ({
        id: c.id,
        nodeId: c.nodeId,
        body: c.body,
        createdBy: c.createdBy,
        createdAt: c.createdAt.toISOString(),
      })),
    };
  }

  async addComment(actor: Actor, workspaceId: string, workflowId: string, body: CommentBody) {
    await this.guard(actor, workspaceId);
    const id = randomUUID();
    await this.repo.insertComment({
      id,
      workspaceId,
      workflowId,
      nodeId: body.nodeId ?? null,
      body: body.body,
      createdBy: actor.userId,
      createdAt: new Date(),
    });
    return { id };
  }

  async listApiKeys(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.guard(actor, workspaceId);
    const page = requestedPage(query);
    const summary = await this.repo.apiKeySummary(workspaceId);
    const items = await this.repo.listApiKeys(workspaceId, page ? { skip: page.offset, take: page.pageSize } : null);
    return {
      items: items.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.tokenPrefix,
        scopes: k.scopes,
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
        createdAt: k.createdAt.toISOString(),
      })),
      summary,
      ...pageFields(summary.total, page),
    };
  }

  async createApiKey(actor: Actor, workspaceId: string, body: ApiKeyBody) {
    await this.guard(actor, workspaceId);
    const raw = `hqn_${randomBytes(24).toString('base64url')}`;
    const id = randomUUID();
    await this.repo.insertApiKey({
      id,
      workspaceId,
      name: body.name,
      tokenHash: hashToken(raw),
      tokenPrefix: raw.slice(0, 10),
      scopes: body.scopes ?? ['invoke', 'mcp'],
      lastUsedAt: null,
      createdBy: actor.userId,
      createdAt: new Date(),
      revokedAt: null,
    });
    return { id, name: body.name, token: raw, prefix: raw.slice(0, 10), scopes: body.scopes ?? ['invoke', 'mcp'] };
  }

  async revokeApiKey(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    await this.repo.revokeApiKey(workspaceId, id);
  }

  async resolveApiKey(workspaceId: string, token: string, scope: 'invoke' | 'mcp') {
    const row = await this.repo.findApiKeyByHash(hashToken(token));
    if (!row || row.workspaceId !== workspaceId) throw new AuthorizationError('AUT_API_KEY', 'API key is invalid.');
    if (!row.scopes.includes(scope)) throw new AuthorizationError('AUT_API_SCOPE', `This key cannot ${scope}.`);
    await this.repo.touchApiKey(row.id);
    return row;
  }

  async listPublishRequests(actor: Actor, workspaceId: string) {
    await this.guard(actor, workspaceId);
    const items = await this.repo.listPublishRequests(workspaceId);
    return {
      items: items.map((r) => ({
        id: r.id,
        workflowId: r.workflowId,
        status: r.status,
        comment: r.comment,
        createdAt: r.createdAt.toISOString(),
        decidedAt: r.decidedAt?.toISOString() ?? null,
      })),
    };
  }

  async requestPublish(actor: Actor, workspaceId: string, workflowId: string, comment?: string) {
    await this.guard(actor, workspaceId);
    const pending = (await this.repo.listPublishRequests(workspaceId, 'pending')).find((r) => r.workflowId === workflowId);
    if (pending) throw new ConflictError('AUT_PUBLISH_PENDING', 'A publish request is already waiting for this workflow.');
    const id = randomUUID();
    await this.repo.insertPublishRequest({
      id,
      workspaceId,
      workflowId,
      status: 'pending',
      comment: comment ?? null,
      requestedBy: actor.userId,
      decidedBy: null,
      createdAt: new Date(),
      decidedAt: null,
    });
    return { id, status: 'pending' };
  }

  async decidePublish(actor: Actor, workspaceId: string, id: string, decision: 'approved' | 'rejected', comment?: string) {
    await this.guard(actor, workspaceId);
    const row = await this.repo.findPublishRequest(workspaceId, id);
    if (!row) throw new NotFoundError('Publish request', id);
    if (row.status !== 'pending') throw new ConflictError('AUT_PUBLISH_DECIDED', 'This request was already decided.');
    await this.repo.savePublishRequest({
      ...row,
      status: decision,
      comment: comment ?? row.comment,
      decidedBy: actor.userId,
      decidedAt: new Date(),
    });
    if (decision === 'approved') {
      await this.automations.updateWorkflow(actor, workspaceId, row.workflowId, { status: 'active' });
    }
    return { id, status: decision };
  }

  async assertCanActivate(workspaceId: string, workflowId: string) {
    const settings = await this.repo.getSettings(workspaceId);
    if (!settings.requirePublishApproval) return;
    const approved = (await this.repo.listPublishRequests(workspaceId, 'approved')).some((r) => r.workflowId === workflowId);
    if (!approved) {
      throw new DomainError('AUT_PUBLISH_REQUIRED', 'This workspace requires an approved publish request before a workflow can go live.');
    }
  }

  async map(actor: Actor, workspaceId: string) {
    await this.guard(actor, workspaceId);
    return this.sql.read((tx) => this.repo.workflowMap(tx, workspaceId));
  }

  async mcp(workspaceId: string, token: string, method: string, params: Record<string, unknown> = {}) {
    await this.workspaceProducts.requireEnabled(workspaceId, 'aut');
    await this.resolveApiKey(workspaceId, token, 'mcp');
    if (method === 'initialize') {
      return { protocolVersion: '2024-11-05', serverInfo: { name: 'holqen-automations', version: '1.0.0' }, capabilities: { tools: {} } };
    }
    if (method === 'tools/list') {
      const found = await this.sql.read((tx) => this.workflows.list(tx, workspaceId, 100, 0));
      return {
        tools: found.items
          .filter((w) => w.status === 'active')
          .map((w) => ({
            name: slugTool(w.name, w.id),
            description: w.description || `Run the ${w.name} workflow`,
            inputSchema: { type: 'object', additionalProperties: true },
          })),
      };
    }
    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const workflowId = name.includes('--') ? name.split('--').pop()! : name;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const run = await this.automations.invokeApi(workspaceId, workflowId, args, 'mcp');
      return { content: [{ type: 'text', text: JSON.stringify(run) }] };
    }
    throw new DomainError('AUT_MCP_METHOD', `Unsupported MCP method ${method}`);
  }

  private async ensureEnvironments(workspaceId: string) {
    const existing = await this.repo.listEnvironments(workspaceId);
    if (existing.length > 0) return;
    const now = new Date();
    await this.repo.insertEnvironment({
      id: randomUUID(),
      workspaceId,
      slug: 'development',
      name: 'Development',
      isProduction: false,
      createdAt: now,
    });
    await this.repo.insertEnvironment({
      id: randomUUID(),
      workspaceId,
      slug: 'production',
      name: 'Production',
      isProduction: true,
      createdAt: now,
    });
  }
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function slugTool(name: string, id: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workflow';
  return `${slug}--${id}`;
}

function serializePolicy(p: {
  id: string;
  name: string;
  workflowId: string | null;
  onFailure: boolean;
  slaMinutes: number | null;
  notifyEmail: string | null;
  slackWebhook: string | null;
  enabled: boolean;
}) {
  return {
    id: p.id,
    name: p.name,
    workflowId: p.workflowId,
    onFailure: p.onFailure,
    slaMinutes: p.slaMinutes,
    notifyEmail: p.notifyEmail,
    slackConfigured: Boolean(p.slackWebhook),
    enabled: p.enabled,
  };
}
