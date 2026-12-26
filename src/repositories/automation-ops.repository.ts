import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import {
  AutomationAlertEventRecord,
  AutomationAlertPolicyRecord,
  AutomationApiKeyRecord,
  AutomationCommentRecord,
  AutomationCustomConnectorRecord,
  AutomationDeadLetterRecord,
  AutomationDeploymentRecord,
  AutomationEnvironmentRecord,
  AutomationOpsSettingsRecord,
  AutomationPinDataRecord,
  AutomationPublishRequestRecord,
  AutomationSnippetRecord,
  AutomationWebhookGuardRecord,
} from '../persistence/automation-ops.records.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type OpsSettingsRow = {
  workspaceId: string;
  redactKeys: string[];
  requirePublishApproval: boolean;
  useProductionGraph: boolean;
  maxConcurrentRuns: number;
  slaMinutes: number;
  updatedAt: string;
};

const DEFAULT_SETTINGS: Omit<OpsSettingsRow, 'workspaceId' | 'updatedAt'> = {
  redactKeys: ['password', 'token', 'secret', 'authorization', 'apiKey', 'api_key'],
  requirePublishApproval: false,
  useProductionGraph: false,
  maxConcurrentRuns: 25,
  slaMinutes: 15,
};

export class AutomationOpsRepository {
  /* ── ORM: simple entity CRUD ──────────────────────────────── */

  async getSettings(workspaceId: string): Promise<OpsSettingsRow> {
    const row = await orm().findOne(AutomationOpsSettingsRecord, { where: { workspaceId } });
    if (!row) return { workspaceId, ...DEFAULT_SETTINGS, updatedAt: new Date().toISOString() };
    return {
      workspaceId: row.workspaceId,
      redactKeys: row.redactKeys ?? DEFAULT_SETTINGS.redactKeys,
      requirePublishApproval: row.requirePublishApproval,
      useProductionGraph: row.useProductionGraph,
      maxConcurrentRuns: row.maxConcurrentRuns,
      slaMinutes: row.slaMinutes,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async saveSettings(
    workspaceId: string,
    patch: Partial<Omit<OpsSettingsRow, 'workspaceId' | 'updatedAt'>>,
    actorId: string,
  ): Promise<OpsSettingsRow> {
    const current = await this.getSettings(workspaceId);
    const next: AutomationOpsSettingsRecord = {
      workspaceId,
      redactKeys: patch.redactKeys ?? current.redactKeys,
      requirePublishApproval: patch.requirePublishApproval ?? current.requirePublishApproval,
      useProductionGraph: patch.useProductionGraph ?? current.useProductionGraph,
      maxConcurrentRuns: patch.maxConcurrentRuns ?? current.maxConcurrentRuns,
      slaMinutes: patch.slaMinutes ?? current.slaMinutes,
      updatedBy: actorId,
      updatedAt: new Date(),
    };
    await orm().save(AutomationOpsSettingsRecord, next);
    return this.getSettings(workspaceId);
  }

  async listEnvironments(workspaceId: string) {
    return orm().find(AutomationEnvironmentRecord, { where: { workspaceId }, order: { createdAt: 'ASC' } });
  }

  async insertEnvironment(row: AutomationEnvironmentRecord) {
    await orm().insert(AutomationEnvironmentRecord, row);
  }

  async findEnvironment(workspaceId: string, id: string) {
    return orm().findOne(AutomationEnvironmentRecord, { where: { workspaceId, id } });
  }

  async productionEnvironment(workspaceId: string) {
    return orm().findOne(AutomationEnvironmentRecord, { where: { workspaceId, isProduction: true } });
  }

  async listDeployments(workspaceId: string, environmentId?: string) {
    return orm().find(AutomationDeploymentRecord, {
      where: environmentId ? { workspaceId, environmentId } : { workspaceId },
      order: { deployedAt: 'DESC' },
      take: 200,
    });
  }

  async insertDeployment(row: AutomationDeploymentRecord) {
    await orm().insert(AutomationDeploymentRecord, row);
  }

  async liveDeployment(workspaceId: string, environmentId: string, workflowId: string) {
    return orm().findOne(AutomationDeploymentRecord, {
      where: { workspaceId, environmentId, workflowId, rolledBackAt: IsNull() },
      order: { deployedAt: 'DESC' },
    });
  }

  async markDeploymentsRolledBack(workspaceId: string, environmentId: string, workflowId: string) {
    await orm()
      .createQueryBuilder()
      .update(AutomationDeploymentRecord)
      .set({ rolledBackAt: new Date() })
      .where('workspace_id = :workspaceId AND environment_id = :environmentId AND workflow_id = :workflowId AND rolled_back_at IS NULL', {
        workspaceId,
        environmentId,
        workflowId,
      })
      .execute();
  }

  async getGuard(workflowId: string) {
    return orm().findOne(AutomationWebhookGuardRecord, { where: { workflowId } });
  }

  async saveGuard(row: AutomationWebhookGuardRecord) {
    await orm().save(AutomationWebhookGuardRecord, row);
  }

  async listOpenDeadLetters(workspaceId: string) {
    return orm().find(AutomationDeadLetterRecord, {
      where: { workspaceId, status: 'open' },
      order: { createdAt: 'DESC' },
      take: 200,
    });
  }

  async insertDeadLetter(row: AutomationDeadLetterRecord) {
    await orm().insert(AutomationDeadLetterRecord, row).catch(() => undefined);
  }

  async findDeadLetter(workspaceId: string, id: string) {
    return orm().findOne(AutomationDeadLetterRecord, { where: { workspaceId, id } });
  }

  async resolveDeadLetter(id: string, status: 'replayed' | 'dismissed', actorId: string) {
    await orm().update(AutomationDeadLetterRecord, { id }, { status, resolvedAt: new Date(), resolvedBy: actorId });
  }

  async listPolicies(workspaceId: string) {
    return orm().find(AutomationAlertPolicyRecord, { where: { workspaceId }, order: { createdAt: 'DESC' } });
  }

  async insertPolicy(row: AutomationAlertPolicyRecord) {
    await orm().insert(AutomationAlertPolicyRecord, row);
  }

  async findPolicy(workspaceId: string, id: string) {
    return orm().findOne(AutomationAlertPolicyRecord, { where: { workspaceId, id } });
  }

  async savePolicy(row: AutomationAlertPolicyRecord) {
    await orm().save(AutomationAlertPolicyRecord, row);
  }

  async deletePolicy(workspaceId: string, id: string) {
    await orm().delete(AutomationAlertPolicyRecord, { workspaceId, id });
  }

  async listAlertEvents(workspaceId: string) {
    return orm().find(AutomationAlertEventRecord, { where: { workspaceId }, order: { createdAt: 'DESC' }, take: 100 });
  }

  async insertAlertEvent(row: AutomationAlertEventRecord) {
    await orm().insert(AutomationAlertEventRecord, row);
  }

  async listSnippets(workspaceId: string) {
    return orm().find(AutomationSnippetRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { updatedAt: 'DESC' },
    });
  }

  async findSnippet(workspaceId: string, id: string) {
    return orm().findOne(AutomationSnippetRecord, { where: { workspaceId, id, deletedAt: IsNull() } });
  }

  async saveSnippet(row: AutomationSnippetRecord) {
    await orm().save(AutomationSnippetRecord, row);
  }

  async listConnectors(workspaceId: string) {
    return orm().find(AutomationCustomConnectorRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { updatedAt: 'DESC' },
    });
  }

