import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type VariableRow = {
  id: string;
  key: string;
  value: string;
  isSecret: boolean;
  description: string | null;
  createdAt: string;
  updatedAt: string;
};

export type KvRow = {
  namespace: string;
  key: string;
  value: unknown;
  expiresAt: string | null;
  updatedAt: string;
};

export type AuditRow = {
  id: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  entityName: string | null;
  details: Record<string, unknown>;
  createdAt: string;
};

export type ExecutionSearch = {
  workflowId?: string;
  status?: string;
  mode?: string;
  from?: string;
  to?: string;
  q?: string;
  limit: number;
  offset: number;
};

const LIVE = `(expires_at IS NULL OR expires_at > now())`;

export class AutomationVariableRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    page?: { skip: number; take: number } | null,
  ): Promise<VariableRow[]> {
    if (!page) {
      return sql.query<VariableRow>(
        `SELECT id, key, value, is_secret AS "isSecret", description,
                created_at AS "createdAt", updated_at AS "updatedAt"
           FROM automation_variables WHERE workspace_id = $1 ORDER BY key ASC`,
        [workspaceId],
      );
    }
    return sql.query<VariableRow>(
      `SELECT id, key, value, is_secret AS "isSecret", description,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_variables WHERE workspace_id = $1 ORDER BY key ASC
         LIMIT $2 OFFSET $3`,
      [workspaceId, page.take, page.skip],
    );
  }

  async count(sql: SqlExecutor, workspaceId: string): Promise<number> {
    const rows = await sql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM automation_variables WHERE workspace_id = $1`,
      [workspaceId],
    );
    return rows[0]?.count ?? 0;
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<VariableRow | null> {
    const rows = await sql.query<VariableRow>(
      `SELECT id, key, value, is_secret AS "isSecret", description,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_variables WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findByKey(sql: SqlExecutor, workspaceId: string, key: string): Promise<VariableRow | null> {
    const rows = await sql.query<VariableRow>(
      `SELECT id, key, value, is_secret AS "isSecret", description,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_variables WHERE workspace_id = $1 AND key = $2`,
      [workspaceId, key],
    );
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    row: { workspaceId: string; key: string; value: string; isSecret: boolean; description: string | null; actorId: string },
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO automation_variables (id, workspace_id, key, value, is_secret, description, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [id, row.workspaceId, row.key, row.value, row.isSecret, row.description, row.actorId],
    );
    return id;
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { key?: string; value?: string; isSecret?: boolean; description?: string | null },
    actorId: string,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id, actorId];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.key !== undefined) add('key', patch.key);
    if (patch.value !== undefined) add('value', patch.value);
    if (patch.isSecret !== undefined) add('is_secret', patch.isSecret);
    if (patch.description !== undefined) add('description', patch.description);
    await sql.query(
      `UPDATE automation_variables SET ${[...sets, 'updated_by = $3', 'updated_at = now()'].join(', ')}
        WHERE workspace_id = $1 AND id = $2`,
      params,
    );
  }

  async delete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(`DELETE FROM automation_variables WHERE workspace_id = $1 AND id = $2`, [workspaceId, id]);
  }

  async asMap(sql: SqlExecutor, workspaceId: string): Promise<Record<string, string>> {
    const rows = await sql.query<{ key: string; value: string }>(
      `SELECT key, value FROM automation_variables WHERE workspace_id = $1`,
      [workspaceId],
    );
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
}

export class AutomationKvRepository {
  async get(sql: SqlExecutor, workspaceId: string, namespace: string, key: string): Promise<unknown> {
    const rows = await sql.query<{ value: unknown }>(
      `SELECT value FROM automation_kv_store
        WHERE workspace_id = $1 AND namespace = $2 AND key = $3 AND ${LIVE}`,
      [workspaceId, namespace, key],
    );
    return rows.length === 0 ? undefined : rows[0]!.value;
  }

