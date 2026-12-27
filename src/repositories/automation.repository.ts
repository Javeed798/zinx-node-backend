import { IsNull } from 'typeorm';
import { nextCronRun, scheduleRuleFromGraph } from '../services/automation-cron.js';

import { orm } from '../database/orm.js';
import { AutomationCredentialRecord } from '../persistence/automation-credential.record.js';
import { AutomationWorkflowFolderRecord } from '../persistence/automation-workflow-folder.record.js';
import { AutomationWorkflowRecord } from '../persistence/automation-workflow.record.js';
import { AutomationWorkflowTagRecord } from '../persistence/automation-workflow-tag.record.js';
import { AutomationWorkflowVersionRecord } from '../persistence/automation-workflow-version.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type WorkflowRow = {
  id: string;
  name: string;
  description: string | null;
  status: 'draft' | 'active' | 'archived';
  graph: { nodes: unknown[]; edges: unknown[] };
  settings: Record<string, unknown>;
  webhookToken: string | null;
  formToken: string | null;
  scheduleIntervalMinutes: number | null;
  lastScheduledAt: string | null;
  folderId: string | null;
  executionCount: number;
  successCount: number;
  errorCount: number;
  lastExecutedAt: string | null;
  lastExecutionStatus: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type FolderRow = {
  id: string;
  workspaceId: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TagRow = {
  id: string;
  workspaceId: string;
  name: string;
  color: string;
  createdAt: string;
};

export type VersionRow = {
  id: string;
  workflowId: string;
  versionNumber: number;
  graph: Record<string, unknown>;
  settings: Record<string, unknown>;
  variables: Record<string, unknown>;
  checksum: string | null;
  comment: string | null;
  publishedAt: string;
  createdBy: string | null;
};

export type CredentialRow = {
  id: string;
  name: string;
  type: string;
  createdAt: string;
  updatedAt: string;
};

export type CredentialSecretRow = CredentialRow & { data: Record<string, unknown> };

export type ExecutionRow = {
  id: string;
  workflowId: string;
  workflowName: string;
  status: string;
  mode: string;
  startedAt: string;
  finishedAt: string | null;
  errorMessage: string | null;
  runData: Record<string, unknown>;
  triggerData?: unknown;
  startedBy?: string | null;
};

function toWorkflowRow(row: AutomationWorkflowRecord): WorkflowRow {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    graph: row.graph,
    settings: row.settings,
    webhookToken: row.webhookToken,
    formToken: row.formToken,
    scheduleIntervalMinutes: row.scheduleIntervalMinutes,
    lastScheduledAt: row.lastScheduledAt,
    folderId: row.folderId,
    executionCount: row.executionCount,
    successCount: row.successCount,
    errorCount: row.errorCount,
    lastExecutedAt: row.lastExecutedAt,
    lastExecutionStatus: row.lastExecutionStatus,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as unknown as WorkflowRow;
}

function toCredentialRow(row: AutomationCredentialRecord): CredentialRow {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as unknown as CredentialRow;
}

function toFolderRow(row: AutomationWorkflowFolderRecord): FolderRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    parentId: row.parentId,
    sortOrder: row.sortOrder,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as unknown as FolderRow;
}

function toTagRow(row: AutomationWorkflowTagRecord): TagRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    color: row.color,
    createdAt: row.createdAt,
  } as unknown as TagRow;
}

function toVersionRow(row: AutomationWorkflowVersionRecord): VersionRow {
  return {
    id: row.id,
    workflowId: row.workflowId,
    versionNumber: row.versionNumber,
    graph: row.graph,
    settings: row.settings,
    variables: row.variables,
    checksum: row.checksum,
    comment: row.comment,
    publishedAt: row.publishedAt,
    createdBy: row.createdBy,
  } as unknown as VersionRow;
}