  async findConnector(workspaceId: string, id: string) {
    return orm().findOne(AutomationCustomConnectorRecord, { where: { workspaceId, id, deletedAt: IsNull() } });
  }

  async saveConnector(row: AutomationCustomConnectorRecord) {
    await orm().save(AutomationCustomConnectorRecord, row);
  }

  async listPins(workflowId: string) {
    return orm().find(AutomationPinDataRecord, { where: { workflowId } });
  }

  async savePin(row: AutomationPinDataRecord) {
    await orm().save(AutomationPinDataRecord, row);
  }

  async deletePin(workflowId: string, nodeId: string) {
    await orm().delete(AutomationPinDataRecord, { workflowId, nodeId });
  }

  async listComments(workspaceId: string, workflowId: string) {
    return orm().find(AutomationCommentRecord, {
      where: { workspaceId, workflowId },
      order: { createdAt: 'ASC' },
    });
  }

  async insertComment(row: AutomationCommentRecord) {
    await orm().insert(AutomationCommentRecord, row);
  }

  async listApiKeys(workspaceId: string) {
    return orm().find(AutomationApiKeyRecord, {
      where: { workspaceId, revokedAt: IsNull() },
      order: { createdAt: 'DESC' },
    });
  }

  async insertApiKey(row: AutomationApiKeyRecord) {
    await orm().insert(AutomationApiKeyRecord, row);
  }

  async findApiKeyByHash(tokenHash: string) {
    return orm().findOne(AutomationApiKeyRecord, { where: { tokenHash, revokedAt: IsNull() } });
  }

  async touchApiKey(id: string) {
    await orm().update(AutomationApiKeyRecord, { id }, { lastUsedAt: new Date() });
  }

  async revokeApiKey(workspaceId: string, id: string) {
    await orm().update(AutomationApiKeyRecord, { workspaceId, id }, { revokedAt: new Date() });
  }