  async set(
    sql: SqlExecutor,
    workspaceId: string,
    namespace: string,
    key: string,
    value: unknown,
    ttlSeconds: number | null = null,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO automation_kv_store (workspace_id, namespace, key, value, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(secs => $5::int) END)
       ON CONFLICT (workspace_id, namespace, key)
       DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at, updated_at = now()`,
      [workspaceId, namespace, key, JSON.stringify(value ?? null), ttlSeconds],
    );
  }

  async delete(sql: SqlExecutor, workspaceId: string, namespace: string, key: string): Promise<boolean> {
    const rows = await sql.query<{ key: string }>(
      `DELETE FROM automation_kv_store WHERE workspace_id = $1 AND namespace = $2 AND key = $3 RETURNING key`,
      [workspaceId, namespace, key],
    );
    return rows.length > 0;
  }

  async increment(
    sql: SqlExecutor,
    workspaceId: string,
    namespace: string,
    key: string,
    by: number,
    ttlSeconds: number | null = null,
  ): Promise<number> {
    const rows = await sql.query<{ value: unknown }>(
      `INSERT INTO automation_kv_store (workspace_id, namespace, key, value, expires_at)
       VALUES ($1, $2, $3, to_jsonb($4::numeric),
               CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(secs => $5::int) END)
       ON CONFLICT (workspace_id, namespace, key) DO UPDATE SET
         value = to_jsonb(
           CASE WHEN automation_kv_store.expires_at IS NOT NULL AND automation_kv_store.expires_at <= now() THEN 0
                WHEN jsonb_typeof(automation_kv_store.value) = 'number' THEN (automation_kv_store.value)::text::numeric
                ELSE 0 END + $4::numeric),
         expires_at = CASE
           WHEN automation_kv_store.expires_at IS NOT NULL AND automation_kv_store.expires_at > now()
             THEN automation_kv_store.expires_at
           ELSE EXCLUDED.expires_at END,
         updated_at = now()
       RETURNING value`,
      [workspaceId, namespace, key, by, ttlSeconds],
    );
    return Number(rows[0]?.value ?? 0);
  }

  async append(
    sql: SqlExecutor,
    workspaceId: string,
    namespace: string,
    key: string,
    value: unknown,
    maxLength: number,
  ): Promise<unknown[]> {
    const rows = await sql.query<{ value: unknown }>(
      `INSERT INTO automation_kv_store (workspace_id, namespace, key, value)
       VALUES ($1, $2, $3, jsonb_build_array($4::jsonb))
       ON CONFLICT (workspace_id, namespace, key) DO UPDATE SET
         value = CASE
           WHEN jsonb_typeof(automation_kv_store.value) = 'array'
                AND (automation_kv_store.expires_at IS NULL OR automation_kv_store.expires_at > now())
             THEN automation_kv_store.value || jsonb_build_array($4::jsonb)
           ELSE jsonb_build_array($4::jsonb) END,
         updated_at = now()
       RETURNING value`,
      [workspaceId, namespace, key, JSON.stringify(value ?? null)],
    );
    const list = Array.isArray(rows[0]?.value) ? (rows[0]!.value as unknown[]) : [];
    if (list.length > maxLength) {
      const trimmed = list.slice(list.length - maxLength);
      await this.set(sql, workspaceId, namespace, key, trimmed);
      return trimmed;
    }
    return list;
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    opts: { namespace?: string; q?: string; limit: number; offset: number },
  ): Promise<{ items: KvRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE workspace_id = $1 AND ${LIVE}`;
    if (opts.namespace) {
      params.push(opts.namespace);
      where += ` AND namespace = $${params.length}`;
    }
    if (opts.q) {
      params.push(`%${opts.q.toLowerCase()}%`);
      where += ` AND (lower(key) LIKE $${params.length} OR lower(namespace) LIKE $${params.length})`;
    }
    const items = await sql.query<KvRow>(
      `SELECT namespace, key, value, expires_at AS "expiresAt", updated_at AS "updatedAt"
         FROM automation_kv_store ${where}
        ORDER BY updated_at DESC LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      params,
    );
    const total = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_kv_store ${where}`,
      params,
    );
    return { items, total: Number(total[0]?.count ?? 0) };
  }