export class AutomationWorkflowRepository {
  async list(sql: SqlExecutor, workspaceId: string, limit: number, offset: number) {
    // const items = await sql.query<WorkflowRow>(
    //   `SELECT id, name, description, status, graph, settings,
    //           webhook_token AS "webhookToken",
    //           form_token AS "formToken",
    //           schedule_interval_minutes AS "scheduleIntervalMinutes",
    //           last_scheduled_at AS "lastScheduledAt",
    //           folder_id AS "folderId",
    //           execution_count AS "executionCount",
    //           success_count AS "successCount",
    //           error_count AS "errorCount",
    //           last_executed_at AS "lastExecutedAt",
    //           last_execution_status AS "lastExecutionStatus",
    //           created_by AS "createdBy", updated_by AS "updatedBy",
    //           created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_workflows
    //     WHERE workspace_id = $1 AND deleted_at IS NULL
    //     ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
    //   [workspaceId],
    // );
    // const totalRows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM automation_workflows WHERE workspace_id = $1 AND deleted_at IS NULL`,
    //   [workspaceId],
    // );
    const where = { workspaceId, deletedAt: IsNull() };
    const items = await orm().find(AutomationWorkflowRecord, {
      where,
      order: { updatedAt: 'DESC' },
      take: limit,
      skip: offset,
    });
    const total = await orm().count(AutomationWorkflowRecord, { where });
    return { items: items.map(toWorkflowRow), total };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    // const rows = await sql.query<WorkflowRow>(
    //   `SELECT id, name, description, status, graph, settings,
    //           webhook_token AS "webhookToken",
    //           form_token AS "formToken",
    //           schedule_interval_minutes AS "scheduleIntervalMinutes",
    //           last_scheduled_at AS "lastScheduledAt",
    //           folder_id AS "folderId",
    //           execution_count AS "executionCount",
    //           success_count AS "successCount",
    //           error_count AS "errorCount",
    //           last_executed_at AS "lastExecutedAt",
    //           last_execution_status AS "lastExecutionStatus",
    //           created_by AS "createdBy", updated_by AS "updatedBy",
    //           created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_workflows
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(AutomationWorkflowRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    return row === null ? null : toWorkflowRow(row);
  }

  async findByWebhookToken(sql: SqlExecutor, workspaceId: string, token: string) {
    // const rows = await sql.query<WorkflowRow & { workspaceId: string }>(
    //   `SELECT id, workspace_id AS "workspaceId", name, description, status, graph, settings,
    //           webhook_token AS "webhookToken",
    //           form_token AS "formToken",
    //           schedule_interval_minutes AS "scheduleIntervalMinutes",
    //           last_scheduled_at AS "lastScheduledAt",
    //           folder_id AS "folderId",
    //           execution_count AS "executionCount",
    //           success_count AS "successCount",
    //           error_count AS "errorCount",
    //           last_executed_at AS "lastExecutedAt",
    //           last_execution_status AS "lastExecutionStatus",
    //           created_by AS "createdBy", updated_by AS "updatedBy",
    //           created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_workflows
    //     WHERE workspace_id = $1 AND webhook_token = $2 AND status = 'active' AND deleted_at IS NULL`,
    //   [workspaceId, token],
    // );
    const row = await orm().findOne(AutomationWorkflowRecord, {
      where: { workspaceId, webhookToken: token, status: 'active', deletedAt: IsNull() },
    });
    return row === null ? null : { ...toWorkflowRow(row), workspaceId: row.workspaceId };
  }

  async findByFormToken(sql: SqlExecutor, workspaceId: string, token: string) {
    // const rows = await sql.query<WorkflowRow & { workspaceId: string }>(
    //   `SELECT id, workspace_id AS "workspaceId", name, description, status, graph, settings,
    //           webhook_token AS "webhookToken",
    //           form_token AS "formToken",
    //           schedule_interval_minutes AS "scheduleIntervalMinutes",
    //           last_scheduled_at AS "lastScheduledAt",
    //           folder_id AS "folderId",
    //           execution_count AS "executionCount",
    //           success_count AS "successCount",
    //           error_count AS "errorCount",
    //           last_executed_at AS "lastExecutedAt",
    //           last_execution_status AS "lastExecutionStatus",
    //           created_by AS "createdBy", updated_by AS "updatedBy",
    //           created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_workflows
    //     WHERE workspace_id = $1 AND form_token = $2 AND status = 'active' AND deleted_at IS NULL`,
    //   [workspaceId, token],
    // );
    const row = await orm().findOne(AutomationWorkflowRecord, {
      where: { workspaceId, formToken: token, status: 'active', deletedAt: IsNull() },
    });
    return row === null ? null : { ...toWorkflowRow(row), workspaceId: row.workspaceId };
  }

  async listDueSchedules(sql: SqlExecutor, limit = 20) {
    return sql.query<{ id: string; workspaceId: string; scheduleCron: string | null; scheduleTimezone: string | null; nextRunAt: string | null }>(
      `SELECT id, workspace_id AS "workspaceId", schedule_cron AS "scheduleCron",
              schedule_timezone AS "scheduleTimezone", next_run_at AS "nextRunAt"
         FROM automation_workflows
        WHERE status = 'active' AND deleted_at IS NULL
          AND (
            (
              schedule_cron IS NULL
              AND schedule_interval_minutes IS NOT NULL
              AND schedule_interval_minutes > 0
              AND (
                last_scheduled_at IS NULL
                OR last_scheduled_at + (schedule_interval_minutes || ' minutes')::interval <= now()
              )
            )
            OR (schedule_cron IS NOT NULL AND (next_run_at IS NULL OR next_run_at <= now()))
          )
        ORDER BY COALESCE(next_run_at, last_scheduled_at) NULLS FIRST
        LIMIT ${limit}`,
    );
  }

  /**
   * Moves a cron schedule to its next fire time. Only succeeds when `next_run_at` still holds
   * `expected`, so two app instances never fire the same slot.
   */
  async advanceCron(sql: SqlExecutor, workspaceId: string, id: string, expected: string | null, next: Date | null, fired: boolean): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE automation_workflows
          SET next_run_at = $4${fired ? ', last_scheduled_at = now()' : ''}
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL
          AND date_trunc('milliseconds', next_run_at) IS NOT DISTINCT FROM $3::timestamptz
        RETURNING id`,
      [workspaceId, id, expected, next],
    );
    return rows.length > 0;
  }

  /** Recomputes cron columns from the schedule trigger in `graph`. */
  async syncSchedule(sql: SqlExecutor, workspaceId: string, id: string, graph?: unknown): Promise<void> {
    let g = graph;
    if (g === undefined) {
      const rows = await sql.query<{ graph: unknown }>(
        `SELECT graph FROM automation_workflows WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [workspaceId, id],
      );
      g = rows[0]?.graph;
    }
    const rule = scheduleRuleFromGraph(g);
    const next = rule ? nextCronRun(rule.cron, rule.timezone) : null;
    await sql.query(
      `UPDATE automation_workflows SET schedule_cron = $3, schedule_timezone = $4, next_run_at = $5
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, rule?.cron ?? null, rule?.timezone ?? null, next],
    );
  }

  async touchScheduled(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE automation_workflows SET last_scheduled_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO automation_workflows (id, workspace_id, name, description, status, graph, settings, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.description ?? null,
        row.status ?? 'draft',
        JSON.stringify(row.graph ?? { nodes: [], edges: [] }),
        JSON.stringify(row.settings ?? {}),
        row.createdBy ?? null,
        row.updatedBy ?? null,
      ],
    );
    await this.syncSchedule(sql, String(row.workspaceId), String(row.id), row.graph ?? null);
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const sets: string[] = [];
    const vals: unknown[] = [workspaceId, id];
    let i = 3;
    if (patch.name !== undefined) {
      sets.push(`name = $${i++}`);
      vals.push(patch.name);
    }
    if (patch.description !== undefined) {
      sets.push(`description = $${i++}`);
      vals.push(patch.description);
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${i++}`);
      vals.push(patch.status);
    }
    if (patch.graph !== undefined) {
      sets.push(`graph = $${i++}`);
      vals.push(JSON.stringify(patch.graph));
    }
    if (patch.settings !== undefined) {
      sets.push(`settings = $${i++}`);
      vals.push(JSON.stringify(patch.settings));
    }
    if (patch.webhookToken !== undefined) {
      sets.push(`webhook_token = $${i++}`);
      vals.push(patch.webhookToken);
    }
    if (patch.formToken !== undefined) {
      sets.push(`form_token = $${i++}`);
      vals.push(patch.formToken);
    }
    if (patch.scheduleIntervalMinutes !== undefined) {
      sets.push(`schedule_interval_minutes = $${i++}`);
      vals.push(patch.scheduleIntervalMinutes);
    }
    if (patch.updatedBy !== undefined) {
      sets.push(`updated_by = $${i++}`);
      vals.push(patch.updatedBy);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE automation_workflows SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      vals,
    );
    if (patch.graph !== undefined || patch.status === 'active') {
      await this.syncSchedule(sql, workspaceId, id, patch.graph);
    }
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE automation_workflows SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }

  async listFiltered(
    sql: SqlExecutor,
    workspaceId: string,
    opts: {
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
    const params: unknown[] = [workspaceId];
    const conditions: string[] = ['w.workspace_id = $1', 'w.deleted_at IS NULL'];
    let pi = 2;

    if (opts.search) {
      conditions.push(`lower(w.name) LIKE $${pi}`);
      params.push(`%${opts.search.toLowerCase()}%`);
      pi++;
    }
    if (opts.status) {
      conditions.push(`w.status = $${pi}`);
      params.push(opts.status);
      pi++;
    }
    if (opts.folderId) {
      conditions.push(`w.folder_id = $${pi}`);
      params.push(opts.folderId);
      pi++;
    }

    let join = '';
    if (opts.tagId) {
      join = `JOIN automation_workflow_tag_links tl ON tl.workflow_id = w.id AND tl.tag_id = $${pi}`;
      params.push(opts.tagId);
      pi++;
    }

    const sortCol =
      opts.sortBy === 'name'
        ? 'w.name'
        : opts.sortBy === 'createdAt'
          ? 'w.created_at'
          : opts.sortBy === 'lastExecutedAt'
            ? 'w.last_executed_at'
            : 'w.updated_at';
    const sortDir = opts.sortDir === 'asc' ? 'ASC' : 'DESC';
    const pageSize = opts.pageSize && opts.pageSize > 0 ? Math.min(opts.pageSize, 100) : 25;
    const page = opts.page && opts.page > 0 ? opts.page : 1;
    const offset = (page - 1) * pageSize;

    const where = conditions.join(' AND ');

    const items = await sql.query<WorkflowRow>(
      `SELECT w.id, w.name, w.description, w.status, w.graph, w.settings,
              w.webhook_token AS "webhookToken",
              w.form_token AS "formToken",
              w.schedule_interval_minutes AS "scheduleIntervalMinutes",
              w.last_scheduled_at AS "lastScheduledAt",
              w.folder_id AS "folderId",
              w.execution_count AS "executionCount",
              w.success_count AS "successCount",
              w.error_count AS "errorCount",
              w.last_executed_at AS "lastExecutedAt",
              w.last_execution_status AS "lastExecutionStatus",
              w.created_by AS "createdBy", w.updated_by AS "updatedBy",
              w.created_at AS "createdAt", w.updated_at AS "updatedAt"
         FROM automation_workflows w
         ${join}
        WHERE ${where}
        ORDER BY ${sortCol} ${sortDir} NULLS LAST
        LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );

    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_workflows w ${join} WHERE ${where}`,
      params,
    );

    return { items, total: Number(totalRows[0]?.count ?? 0), page, pageSize };
  }

  async incrementExecutionCount(
    sql: SqlExecutor,
    workspaceId: string,
    workflowId: string,
    success: boolean,
  ): Promise<void> {
    const col = success ? 'success_count' : 'error_count';
    const status = success ? 'success' : 'error';
    await sql.query(
      `UPDATE automation_workflows
          SET execution_count = execution_count + 1,
              ${col} = ${col} + 1,
              last_executed_at = now(),
              last_execution_status = '${status}',
              updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, workflowId],
    );
  }

  async bulkUpdateStatus(
    sql: SqlExecutor,
    workspaceId: string,
    workflowIds: string[],
    status: string,
  ): Promise<void> {
    if (workflowIds.length === 0) return;
    const placeholders = workflowIds.map((_, i) => `$${i + 3}`).join(', ');
    await sql.query(
      `UPDATE automation_workflows SET status = $2, updated_at = now()
        WHERE workspace_id = $1 AND id IN (${placeholders}) AND deleted_at IS NULL`,
      [workspaceId, status, ...workflowIds],
    );
  }

  async bulkDelete(sql: SqlExecutor, workspaceId: string, workflowIds: string[]): Promise<void> {
    if (workflowIds.length === 0) return;
    const placeholders = workflowIds.map((_, i) => `$${i + 2}`).join(', ');
    await sql.query(
      `UPDATE automation_workflows SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id IN (${placeholders})`,
      [workspaceId, ...workflowIds],
    );
  }

  async countByStatus(
    sql: SqlExecutor,
    workspaceId: string,
  ): Promise<{ total: number; active: number; inactive: number; archived: number; draft: number }> {
    const rows = await sql.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count
         FROM automation_workflows
        WHERE workspace_id = $1 AND deleted_at IS NULL
        GROUP BY status`,
      [workspaceId],
    );
    const result = { total: 0, active: 0, inactive: 0, archived: 0, draft: 0 };
    for (const r of rows) {
      const n = Number(r.count);
      if (r.status === 'active') result.active = n;
      else if (r.status === 'draft') result.draft = n;
      else if (r.status === 'archived') result.archived = n;
      else if (r.status === 'inactive') result.inactive = n;
      result.total += n;
    }
    return result;
  }

  async setActiveVersionId(
    sql: SqlExecutor,
    workspaceId: string,
    workflowId: string,
    versionId: string,
  ): Promise<void> {
    await sql.query(
      `UPDATE automation_workflows SET active_version_id = $3, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, workflowId, versionId],
    );
  }
}

export class AutomationExecutionRepository {
  async list(sql: SqlExecutor, workspaceId: string, workflowId: string | null, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE e.workspace_id = $1`;
    if (workflowId) {
      params.push(workflowId);
      where += ` AND e.workflow_id = $${params.length}`;
    }
    const items = await sql.query<ExecutionRow>(
      `SELECT e.id, e.workflow_id AS "workflowId", w.name AS "workflowName", e.status, e.mode,
              e.started_at AS "startedAt", e.finished_at AS "finishedAt", e.error_message AS "errorMessage",
              e.run_data AS "runData"
         FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id
        ${where}
        ORDER BY e.started_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_executions e ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await sql.query<ExecutionRow>(
      `SELECT e.id, e.workflow_id AS "workflowId", w.name AS "workflowName", e.status, e.mode,
              e.started_at AS "startedAt", e.finished_at AS "finishedAt", e.error_message AS "errorMessage",
              e.run_data AS "runData", e.trigger_data AS "triggerData", e.started_by AS "startedBy"
         FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id
        WHERE e.workspace_id = $1 AND e.id = $2`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO automation_executions (id, workspace_id, workflow_id, status, mode, trigger_data, run_data, started_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        row.id,
        row.workspaceId,
        row.workflowId,
        row.status ?? 'running',
        row.mode ?? 'manual',
        row.triggerData ? JSON.stringify(row.triggerData) : null,
        JSON.stringify(row.runData ?? {}),
        row.startedBy ?? null,
      ],
    );
  }

  async countRunsSince(sql: SqlExecutor, workspaceId: string, sinceIso: string): Promise<number> {
    const rows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_executions
        WHERE workspace_id = $1 AND started_at >= $2::timestamptz`,
      [workspaceId, sinceIso],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async finish(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { status: string; runData?: Record<string, unknown>; errorMessage?: string | null },
  ): Promise<void> {
    const finished = patch.status === 'waiting' ? 'NULL' : 'now()';
    await sql.query(
      `UPDATE automation_executions SET status = $3, run_data = $4, error_message = $5, finished_at = ${finished}
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, patch.status, JSON.stringify(patch.runData ?? {}), patch.errorMessage ?? null],
    );
  }

  async markRunning(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE automation_executions SET status = 'running', finished_at = NULL
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }

  async attachRunData(sql: SqlExecutor, workspaceId: string, id: string, runData: Record<string, unknown>): Promise<void> {
    await sql.query(
      `UPDATE automation_executions SET run_data = $3 WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, JSON.stringify(runData)],
    );
  }

  /** Atomically claims a waiting run so two reviewers cannot resume it twice. */
  async claimWaiting(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE automation_executions SET status = 'running'
        WHERE workspace_id = $1 AND id = $2 AND status = 'waiting'
        RETURNING id`,
      [workspaceId, id],
    );
    return rows.length > 0;
  }

  async listWaiting(sql: SqlExecutor, workspaceId: string, limit: number, offset = 0) {
    return sql.query<ExecutionRow>(
      `SELECT e.id, e.workflow_id AS "workflowId", w.name AS "workflowName", e.status, e.mode,
              e.started_at AS "startedAt", e.finished_at AS "finishedAt", e.error_message AS "errorMessage",
              e.run_data AS "runData"
         FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id
        WHERE e.workspace_id = $1 AND e.status = 'waiting'
        ORDER BY e.started_at DESC
        LIMIT $2 OFFSET $3`,
      [workspaceId, limit, offset],
    );
  }

  async countWaiting(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM automation_executions
        WHERE workspace_id = $1 AND status = 'waiting'`,
      [workspaceId],
    );
    return rows[0]?.count ?? 0;
  }

  async countByStatus(
    sql: SqlExecutor,
    workspaceId: string,
  ): Promise<{ total: number; success: number; error: number }> {
    const rows = await sql.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count
         FROM automation_executions
        WHERE workspace_id = $1
        GROUP BY status`,
      [workspaceId],
    );
    const result = { total: 0, success: 0, error: 0 };
    for (const r of rows) {
      const n = Number(r.count);
      if (r.status === 'success') result.success = n;
      if (r.status === 'error') result.error = n;
      result.total += n;
    }
    return result;
  }

  async setDurationMs(
    sql: SqlExecutor,
    workspaceId: string,
    executionId: string,
    durationMs: number,
  ): Promise<void> {
    await sql.query(
      `UPDATE automation_executions SET duration_ms = $3 WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, executionId, durationMs],
    );
  }
}