  async listPublishRequests(workspaceId: string, status?: string) {
    return orm().find(AutomationPublishRequestRecord, {
      where: status ? { workspaceId, status } : { workspaceId },
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  async insertPublishRequest(row: AutomationPublishRequestRecord) {
    await orm().insert(AutomationPublishRequestRecord, row);
  }

  async findPublishRequest(workspaceId: string, id: string) {
    return orm().findOne(AutomationPublishRequestRecord, { where: { workspaceId, id } });
  }

  async savePublishRequest(row: AutomationPublishRequestRecord) {
    await orm().save(AutomationPublishRequestRecord, row);
  }

  /* ── Queries: joins, aggregates, upserts ───────────────────── */

  async countRunning(sql: SqlExecutor, workspaceId: string): Promise<number> {
    const rows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_executions
        WHERE workspace_id = $1 AND status = 'running'`,
      [workspaceId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async claimReceipt(
    sql: SqlExecutor,
    workspaceId: string,
    workflowId: string,
    key: string,
  ): Promise<{ executionId: string | null; created: boolean }> {
    const inserted = await sql.query<{ execution_id: string | null }>(
      `INSERT INTO automation_webhook_receipts (workspace_id, workflow_id, idempotency_key)
       VALUES ($1,$2,$3)
       ON CONFLICT (workspace_id, workflow_id, idempotency_key) DO NOTHING
       RETURNING execution_id`,
      [workspaceId, workflowId, key],
    );
    if (inserted.length > 0) return { executionId: null, created: true };
    const existing = await sql.query<{ executionId: string | null }>(
      `SELECT execution_id AS "executionId" FROM automation_webhook_receipts
        WHERE workspace_id = $1 AND workflow_id = $2 AND idempotency_key = $3`,
      [workspaceId, workflowId, key],
    );
    return { executionId: existing[0]?.executionId ?? null, created: false };
  }

  async attachReceipt(sql: SqlExecutor, workspaceId: string, workflowId: string, key: string, executionId: string) {
    await sql.query(
      `UPDATE automation_webhook_receipts SET execution_id = $4
        WHERE workspace_id = $1 AND workflow_id = $2 AND idempotency_key = $3`,
      [workspaceId, workflowId, key, executionId],
    );
  }

  async deadLetterBoard(sql: SqlExecutor, workspaceId: string) {
    return sql.query<{
      id: string;
      workflowId: string;
      workflowName: string;
      executionId: string;
      failedNodeId: string | null;
      errorMessage: string | null;
      status: string;
      createdAt: string;
      mode: string;
    }>(
      `SELECT d.id, d.workflow_id AS "workflowId", w.name AS "workflowName",
              d.execution_id AS "executionId", d.failed_node_id AS "failedNodeId",
              d.error_message AS "errorMessage", d.status, d.created_at AS "createdAt",
              e.mode
         FROM automation_dead_letters d
         JOIN automation_workflows w ON w.id = d.workflow_id
         JOIN automation_executions e ON e.id = d.execution_id
        WHERE d.workspace_id = $1
        ORDER BY CASE d.status WHEN 'open' THEN 0 ELSE 1 END, d.created_at DESC
        LIMIT 200`,
      [workspaceId],
    );
  }

  async workflowMap(sql: SqlExecutor, workspaceId: string) {
    const workflows = await sql.query<{
      id: string;
      name: string;
      status: string;
      lastExecutionStatus: string | null;
      errorCount: number;
      graph: { nodes?: { data?: { nodeType?: string }; type?: string }[] };
    }>(
      `SELECT id, name, status, last_execution_status AS "lastExecutionStatus",
              error_count AS "errorCount", graph
         FROM automation_workflows
        WHERE workspace_id = $1 AND deleted_at IS NULL
        ORDER BY name ASC`,
      [workspaceId],
    );
    const apps = new Map<string, number>();
    const nodes = workflows.map((wf) => {
      const types = new Set<string>();
      for (const n of wf.graph?.nodes ?? []) {
        const type = n.data?.nodeType ?? n.type ?? '';
        if (type.startsWith('app.')) {
          const key = type.split('.')[1] ?? type;
          apps.set(key, (apps.get(key) ?? 0) + 1);
          types.add(key);
        }
      }
      return {
        id: wf.id,
        name: wf.name,
        status: wf.status,
        lastExecutionStatus: wf.lastExecutionStatus,
        errorCount: wf.errorCount,
        apps: [...types],
      };
    });
    return {
      workflows: nodes,
      apps: [...apps.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count),
    };
  }

  async slaBreaches(sql: SqlExecutor, workspaceId: string, slaMinutes: number) {
    return sql.query<{ id: string; workflowId: string; startedAt: string }>(
      `SELECT id, workflow_id AS "workflowId", started_at AS "startedAt"
         FROM automation_executions
        WHERE workspace_id = $1
          AND status = 'running'
          AND started_at < now() - ($2 || ' minutes')::interval
        LIMIT 50`,
      [workspaceId, String(slaMinutes)],
    );
  }
}