  async namespaces(sql: SqlExecutor, workspaceId: string) {
    return sql.query<{ namespace: string; keys: number }>(
      `SELECT namespace, count(*)::int AS keys FROM automation_kv_store
        WHERE workspace_id = $1 AND ${LIVE} GROUP BY namespace ORDER BY namespace`,
      [workspaceId],
    );
  }

  async clearNamespace(sql: SqlExecutor, workspaceId: string, namespace: string): Promise<number> {
    const rows = await sql.query<{ key: string }>(
      `DELETE FROM automation_kv_store WHERE workspace_id = $1 AND namespace = $2 RETURNING key`,
      [workspaceId, namespace],
    );
    return rows.length;
  }

  async purgeExpired(sql: SqlExecutor): Promise<number> {
    const rows = await sql.query<{ key: string }>(
      `DELETE FROM automation_kv_store WHERE expires_at IS NOT NULL AND expires_at <= now() RETURNING key`,
    );
    return rows.length;
  }
}

export class AutomationAuditRepository {
  async record(
    sql: SqlExecutor,
    event: {
      workspaceId: string;
      actorId: string | null;
      action: string;
      entityType: string;
      entityId?: string | null;
      entityName?: string | null;
      details?: Record<string, unknown>;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO automation_audit_events (id, workspace_id, actor_id, action, entity_type, entity_id, entity_name, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        event.workspaceId,
        event.actorId,
        event.action,
        event.entityType,
        event.entityId ?? null,
        event.entityName ?? null,
        JSON.stringify(event.details ?? {}),
      ],
    );
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    opts: { entityType?: string; entityId?: string; action?: string; limit: number; offset: number },
  ): Promise<{ items: AuditRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let where = `WHERE a.workspace_id = $1`;
    if (opts.entityType) {
      params.push(opts.entityType);
      where += ` AND a.entity_type = $${params.length}`;
    }
    if (opts.entityId) {
      params.push(opts.entityId);
      where += ` AND a.entity_id = $${params.length}`;
    }
    if (opts.action) {
      params.push(`${opts.action}%`);
      where += ` AND a.action LIKE $${params.length}`;
    }
    const items = await sql.query<AuditRow>(
      `SELECT a.id, a.actor_id AS "actorId",
              COALESCE(NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email) AS "actorName",
              a.action, a.entity_type AS "entityType", a.entity_id AS "entityId", a.entity_name AS "entityName",
              a.details, a.created_at AS "createdAt"
         FROM automation_audit_events a
         LEFT JOIN core_users u ON u.id = a.actor_id
        ${where}
        ORDER BY a.created_at DESC LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      params,
    );
    const total = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_audit_events a ${where}`,
      params,
    );
    return { items, total: Number(total[0]?.count ?? 0) };
  }
}