export class AutomationCredentialRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { q?: string; type?: string; skip?: number; take?: number } = {},
  ) {
    const params: unknown[] = [workspaceId];
    let where = `workspace_id = $1 AND deleted_at IS NULL`;
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND name ILIKE $${params.length}`;
    }
    if (filter.type === 'app') where += ` AND type LIKE 'app:%'`;
    else if (filter.type) {
      params.push(filter.type);
      where += ` AND type = $${params.length}`;
    }
    let limit = '';
    if (filter.take != null) {
      params.push(filter.take, filter.skip ?? 0);
      limit = ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }
    return sql.query<CredentialRow>(
      `SELECT id, name, type, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_credentials
        WHERE ${where}
        ORDER BY name ASC${limit}`,
      params,
    );
  }

  async count(sql: SqlExecutor, workspaceId: string, filter: { q?: string; type?: string } = {}) {
    const params: unknown[] = [workspaceId];
    let where = `workspace_id = $1 AND deleted_at IS NULL`;
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND name ILIKE $${params.length}`;
    }
    if (filter.type === 'app') where += ` AND type LIKE 'app:%'`;
    else if (filter.type) {
      params.push(filter.type);
      where += ` AND type = $${params.length}`;
    }
    const rows = await sql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM automation_credentials WHERE ${where}`,
      params,
    );
    return rows[0]?.count ?? 0;
  }

  async summary(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ total: number; apps: number; oauth: number; types: string[] | null }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE type LIKE 'app:%')::int AS apps,
              count(*) FILTER (WHERE type = 'oauth2')::int AS oauth,
              coalesce(array_agg(DISTINCT CASE WHEN type LIKE 'app:%' THEN 'app' ELSE type END), '{}') AS types
         FROM automation_credentials
        WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    return rows[0] ?? { total: 0, apps: 0, oauth: 0, types: [] };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    // const rows = await sql.query<CredentialRow>(
    //   `SELECT id, name, type, created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_credentials
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(AutomationCredentialRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    return row === null ? null : toCredentialRow(row);
  }

  async findSecret(sql: SqlExecutor, workspaceId: string, id: string) {
    // const rows = await sql.query<CredentialSecretRow>(
    //   `SELECT id, name, type, data, created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_credentials
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(AutomationCredentialRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return { ...toCredentialRow(row), data: row.data } as CredentialSecretRow;
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO automation_credentials (id, workspace_id, name, type, data, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.id, row.workspaceId, row.name, row.type ?? 'generic', JSON.stringify(row.data ?? {}), row.createdBy ?? null],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const sets: string[] = [];
    const vals: unknown[] = [workspaceId, id];
    let i = 3;
    if (patch.name !== undefined) {
      sets.push(`name = $${i++}`);
      vals.push(patch.name);
    }
    if (patch.type !== undefined) {
      sets.push(`type = $${i++}`);
      vals.push(patch.type);
    }
    if (patch.data !== undefined) {
      sets.push(`data = $${i++}`);
      vals.push(JSON.stringify(patch.data));
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE automation_credentials SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      vals,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE automation_credentials SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }
}

export class AutomationFolderRepository {
  async list(sql: SqlExecutor, workspaceId: string) {
    // return sql.query<FolderRow>(
    //   `SELECT id, workspace_id AS "workspaceId", name,
    //           parent_id AS "parentId",
    //           sort_order AS "sortOrder",
    //           created_by AS "createdBy",
    //           created_at AS "createdAt",
    //           updated_at AS "updatedAt"
    //      FROM automation_workflow_folders
    //     WHERE workspace_id = $1 AND deleted_at IS NULL
    //     ORDER BY sort_order ASC`,
    //   [workspaceId],
    // );
    const rows = await orm().find(AutomationWorkflowFolderRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { sortOrder: 'ASC' },
    });
    return rows.map(toFolderRow);
  }

  async find(sql: SqlExecutor, workspaceId: string, folderId: string) {
    // const rows = await sql.query<FolderRow>(
    //   `SELECT id, workspace_id AS "workspaceId", name,
    //           parent_id AS "parentId",
    //           sort_order AS "sortOrder",
    //           created_by AS "createdBy",
    //           created_at AS "createdAt",
    //           updated_at AS "updatedAt"
    //      FROM automation_workflow_folders
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, folderId],
    // );
    const row = await orm().findOne(AutomationWorkflowFolderRecord, {
      where: { workspaceId, id: folderId, deletedAt: IsNull() },
    });
    return row === null ? null : toFolderRow(row);
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    name: string,
    parentId: string | null,
    sortOrder: number,
    createdBy: string,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO automation_workflow_folders (id, workspace_id, name, parent_id, sort_order, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, workspaceId, name, parentId, sortOrder, createdBy],
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    name: string,
    parentId: string | null,
    sortOrder: number,
  ): Promise<void> {
    await sql.query(
      `UPDATE automation_workflow_folders
          SET name = $3, parent_id = $4, sort_order = $5, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, name, parentId, sortOrder],
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE automation_workflow_folders SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }
}

export class AutomationTagRepository {
  async list(sql: SqlExecutor, workspaceId: string) {
    // return sql.query<TagRow>(
    //   `SELECT id, workspace_id AS "workspaceId", name, color,
    //           created_at AS "createdAt"
    //      FROM automation_workflow_tags
    //     WHERE workspace_id = $1
    //     ORDER BY name ASC`,
    //   [workspaceId],
    // );
    const rows = await orm().find(AutomationWorkflowTagRecord, {
      where: { workspaceId },
      order: { name: 'ASC' },
    });
    return rows.map(toTagRow);
  }

  async find(sql: SqlExecutor, workspaceId: string, tagId: string) {
    // const rows = await sql.query<TagRow>(
    //   `SELECT id, workspace_id AS "workspaceId", name, color,
    //           created_at AS "createdAt"
    //      FROM automation_workflow_tags
    //     WHERE workspace_id = $1 AND id = $2`,
    //   [workspaceId, tagId],
    // );
    const row = await orm().findOne(AutomationWorkflowTagRecord, {
      where: { workspaceId, id: tagId },
    });
    return row === null ? null : toTagRow(row);
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    name: string,
    color: string,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO automation_workflow_tags (id, workspace_id, name, color)
       VALUES ($1, $2, $3, $4)`,
      [id, workspaceId, name, color],
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    name: string,
    color: string,
  ): Promise<void> {
    await sql.query(
      `UPDATE automation_workflow_tags SET name = $3, color = $4
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, name, color],
    );
  }

  async delete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `DELETE FROM automation_workflow_tags WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }

  async linkWorkflow(sql: SqlExecutor, workflowId: string, tagId: string): Promise<void> {
    await sql.query(
      `INSERT INTO automation_workflow_tag_links (workflow_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [workflowId, tagId],
    );
  }

  async unlinkWorkflow(sql: SqlExecutor, workflowId: string, tagId: string): Promise<void> {
    await sql.query(
      `DELETE FROM automation_workflow_tag_links WHERE workflow_id = $1 AND tag_id = $2`,
      [workflowId, tagId],
    );
  }

  async tagsForWorkflow(sql: SqlExecutor, workflowId: string) {
    return sql.query<TagRow>(
      `SELECT t.id, t.workspace_id AS "workspaceId", t.name, t.color,
              t.created_at AS "createdAt"
         FROM automation_workflow_tags t
         JOIN automation_workflow_tag_links tl ON tl.tag_id = t.id
        WHERE tl.workflow_id = $1
        ORDER BY t.name ASC`,
      [workflowId],
    );
  }

  async tagsForWorkflows(sql: SqlExecutor, workflowIds: string[]) {
    if (workflowIds.length === 0) return new Map<string, TagRow[]>();
    const placeholders = workflowIds.map((_, i) => `$${i + 1}`).join(', ');
    const rows = await sql.query<TagRow & { workflowId: string }>(
      `SELECT tl.workflow_id AS "workflowId",
              t.id, t.workspace_id AS "workspaceId", t.name, t.color,
              t.created_at AS "createdAt"
         FROM automation_workflow_tags t
         JOIN automation_workflow_tag_links tl ON tl.tag_id = t.id
        WHERE tl.workflow_id IN (${placeholders})
        ORDER BY t.name ASC`,
      workflowIds,
    );
    const map = new Map<string, TagRow[]>();
    for (const r of rows) {
      const wfId = r.workflowId;
      if (!map.has(wfId)) map.set(wfId, []);
      map.get(wfId)!.push({ id: r.id, workspaceId: r.workspaceId, name: r.name, color: r.color, createdAt: r.createdAt });
    }
    return map;
  }
}

