import { publicAppCatalog } from '../catalog/automation-apps.js';
import type {
  BulkExecutionBody,
  CreateVariableBody,
  ExecutionSearchQuery,
  ImportWorkflowBody,
  KvSetBody,
  UpdateVariableBody,
  WorkflowGraph,
} from '../dtos/automation.schema.js';
import { workflowGraphSchema } from '../dtos/automation.schema.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { DomainError } from '../errors/domain-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import {
  AutomationAuditRepository,
  AutomationInsightsRepository,
  AutomationKvRepository,
  AutomationVariableRepository,
  type VariableRow,
} from '../repositories/automation-platform.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { pageFields, requestedPage, type ListQuery } from '../http/list-page.js';
import type { Actor } from '../types/actor.js';
import { convertN8nWorkflow, looksLikeN8n } from './automation-n8n-import.js';
import type { AutomationService } from './automation.service.js';
import type { WorkspaceProductService } from './workspace-product.service.js';

export const EXPORT_FORMAT = 'holqen.workflow/v1';
const SECRET_MASK = '••••••••';
/** Minutes of manual work a successful run replaces when a workflow doesn't say. */
const DEFAULT_MINUTES_SAVED = 2;

function maskVariable(row: VariableRow) {
  return row.isSecret ? { ...row, value: row.value ? SECRET_MASK : '' } : row;
}

function triggerKinds(graph: { nodes?: { type: string; data?: Record<string, unknown> }[] }): string[] {
  const kinds = new Set<string>();
  for (const n of graph?.nodes ?? []) {
    const type = typeof n.data?.nodeType === 'string' ? n.data.nodeType : n.type;
    if (type.startsWith('trigger.')) kinds.add(type);
  }
  return [...kinds];
}

/** Workspace-level automation features: variables, storage, audit, insights, import/export. */
export class AutomationPlatformService {
  private readonly variables = new AutomationVariableRepository();
  private readonly kv = new AutomationKvRepository();
  private readonly audit = new AutomationAuditRepository();
  private readonly insights = new AutomationInsightsRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly workspaceProducts: WorkspaceProductService,
    private readonly automations: AutomationService,
    private readonly apiPublicOrigin: string,
    private readonly frontendUrl: string,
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

  /* ── Variables ─────────────────────────────────────────────── */

  async listVariables(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.guard(actor, workspaceId);
    const page = requestedPage(query);
    const { items, total } = await this.sql.read(async (tx) => {
      const total = await this.variables.count(tx, workspaceId);
      const items = await this.variables.list(tx, workspaceId, page ? { skip: page.offset, take: page.pageSize } : null);
      return { items, total };
    });
    return { items: items.map(maskVariable), ...pageFields(total, page) };
  }