export class AutomationInsightsRepository {
  async search(sql: SqlExecutor, workspaceId: string, s: ExecutionSearch) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE e.workspace_id = $1`;
    const add = (clause: string, v: unknown) => {
      params.push(v);
      where += ` AND ${clause.replace('?', `$${params.length}`)}`;
    };
    if (s.workflowId) add('e.workflow_id = ?', s.workflowId);
    if (s.status) add('e.status = ?', s.status);
    if (s.mode) add('e.mode = ?', s.mode);
    if (s.from) add('e.started_at >= ?::timestamptz', s.from);
    if (s.to) add('e.started_at <= ?::timestamptz', s.to);
    if (s.q) {
      add(
        `(lower(w.name) LIKE ? OR lower(coalesce(e.error_message, '')) LIKE $${params.length} OR e.id::text LIKE $${params.length} OR lower(e.trigger_data::text) LIKE $${params.length})`,
        `%${s.q.toLowerCase()}%`,
      );
    }
    const items = await sql.query<Record<string, unknown>>(
      `SELECT e.id, e.workflow_id AS "workflowId", w.name AS "workflowName", e.status, e.mode,
              e.started_at AS "startedAt", e.finished_at AS "finishedAt", e.error_message AS "errorMessage",
              e.duration_ms::int AS "durationMs", e.retry_of AS "retryOf",
              jsonb_array_length(COALESCE(e.run_data->'logs', '[]'::jsonb)) AS "steps"
         FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id
        ${where}
        ORDER BY e.started_at DESC LIMIT ${s.limit} OFFSET ${s.offset}`,
      params,
    );
    const total = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id ${where}`,
      params,
    );
    return { items, total: Number(total[0]?.count ?? 0) };
  }

  async deleteExecutions(sql: SqlExecutor, workspaceId: string, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    await sql.query(
      `UPDATE automation_executions SET retry_of = NULL WHERE workspace_id = $1 AND retry_of = ANY($2::uuid[])`,
      [workspaceId, ids],
    );
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM automation_executions
        WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND status NOT IN ('running', 'waiting')
        RETURNING id`,
      [workspaceId, ids],
    );
    return rows.length;
  }

  async pruneExecutions(sql: SqlExecutor, workspaceId: string, olderThanDays: number): Promise<number> {
    await sql.query(
      `UPDATE automation_executions SET retry_of = NULL
        WHERE workspace_id = $1 AND retry_of IN (
          SELECT id FROM automation_executions
           WHERE workspace_id = $1 AND started_at < now() - make_interval(days => $2::int))`,
      [workspaceId, olderThanDays],
    );
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM automation_executions
        WHERE workspace_id = $1 AND started_at < now() - make_interval(days => $2::int)
          AND status NOT IN ('running', 'waiting')
        RETURNING id`,
      [workspaceId, olderThanDays],
    );
    return rows.length;
  }

  async summary(sql: SqlExecutor, workspaceId: string, days: number) {
    const rows = await sql.query<{
      total: number;
      success: number;
      error: number;
      waiting: number;
      avgMs: number | null;
      p95Ms: number | null;
    }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'success')::int AS success,
              count(*) FILTER (WHERE status = 'error')::int AS error,
              count(*) FILTER (WHERE status = 'waiting')::int AS waiting,
              avg(duration_ms)::float AS "avgMs",
              percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::float AS "p95Ms"
         FROM automation_executions
        WHERE workspace_id = $1 AND started_at >= now() - make_interval(days => $2::int)`,
      [workspaceId, days],
    );
    return rows[0]!;
  }

  async daily(sql: SqlExecutor, workspaceId: string, days: number) {
    return sql.query<{ day: string; success: number; error: number; other: number }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
              count(e.id) FILTER (WHERE e.status = 'success')::int AS success,
              count(e.id) FILTER (WHERE e.status = 'error')::int AS error,
              count(e.id) FILTER (WHERE e.status NOT IN ('success', 'error'))::int AS other
         FROM generate_series(date_trunc('day', now()) - make_interval(days => $2::int - 1),
                              date_trunc('day', now()), interval '1 day') AS d(day)
         LEFT JOIN automation_executions e
           ON e.workspace_id = $1 AND date_trunc('day', e.started_at) = d.day
        GROUP BY d.day ORDER BY d.day`,
      [workspaceId, days],
    );
  }

  async byWorkflow(sql: SqlExecutor, workspaceId: string, days: number) {
    return sql.query<{
      workflowId: string;
      workflowName: string;
      status: string;
      settings: Record<string, unknown>;
      runs: number;
      success: number;
      error: number;
      avgMs: number | null;
      lastRunAt: string | null;
    }>(
      `SELECT w.id AS "workflowId", w.name AS "workflowName", w.status, w.settings,
              count(e.id)::int AS runs,
              count(e.id) FILTER (WHERE e.status = 'success')::int AS success,
              count(e.id) FILTER (WHERE e.status = 'error')::int AS error,
              avg(e.duration_ms)::float AS "avgMs",
              max(e.started_at) AS "lastRunAt"
         FROM automation_workflows w
         JOIN automation_executions e
           ON e.workflow_id = w.id AND e.started_at >= now() - make_interval(days => $2::int)
        WHERE w.workspace_id = $1 AND w.deleted_at IS NULL
        GROUP BY w.id ORDER BY runs DESC LIMIT 50`,
      [workspaceId, days],
    );
  }

  async failingNodes(sql: SqlExecutor, workspaceId: string, days: number) {
    return sql.query<{ workflowId: string; workflowName: string; nodeType: string; nodeId: string; failures: number; lastError: string | null }>(
      `SELECT e.workflow_id AS "workflowId", w.name AS "workflowName",
              l->>'nodeType' AS "nodeType", l->>'nodeId' AS "nodeId",
              count(*)::int AS failures, max(l->>'error') AS "lastError"
         FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id
         CROSS JOIN LATERAL jsonb_array_elements(COALESCE(e.run_data->'logs', '[]'::jsonb)) AS l
        WHERE e.workspace_id = $1 AND e.started_at >= now() - make_interval(days => $2::int)
          AND l->>'status' = 'error'
        GROUP BY e.workflow_id, w.name, l->>'nodeType', l->>'nodeId'
        ORDER BY failures DESC LIMIT 10`,
      [workspaceId, days],
    );
  }

  async slowestNodes(sql: SqlExecutor, workspaceId: string, days: number) {
    return sql.query<{
      workflowId: string;
      workflowName: string;
      nodeType: string;
      nodeId: string;
      runs: number;
      avgMs: number | null;
      p95Ms: number | null;
    }>(
      `SELECT e.workflow_id AS "workflowId", w.name AS "workflowName",
              l->>'nodeType' AS "nodeType", l->>'nodeId' AS "nodeId",
              count(*)::int AS runs,
              avg((l->>'durationMs')::float)::float AS "avgMs",
              percentile_cont(0.95) WITHIN GROUP (ORDER BY (l->>'durationMs')::float)::float AS "p95Ms"
         FROM automation_executions e
         JOIN automation_workflows w ON w.id = e.workflow_id
         CROSS JOIN LATERAL jsonb_array_elements(COALESCE(e.run_data->'logs', '[]'::jsonb)) AS l
        WHERE e.workspace_id = $1 AND e.started_at >= now() - make_interval(days => $2::int)
          AND (l->>'durationMs') ~ '^[0-9]+(\\.[0-9]+)?$'
        GROUP BY e.workflow_id, w.name, l->>'nodeType', l->>'nodeId'
        ORDER BY "p95Ms" DESC NULLS LAST
        LIMIT 10`,
      [workspaceId, days],
    );
  }

  async byMode(sql: SqlExecutor, workspaceId: string, days: number) {
    return sql.query<{ mode: string; runs: number }>(
      `SELECT mode, count(*)::int AS runs FROM automation_executions
        WHERE workspace_id = $1 AND started_at >= now() - make_interval(days => $2::int)
        GROUP BY mode ORDER BY runs DESC`,
      [workspaceId, days],
    );
  }

  async endpoints(sql: SqlExecutor, workspaceId: string) {
    return sql.query<{
      workflowId: string;
      workflowName: string;
      status: string;
      webhookToken: string | null;
      formToken: string | null;
      scheduleIntervalMinutes: number | null;
      scheduleCron: string | null;
      scheduleTimezone: string | null;
      nextRunAt: string | null;
      lastScheduledAt: string | null;
      graph: { nodes: { type: string; data?: Record<string, unknown> }[] };
      lastHitAt: string | null;
      hits7d: number;
    }>(
      `SELECT w.id AS "workflowId", w.name AS "workflowName", w.status,
              w.webhook_token AS "webhookToken", w.form_token AS "formToken",
              w.schedule_interval_minutes AS "scheduleIntervalMinutes", w.last_scheduled_at AS "lastScheduledAt",
              w.schedule_cron AS "scheduleCron", w.schedule_timezone AS "scheduleTimezone", w.next_run_at AS "nextRunAt",
              w.graph,
              (SELECT max(started_at) FROM automation_executions e
                WHERE e.workflow_id = w.id AND e.mode IN ('webhook', 'form', 'schedule', 'app-event')) AS "lastHitAt",
              (SELECT count(*)::int FROM automation_executions e
                WHERE e.workflow_id = w.id AND e.mode IN ('webhook', 'form', 'schedule', 'app-event')
                  AND e.started_at >= now() - interval '7 days') AS "hits7d"
         FROM automation_workflows w
        WHERE w.workspace_id = $1 AND w.deleted_at IS NULL
        ORDER BY w.updated_at DESC`,
      [workspaceId],
    );
  }
}