export class AutomationVersionRepository {
  async listForWorkflow(sql: SqlExecutor, workflowId: string) {
    // return sql.query<VersionRow>(
    //   `SELECT id, workflow_id AS "workflowId",
    //           version_number AS "versionNumber",
    //           graph, settings, variables,
    //           checksum, comment,
    //           published_at AS "publishedAt",
    //           created_by AS "createdBy"
    //      FROM automation_workflow_versions
    //     WHERE workflow_id = $1
    //     ORDER BY version_number DESC`,
    //   [workflowId],
    // );
    const rows = await orm().find(AutomationWorkflowVersionRecord, {
      where: { workflowId },
      order: { versionNumber: 'DESC' },
    });
    return rows.map(toVersionRow);
  }

  async find(sql: SqlExecutor, workflowId: string, versionId: string) {
    // const rows = await sql.query<VersionRow>(
    //   `SELECT id, workflow_id AS "workflowId",
    //           version_number AS "versionNumber",
    //           graph, settings, variables,
    //           checksum, comment,
    //           published_at AS "publishedAt",
    //           created_by AS "createdBy"
    //      FROM automation_workflow_versions
    //     WHERE workflow_id = $1 AND id = $2`,
    //   [workflowId, versionId],
    // );
    const row = await orm().findOne(AutomationWorkflowVersionRecord, {
      where: { workflowId, id: versionId },
    });
    return row === null ? null : toVersionRow(row);
  }