  async createVariable(actor: Actor, workspaceId: string, body: CreateVariableBody) {
    await this.guard(actor, workspaceId);
    const id = await this.sql.run(async (tx) => {
      if (await this.variables.findByKey(tx, workspaceId, body.key)) {
        throw new ConflictError('AUT_VARIABLE_EXISTS', `A variable named ${body.key} already exists`);
      }
      const newId = await this.variables.insert(tx, {
        workspaceId,
        key: body.key,
        value: body.value,
        isSecret: body.isSecret ?? false,
        description: body.description ?? null,
        actorId: actor.userId,
      });
      await this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'variable.created',
        entityType: 'variable',
        entityId: newId,
        entityName: body.key,
        details: { secret: body.isSecret ?? false },
      });
      return newId;
    });
    const row = await this.sql.read(async (tx) => this.variables.find(tx, workspaceId, id));
    return maskVariable(row!);
  }

  async updateVariable(actor: Actor, workspaceId: string, id: string, body: UpdateVariableBody) {
    await this.guard(actor, workspaceId);
    await this.sql.run(async (tx) => {
      const existing = await this.variables.find(tx, workspaceId, id);
      if (!existing) throw new NotFoundError('Variable', id);
      if (body.key && body.key !== existing.key && (await this.variables.findByKey(tx, workspaceId, body.key))) {
        throw new ConflictError('AUT_VARIABLE_EXISTS', `A variable named ${body.key} already exists`);
      }
      const patch = { ...body };
      if (existing.isSecret && patch.value === SECRET_MASK) delete patch.value;
      await this.variables.update(tx, workspaceId, id, patch, actor.userId);
      await this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'variable.updated',
        entityType: 'variable',
        entityId: id,
        entityName: body.key ?? existing.key,
        details: { fields: Object.keys(patch) },
      });
    });
    const row = await this.sql.read(async (tx) => this.variables.find(tx, workspaceId, id));
    return maskVariable(row!);
  }

  async deleteVariable(actor: Actor, workspaceId: string, id: string) {
    await this.guard(actor, workspaceId);
    await this.sql.run(async (tx) => {
      const existing = await this.variables.find(tx, workspaceId, id);
      if (!existing) throw new NotFoundError('Variable', id);
      await this.variables.delete(tx, workspaceId, id);
      await this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'variable.deleted',
        entityType: 'variable',
        entityId: id,
        entityName: existing.key,
      });
    });
  }

  /* ── Key-value storage ─────────────────────────────────────── */

  async listStorage(actor: Actor, workspaceId: string, q: { namespace?: string; q?: string; page?: number; pageSize?: number }) {
    await this.guard(actor, workspaceId);
    const pageSize = Math.min(Math.max(q.pageSize ?? 25, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    return this.sql.read(async (tx) => {
      const found = await this.kv.list(tx, workspaceId, {
        namespace: q.namespace,
        q: q.q,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      const namespaces = await this.kv.namespaces(tx, workspaceId);
      return { ...found, page, pageSize, namespaces };
    });
  }

  async setStorage(actor: Actor, workspaceId: string, body: KvSetBody) {
    await this.guard(actor, workspaceId);
    await this.sql.run(async (tx) => {
      await this.kv.set(tx, workspaceId, body.namespace, body.key, body.value ?? null, body.ttlMinutes ? body.ttlMinutes * 60 : null);
      await this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'storage.set',
        entityType: 'storage',
        entityName: `${body.namespace}/${body.key}`,
      });
    });
    return { ok: true };
  }

  async deleteStorage(actor: Actor, workspaceId: string, namespace: string, key: string | null) {
    await this.guard(actor, workspaceId);
    const removed = await this.sql.run(async (tx) => {
      const count = key
        ? Number(await this.kv.delete(tx, workspaceId, namespace, key))
        : await this.kv.clearNamespace(tx, workspaceId, namespace);
      await this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: key ? 'storage.deleted' : 'storage.cleared',
        entityType: 'storage',
        entityName: key ? `${namespace}/${key}` : namespace,
        details: { removed: count },
      });
      return count;
    });
    return { removed };
  }

  /* ── Audit log ─────────────────────────────────────────────── */

  async listAudit(
    actor: Actor,
    workspaceId: string,
    q: { entityType?: string; entityId?: string; action?: string; page?: number; pageSize?: number },
  ) {
    await this.guard(actor, workspaceId);
    const pageSize = Math.min(Math.max(q.pageSize ?? 25, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    const found = await this.sql.read(async (tx) =>
      this.audit.list(tx, workspaceId, { ...q, limit: pageSize, offset: (page - 1) * pageSize }),
    );
    return { ...found, page, pageSize };
  }

  /* ── Executions: search, bulk, prune ───────────────────────── */

  async searchExecutions(actor: Actor, workspaceId: string, q: ExecutionSearchQuery) {
    await this.guard(actor, workspaceId);
    const pageSize = q.pageSize ?? 25;
    const page = q.page ?? 1;
    const found = await this.sql.read(async (tx) =>
      this.insights.search(tx, workspaceId, { ...q, limit: pageSize, offset: (page - 1) * pageSize }),
    );
    return { ...found, page, pageSize };
  }

  async bulkExecutions(actor: Actor, workspaceId: string, body: BulkExecutionBody) {
    await this.guard(actor, workspaceId);
    if (body.action === 'delete') {
      const deleted = await this.sql.run(async (tx) => {
        const n = await this.insights.deleteExecutions(tx, workspaceId, body.executionIds);
        await this.audit.record(tx, {
          workspaceId,
          actorId: actor.userId,
          action: 'executions.deleted',
          entityType: 'execution',
          details: { count: n },
        });
        return n;
      });
      return { action: 'delete', affected: deleted, failed: [] as string[] };
    }
    const failed: string[] = [];
    let affected = 0;
    for (const id of body.executionIds.slice(0, 50)) {
      try {
        await this.automations.retryExecution(actor, workspaceId, id);
        affected++;
      } catch {
        failed.push(id);
      }
    }
    return { action: 'retry', affected, failed };
  }

  async pruneExecutions(actor: Actor, workspaceId: string, olderThanDays: number) {
    await this.guard(actor, workspaceId);
    const removed = await this.sql.run(async (tx) => {
      const n = await this.insights.pruneExecutions(tx, workspaceId, olderThanDays);
      await this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'executions.pruned',
        entityType: 'execution',
        details: { olderThanDays, removed: n },
      });
      return n;
    });
    return { removed };
  }

  /* ── Insights ──────────────────────────────────────────────── */

  async insightsReport(actor: Actor, workspaceId: string, days: number) {
    await this.guard(actor, workspaceId);
    const window = Math.min(Math.max(Math.trunc(days) || 30, 1), 365);
    return this.sql.read(async (tx) => {
      const [summary, daily, workflows, failingNodes, modes, slowestNodes] = [
        await this.insights.summary(tx, workspaceId, window),
        await this.insights.daily(tx, workspaceId, window),
        await this.insights.byWorkflow(tx, workspaceId, window),
        await this.insights.failingNodes(tx, workspaceId, window),
        await this.insights.byMode(tx, workspaceId, window),
        await this.insights.slowestNodes(tx, workspaceId, window),
      ];
      let minutesSaved = 0;
      let estimated = false;
      const perWorkflow = workflows.map((w) => {
        const configured = Number(w.settings?.timeSavedMinutes);
        const perRun = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MINUTES_SAVED;
        if (!(Number.isFinite(configured) && configured > 0)) estimated = true;
        const saved = perRun * w.success;
        minutesSaved += saved;
        return {
          workflowId: w.workflowId,
          workflowName: w.workflowName,
          status: w.status,
          runs: w.runs,
          success: w.success,
          error: w.error,
          failureRate: w.runs > 0 ? Math.round((w.error / w.runs) * 1000) / 10 : 0,
          avgMs: w.avgMs === null ? null : Math.round(w.avgMs),
          lastRunAt: w.lastRunAt,
          minutesSavedPerRun: perRun,
          minutesSaved: saved,
        };
      });
      const finished = summary.success + summary.error;
      return {
        days: window,
        totals: {
          runs: summary.total,
          success: summary.success,
          error: summary.error,
          waiting: summary.waiting,
          successRate: finished > 0 ? Math.round((summary.success / finished) * 1000) / 10 : 0,
          avgMs: summary.avgMs === null ? null : Math.round(summary.avgMs),
          p95Ms: summary.p95Ms === null ? null : Math.round(summary.p95Ms),
          minutesSaved,
          timeSavedEstimated: estimated,
        },
        daily,
        workflows: perWorkflow,
        failingNodes,
        slowestNodes: slowestNodes.map((n) => ({
          ...n,
          avgMs: n.avgMs === null ? null : Math.round(n.avgMs),
          p95Ms: n.p95Ms === null ? null : Math.round(n.p95Ms),
        })),
        modes,
      };
    });
  }

  /* ── App connector directory ───────────────────────────────── */

  async apps(actor: Actor, workspaceId: string) {
    await this.guard(actor, workspaceId);
    const catalog = publicAppCatalog();
    return {
      items: catalog,
      totals: { apps: catalog.length, operations: catalog.reduce((n, a) => n + a.operations.length, 0) },
    };
  }

  /* ── Endpoints (webhooks, forms, schedules) ────────────────── */

  async endpoints(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    await this.guard(actor, workspaceId);
    const rows = await this.sql.read(async (tx) => this.insights.endpoints(tx, workspaceId));
    const api = this.apiPublicOrigin.replace(/\/$/, '');
    const web = this.frontendUrl.replace(/\/$/, '');
    const filtered = rows
      .map((r) => {
        const triggers = triggerKinds(r.graph);
        return {
          workflowId: r.workflowId,
          workflowName: r.workflowName,
          status: r.status,
          triggers,
          webhookUrl:
            triggers.includes('trigger.webhook') && r.webhookToken
              ? `${api}/api/v1/workspaces/${workspaceId}/automations/hooks/${r.webhookToken}`
              : null,
          formUrl:
            triggers.includes('trigger.form') && r.formToken
              ? `${web}/automation-form/${workspaceId}/${r.formToken}`
              : null,
          scheduleIntervalMinutes: triggers.includes('trigger.schedule') && !r.scheduleCron ? r.scheduleIntervalMinutes : null,
          scheduleCron: r.scheduleCron,
          scheduleTimezone: r.scheduleTimezone,
          nextRunAt: r.nextRunAt,
          lastScheduledAt: r.lastScheduledAt,
          lastHitAt: r.lastHitAt,
          hits7d: r.hits7d,
          appEvents: r.graph.nodes
            .filter((n) => (n.data?.nodeType ?? n.type) === 'trigger.app.event')
            .map((n) => String(n.data?.eventKey ?? n.data?.event ?? ''))
            .filter(Boolean),
        };
      })
      .filter((r) => r.triggers.some((t) => t !== 'trigger.manual'));
    const page = requestedPage(query);
    const items = page ? filtered.slice(page.offset, page.offset + page.pageSize) : filtered;
    return { items, ...pageFields(filtered.length, page) };
  }

  /* ── Import / export ───────────────────────────────────────── */

  async exportWorkflow(actor: Actor, workspaceId: string, workflowId: string) {
    const wf = await this.automations.getWorkflow(actor, workspaceId, workflowId);
    const graph = wf.graph as WorkflowGraph;
    const credentialRefs = new Set<string>();
    for (const n of graph.nodes) {
      const c = (n.data as Record<string, unknown> | undefined)?.credentialId;
      if (typeof c === 'string' && c) credentialRefs.add(c);
    }
    const settings = { ...(wf.settings ?? {}) };
    delete settings.errorWorkflowId;
    await this.sql.run(async (tx) =>
      this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'workflow.exported',
        entityType: 'workflow',
        entityId: wf.id,
        entityName: wf.name,
      }),
    );
    return {
      format: EXPORT_FORMAT,
      exportedAt: new Date().toISOString(),
      name: wf.name,
      description: wf.description,
      graph,
      settings,
      scheduleIntervalMinutes: wf.scheduleIntervalMinutes,
      credentialRefs: [...credentialRefs],
    };
  }

  async importWorkflow(actor: Actor, workspaceId: string, body: ImportWorkflowBody) {
    await this.guard(actor, workspaceId);
    const source = body.workflow;
    let name: string;
    let description: string | null = null;
    let graph: WorkflowGraph;
    let schedule: number | null = null;
    let settings: Record<string, unknown> = {};
    let origin: 'holqen' | 'n8n';
    const warnings: string[] = [];
    let unsupported: { name: string; type: string }[] = [];

    if (source.format === EXPORT_FORMAT || (source.graph && !looksLikeN8n(source))) {
      const parsed = workflowGraphSchema.safeParse(source.graph);
      if (!parsed.success) throw new DomainError('AUT_IMPORT_INVALID', 'The file does not contain a valid workflow graph');
      origin = 'holqen';
      graph = parsed.data;
      name = String(source.name ?? 'Imported workflow');
      description = typeof source.description === 'string' ? source.description : null;
      schedule = typeof source.scheduleIntervalMinutes === 'number' ? source.scheduleIntervalMinutes : null;
      settings = source.settings && typeof source.settings === 'object' ? { ...(source.settings as Record<string, unknown>) } : {};
      const refs = Array.isArray(source.credentialRefs) ? (source.credentialRefs as string[]) : [];
      if (refs.length > 0) warnings.push(`Re-check credentials on ${refs.length} step(s) if this came from another workspace.`);
    } else if (looksLikeN8n(source)) {
      origin = 'n8n';
      const report = convertN8nWorkflow(source);
      graph = report.graph;
      name = report.name;
      schedule = report.scheduleIntervalMinutes;
      warnings.push(...report.warnings);
      unsupported = report.unsupported;
      description = `Imported from n8n · ${report.mapped} of ${graph.nodes.length} steps mapped automatically.`;
    } else {
      throw new DomainError('AUT_IMPORT_UNKNOWN', 'Paste a Holqen export or an n8n workflow JSON');
    }

    const created = await this.automations.createWorkflow(actor, workspaceId, {
      name: (body.name ?? name).slice(0, 200),
      description,
      graph,
      status: 'draft',
    });
    const patch: { scheduleIntervalMinutes?: number; settings?: Record<string, unknown> } = {};
    if (schedule) patch.scheduleIntervalMinutes = Math.min(Math.max(Math.round(schedule), 1), 43_200);
    if (Object.keys(settings).length > 0) patch.settings = settings;
    if (Object.keys(patch).length > 0) await this.automations.updateWorkflow(actor, workspaceId, created.id, patch);
    await this.sql.run(async (tx) =>
      this.audit.record(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'workflow.imported',
        entityType: 'workflow',
        entityId: created.id,
        entityName: created.name,
        details: { origin, unsupported: unsupported.length },
      }),
    );
    return { workflow: created, origin, warnings, unsupported };
  }
}