  async findLatest(sql: SqlExecutor, workflowId: string) {
    // const rows = await sql.query<VersionRow>(
    //   `SELECT id, workflow_id AS "workflowId",
    //           version_number AS "versionNumber",
    //           graph, settings, variables,
    //           checksum, comment,
    //           published_at AS "publishedAt",
    //           created_by AS "createdBy"
    //      FROM automation_workflow_versions
    //     WHERE workflow_id = $1
    //     ORDER BY version_number DESC LIMIT 1`,
    //   [workflowId],
    // );
    const row = await orm().findOne(AutomationWorkflowVersionRecord, {
      where: { workflowId },
      order: { versionNumber: 'DESC' },
    });
    return row === null ? null : toVersionRow(row);
  }

  async nextVersionNumber(sql: SqlExecutor, workflowId: string): Promise<number> {
    const rows = await sql.query<{ max: string | null }>(
      `SELECT max(version_number)::text AS max FROM automation_workflow_versions WHERE workflow_id = $1`,
      [workflowId],
    );
    return (Number(rows[0]?.max ?? 0)) + 1;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workflowId: string,
    versionNumber: number,
    graph: unknown,
    settings: unknown,
    variables: unknown,
    checksum: string | null,
    comment: string | null,
    createdBy: string,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO automation_workflow_versions
        (id, workflow_id, version_number, graph, settings, variables, checksum, comment, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        workflowId,
        versionNumber,
        JSON.stringify(graph),
        JSON.stringify(settings),
        JSON.stringify(variables),
        checksum,
        comment,
        createdBy,
      ],
    );
  }
}
