import { randomBytes } from 'node:crypto';

import type { Clock } from '../common/clock.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { hashToken } from '../security/token-hash.js';
import type { Actor } from '../types/actor.js';
import type { WorkspaceService } from './workspace.service.js';
import {
  mergeSettingsProfile,
  type ExportJobScope,
  type SettingsProfile,
  type SettingsSection,
  type WorkspaceApiKey,
  type WorkspaceCustomField,
  type WorkspaceExportJob,
  type WorkspaceUsageSummary,
} from './workspace-settings.types.js';

export type ActivityRow = {
  id: string;
  workspaceId: string;
  actorId: string | null;
  action: string;
  summary: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};

export type LogRow = {
  id: string;
  kind: 'audit' | 'server' | 'activity';
  source: string;
  level: 'info' | 'warn' | 'error';
  action: string;
  summary: string;
  actorId: string | null;
  actorName: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  durationMs: number | null;
  requestId: string | null;
  ip: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};

const LOG_FEED = `
  WITH feed AS (
    SELECT id::text AS id, 'audit'::text AS kind, 'platform'::text AS source,
           CASE WHEN status >= 500 THEN 'error' WHEN status >= 400 THEN 'warn' ELSE 'info' END AS level,
           action, summary, actor_id AS "actorId", method, path, status,
           NULL::int AS "durationMs", request_id AS "requestId", ip, metadata, created_at AS "createdAt"
      FROM core_audit_logs
     WHERE workspace_id = $1 OR (workspace_id IS NULL AND organization_id IS NOT DISTINCT FROM $2)
    UNION ALL
    SELECT id::text, 'activity', 'settings', 'info', action, summary, actor_id,
           NULL, NULL, NULL, NULL, NULL, NULL, coalesce(metadata, '{}'::jsonb), created_at
      FROM core_workspace_activity
     WHERE workspace_id = $1
    UNION ALL
    SELECT id::text, 'audit', 'supply', 'info', action,
           concat_ws(' ', action, entity, entity_ref), actor_id,
           NULL, NULL, NULL, NULL, NULL, ip, coalesce(data, '{}'::jsonb), created_at
      FROM scm_audit_log
     WHERE workspace_id = $1
    UNION ALL
    SELECT id::text, 'audit', 'people', 'info', action,
           coalesce(summary, concat_ws(' ', action, entity)), actor_user_id,
           NULL, NULL, NULL, NULL, NULL, NULL, coalesce(changes, '{}'::jsonb), created_at
      FROM peo_audit_events
     WHERE workspace_id = $1
    UNION ALL
    SELECT id::text, 'audit', 'automations', 'info', action,
           concat_ws(' ', action, entity_type, entity_name), actor_id,
           NULL, NULL, NULL, NULL, NULL, NULL, coalesce(details, '{}'::jsonb), created_at
      FROM automation_audit_events
     WHERE workspace_id = $1
    UNION ALL
    SELECT id::text, 'server', source, level, coalesce(method, source), message, actor_id,
           method, path, status, duration_ms, request_id, ip, coalesce(metadata, '{}'::jsonb), created_at
      FROM core_server_logs
     WHERE workspace_id = $1 OR (workspace_id IS NULL AND organization_id IS NOT DISTINCT FROM $2)
  )
`;

function deepMergeSection<T extends Record<string, unknown>>(
  current: T,
  patch: Record<string, unknown>,
): T {
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const prev = out[key];
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      prev !== null &&
      typeof prev === 'object' &&
      !Array.isArray(prev)
    ) {
      out[key] = deepMergeSection(prev as Record<string, unknown>, value as Record<string, unknown>);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

export class WorkspaceSettingsService {
  constructor(
    private readonly clock: Clock,
    private readonly sql: UnitOfWork,
    private readonly workspaces: WorkspaceService,
  ) {}

  async getProfile(actor: Actor, workspaceId: string): Promise<SettingsProfile> {
    await this.workspaces.getById(actor, workspaceId);
    const row = await this.readProfile(workspaceId);
    return mergeSettingsProfile(row);
  }

  async patchSection(
    actor: Actor,
    workspaceId: string,
    section: SettingsSection,
    patch: Record<string, unknown>,
  ): Promise<SettingsProfile> {
    await this.workspaces.getById(actor, workspaceId);
    const current = mergeSettingsProfile(await this.readProfile(workspaceId));
    const nextSection = deepMergeSection(
      current[section] as Record<string, unknown>,
      patch,
    ) as SettingsProfile[SettingsSection];
    const next = { ...current, [section]: nextSection };

    await this.sql.run(async (tx) => {
      await tx.query(
        `UPDATE core_workspaces
            SET settings_profile = $2::jsonb, updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL`,
        [workspaceId, JSON.stringify(next)],
      );
      await this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action: `settings.${section}.updated`,
        summary: `Updated ${section} settings`,
        metadata: { section, fields: Object.keys(patch) },
      });
    });

    return next;
  }

  async getUsage(actor: Actor, workspaceId: string): Promise<WorkspaceUsageSummary> {
    await this.workspaces.getById(actor, workspaceId);
    const profile = mergeSettingsProfile(await this.readProfile(workspaceId));

    const rows = await this.sql.read((tx) =>
      tx.query<{
        members: number;
        guests: number;
        projects: number;
        tasks: number;
        documents: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM core_members m
             WHERE m.workspace_id = $1 AND m.deleted_at IS NULL) AS members,
           (SELECT count(*)::int FROM core_members m
             WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
               AND m.seat_type IN ('viewer', 'external')) AS guests,
           (SELECT count(*)::int FROM prj_projects p
             WHERE p.workspace_id = $1 AND p.deleted_at IS NULL) AS projects,
           (SELECT count(*)::int FROM prj_tasks t
             JOIN prj_projects p ON p.id = t.project_id
             WHERE p.workspace_id = $1 AND t.deleted_at IS NULL AND p.deleted_at IS NULL) AS tasks,
           (SELECT count(*)::int FROM doc_documents d
             WHERE d.workspace_id = $1 AND d.deleted_at IS NULL) AS documents`,
        [workspaceId],
      ),
    );

    const counts = rows[0] ?? {
      members: 0,
      guests: 0,
      projects: 0,
      tasks: 0,
      documents: 0,
    };

    const storageBytesEstimate =
      counts.documents * 48_000 + counts.tasks * 2_048 + counts.projects * 4_096;

    return {
      ...counts,
      storageBytesEstimate,
      seatsUsed: counts.members,
      seatsLimit: profile.billing.seatsPurchased,
    };
  }

  async testSlackWebhook(
    actor: Actor,
    workspaceId: string,
    message?: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const profile = await this.getProfile(actor, workspaceId);
    const url = profile.communication.slack.webhookUrl;
    if (url === null || url.length === 0) {
      throw new ValidationError({ webhookUrl: 'Configure a Slack webhook URL first' });
    }

    const body = {
      text: message ?? 'Holqen workspace integration test — if you see this, webhooks are working.',
    };

    let ok = false;
    let detail = 'Unknown response';
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      ok = response.ok;
      detail = ok ? 'Message delivered' : `Slack returned ${response.status}`;
    } catch (error) {
      detail = error instanceof Error ? error.message : 'Request failed';
    }

    const stamp = this.clock.now().toISOString();
    await this.patchSection(actor, workspaceId, 'communication', {
      slack: {
        lastTestAt: stamp,
        lastTestOk: ok,
      },
    });

    await this.logAction(actor, workspaceId, 'settings.integration.slack_test', detail, { ok });

    return { ok, detail };
  }

  async createExportJob(
    actor: Actor,
    workspaceId: string,
    scope: ExportJobScope,
  ): Promise<WorkspaceExportJob> {
    const profile = await this.getProfile(actor, workspaceId);
    if (!profile.data.allowAdminBulkExport && scope !== 'settings') {
      throw new ValidationError({ scope: 'Bulk export is disabled for this workspace' });
    }

    const job = await this.sql.run(async (tx) => {
      const inserted = await tx.query<WorkspaceExportJob>(
        `INSERT INTO core_workspace_export_jobs (workspace_id, requested_by, scope, status)
         VALUES ($1, $2, $3, 'running')
         RETURNING id,
                   workspace_id AS "workspaceId",
                   scope,
                   status,
                   requested_by AS "requestedBy",
                   error,
                   row_count AS "rowCount",
                   created_at AS "createdAt",
                   completed_at AS "completedAt"`,
        [workspaceId, actor.userId, scope],
      );

      const row = inserted[0]!;
      try {
        const payload = await this.buildExportPayload(workspaceId, scope, profile);
        const rowCount = Array.isArray(payload.items) ? payload.items.length : 1;
        await tx.query(
          `UPDATE core_workspace_export_jobs
              SET status = 'completed',
                  payload = $2::jsonb,
                  row_count = $3,
                  completed_at = now()
            WHERE id = $1`,
          [row.id, JSON.stringify(payload), rowCount],
        );
        row.status = 'completed';
        row.rowCount = rowCount;
        row.completedAt = this.clock.now().toISOString();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Export failed';
        await tx.query(
          `UPDATE core_workspace_export_jobs
              SET status = 'failed', error = $2, completed_at = now()
            WHERE id = $1`,
          [row.id, message],
        );
        row.status = 'failed';
        row.error = message;
        row.completedAt = this.clock.now().toISOString();
      }

      await this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'settings.export.created',
        summary: `Export job (${scope}) ${row.status}`,
        metadata: { jobId: row.id, scope, status: row.status },
      });

      return row;
    });

    return job;
  }

  async listExportJobs(actor: Actor, workspaceId: string, page: PageQuery) {
    await this.workspaces.getById(actor, workspaceId);
    const rows = await this.sql.read(async (tx) => {
      const items = await tx.query<WorkspaceExportJob>(
        `SELECT id,
                workspace_id AS "workspaceId",
                scope,
                status,
                requested_by AS "requestedBy",
                error,
                row_count AS "rowCount",
                created_at AS "createdAt",
                completed_at AS "completedAt"
           FROM core_workspace_export_jobs
          WHERE workspace_id = $1
          ORDER BY created_at DESC
          LIMIT $2 OFFSET $3`,
        [workspaceId, page.pageSize, page.offset],
      );
      const totalRow = await tx.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM core_workspace_export_jobs WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { items, total: totalRow[0]?.total ?? 0 };
    });
    return pageOf(rows.items, rows.total, page);
  }

  async getExportPayload(actor: Actor, workspaceId: string, jobId: string): Promise<unknown> {
    await this.workspaces.getById(actor, workspaceId);
    const rows = await this.sql.read((tx) =>
      tx.query<{ payload: unknown; status: string }>(
        `SELECT payload, status
           FROM core_workspace_export_jobs
          WHERE id = $1 AND workspace_id = $2`,
        [jobId, workspaceId],
      ),
    );
    if (rows.length === 0) {
      throw new NotFoundError('ExportJob', jobId);
    }
    const row = rows[0]!;
    if (row.status !== 'completed' || row.payload === null) {
      throw new ValidationError({ job: 'Export is not ready for download' });
    }
    return row.payload;
  }

  async listApiKeys(actor: Actor, workspaceId: string): Promise<WorkspaceApiKey[]> {
    await this.workspaces.getById(actor, workspaceId);
    return this.sql.read((tx) =>
      tx.query<WorkspaceApiKey>(
        `SELECT id, name, prefix, scopes,
                last_used_at AS "lastUsedAt",
                expires_at AS "expiresAt",
                created_at AS "createdAt",
                revoked_at AS "revokedAt"
           FROM core_workspace_api_keys
          WHERE workspace_id = $1 AND revoked_at IS NULL
          ORDER BY created_at DESC`,
        [workspaceId],
      ),
    );
  }

  async createApiKey(
    actor: Actor,
    workspaceId: string,
    input: { name: string; scopes: string[]; expiresInDays: number | null },
  ): Promise<{ key: WorkspaceApiKey; secret: string }> {
    await this.workspaces.getById(actor, workspaceId);
    const raw = `znx_${randomBytes(24).toString('base64url')}`;
    const prefix = raw.slice(0, 12);
    const secretHash = hashToken(raw);
    const expiresAt =
      input.expiresInDays === null
        ? null
        : new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString();

    const key = await this.sql.run(async (tx) => {
      const rows = await tx.query<WorkspaceApiKey>(
        `INSERT INTO core_workspace_api_keys
           (workspace_id, created_by, name, prefix, secret_hash, scopes, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, name, prefix, scopes,
                   last_used_at AS "lastUsedAt",
                   expires_at AS "expiresAt",
                   created_at AS "createdAt",
                   revoked_at AS "revokedAt"`,
        [workspaceId, actor.userId, input.name, prefix, secretHash, input.scopes, expiresAt],
      );
      await this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'settings.api_key.created',
        summary: `API key "${input.name}" created`,
        metadata: { prefix, scopes: input.scopes },
      });
      return rows[0]!;
    });

    return { key, secret: raw };
  }

  async revokeApiKey(actor: Actor, workspaceId: string, keyId: string): Promise<void> {
    await this.workspaces.getById(actor, workspaceId);
    await this.sql.run(async (tx) => {
      const result = await tx.query<{ id: string }>(
        `UPDATE core_workspace_api_keys
            SET revoked_at = now()
          WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL
          RETURNING id`,
        [keyId, workspaceId],
      );
      if (result.length === 0) {
        throw new NotFoundError('ApiKey', keyId);
      }
      await this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'settings.api_key.revoked',
        summary: 'API key revoked',
        metadata: { keyId },
      });
    });
  }

  async listCustomFields(actor: Actor, workspaceId: string): Promise<WorkspaceCustomField[]> {
    await this.workspaces.getById(actor, workspaceId);
    return this.sql.read((tx) =>
      tx.query<WorkspaceCustomField>(
        `SELECT id,
                workspace_id AS "workspaceId",
                entity,
                key,
                label,
                field_type AS "fieldType",
                required,
                options,
                position,
                created_at AS "createdAt"
           FROM core_workspace_custom_fields
          WHERE workspace_id = $1
          ORDER BY entity, position, label`,
        [workspaceId],
      ),
    );
  }

  async createCustomField(
    actor: Actor,
    workspaceId: string,
    input: {
      entity: WorkspaceCustomField['entity'];
      key: string;
      label: string;
      fieldType: WorkspaceCustomField['fieldType'];
      required?: boolean;
      options?: string[];
      position?: number;
    },
  ): Promise<WorkspaceCustomField> {
    await this.workspaces.getById(actor, workspaceId);
    const profile = mergeSettingsProfile(await this.readProfile(workspaceId));
    if (!profile.customization.customFieldsEnabled) {
      throw new ValidationError({ customFields: 'Enable custom fields in customization settings first' });
    }

    return this.sql.run(async (tx) => {
      const rows = await tx.query<WorkspaceCustomField>(
        `INSERT INTO core_workspace_custom_fields
           (workspace_id, entity, key, label, field_type, required, options, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         RETURNING id,
                   workspace_id AS "workspaceId",
                   entity,
                   key,
                   label,
                   field_type AS "fieldType",
                   required,
                   options,
                   position,
                   created_at AS "createdAt"`,
        [
          workspaceId,
          input.entity,
          input.key,
          input.label,
          input.fieldType,
          input.required ?? false,
          JSON.stringify(input.options ?? []),
          input.position ?? 0,
        ],
      );
      await this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'settings.custom_field.created',
        summary: `Custom field "${input.label}" on ${input.entity}`,
        metadata: { key: input.key, entity: input.entity },
      });
      return rows[0]!;
    });
  }

  async deleteCustomField(actor: Actor, workspaceId: string, fieldId: string): Promise<void> {
    await this.workspaces.getById(actor, workspaceId);
    await this.sql.run(async (tx) => {
      const result = await tx.query<{ id: string }>(
        `DELETE FROM core_workspace_custom_fields
          WHERE id = $1 AND workspace_id = $2
          RETURNING id`,
        [fieldId, workspaceId],
      );
      if (result.length === 0) {
        throw new NotFoundError('CustomField', fieldId);
      }
      await this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'settings.custom_field.deleted',
        summary: 'Custom field removed',
        metadata: { fieldId },
      });
    });
  }

  async listLogs(
    actor: Actor,
    workspaceId: string,
    page: PageQuery,
    filters: { kind?: string; q?: string; level?: string; source?: string } = {},
  ) {
    const workspace = await this.workspaces.getById(actor, workspaceId);
    const kind = filters.kind === 'audit' || filters.kind === 'server' || filters.kind === 'activity' ? filters.kind : 'all';
    const level = filters.level === 'info' || filters.level === 'warn' || filters.level === 'error' ? filters.level : null;
    const source = filters.source?.trim() ? filters.source.trim().slice(0, 40) : null;
    const q = filters.q?.trim() ? `%${filters.q.trim().slice(0, 80)}%` : null;

    const rows = await this.sql.read(async (tx) => {
      const items = await tx.query<LogRow>(
        `${LOG_FEED}
         SELECT f.id, f.kind, f.source, f.level, f.action, f.summary, f."actorId",
                COALESCE(NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email) AS "actorName",
                f.method, f.path, f.status, f."durationMs", f."requestId", f.ip, f.metadata, f."createdAt"
           FROM feed f
           LEFT JOIN core_users u ON u.id = f."actorId"
          WHERE ($3::text = 'all' OR f.kind = $3 OR ($3 = 'audit' AND f.kind = 'activity'))
            AND ($4::text IS NULL OR f.level = $4)
            AND ($5::text IS NULL OR f.source = $5)
            AND ($6::text IS NULL OR f.summary ILIKE $6 OR f.action ILIKE $6 OR coalesce(f.path, '') ILIKE $6
                 OR coalesce(u.email, '') ILIKE $6
                 OR trim(concat_ws(' ', u.first_name, u.last_name)) ILIKE $6)
          ORDER BY f."createdAt" DESC
          LIMIT $7 OFFSET $8`,
        [workspaceId, workspace.organizationId, kind, level, source, q, page.pageSize, page.offset],
      );
      const totalRow = await tx.query<{ total: number }>(
        `${LOG_FEED}
         SELECT count(*)::int AS total
           FROM feed f
           LEFT JOIN core_users u ON u.id = f."actorId"
          WHERE ($3::text = 'all' OR f.kind = $3 OR ($3 = 'audit' AND f.kind = 'activity'))
            AND ($4::text IS NULL OR f.level = $4)
            AND ($5::text IS NULL OR f.source = $5)
            AND ($6::text IS NULL OR f.summary ILIKE $6 OR f.action ILIKE $6 OR coalesce(f.path, '') ILIKE $6
                 OR coalesce(u.email, '') ILIKE $6)`,
        [workspaceId, workspace.organizationId, kind, level, source, q],
      );
      return { items, total: totalRow[0]?.total ?? 0 };
    });

    return pageOf(rows.items, rows.total, page);
  }

  async listActivity(actor: Actor, workspaceId: string, page: PageQuery) {
    const logs = await this.listLogs(actor, workspaceId, page, { kind: 'all' });
    return {
      ...logs,
      items: logs.items.map((row) => ({
        id: row.id,
        workspaceId,
        actorId: row.actorId,
        action: row.action,
        summary: row.summary,
        metadata: row.metadata,
        createdAt: row.createdAt,
      })),
    };
  }

  private async buildExportPayload(
    workspaceId: string,
    scope: ExportJobScope,
    profile: SettingsProfile,
  ): Promise<Record<string, unknown>> {
    const workspace = await this.sql.read((tx) =>
      tx.query<Record<string, unknown>>(
        `SELECT id, name, slug, timezone, locale, description, industry, company_size AS "companySize"
           FROM core_workspaces WHERE id = $1`,
        [workspaceId],
      ),
    );

    const base = {
      exportedAt: this.clock.now().toISOString(),
      scope,
      workspace: workspace[0] ?? null,
      settings: scope === 'settings' || scope === 'full' ? profile : undefined,
    };

    if (scope === 'settings') {
      return base;
    }

    if (scope === 'projects' || scope === 'full') {
      const projects = await this.sql.read((tx) =>
        tx.query(
          `SELECT id, name, slug, status, created_at AS "createdAt"
             FROM prj_projects
            WHERE workspace_id = $1 AND deleted_at IS NULL
            ORDER BY created_at DESC
            LIMIT 5000`,
          [workspaceId],
        ),
      );
      return { ...base, items: projects };
    }

    if (scope === 'people') {
      const people = await this.sql.read((tx) =>
        tx.query(
          `SELECT e.id, e.first_name AS "firstName", e.last_name AS "lastName", e.email, e.status
             FROM peo_employees e
            WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
            ORDER BY e.created_at DESC
            LIMIT 5000`,
          [workspaceId],
        ),
      );
      return { ...base, items: people };
    }

    const projects = await this.buildExportPayload(workspaceId, 'projects', profile);
    const people = await this.buildExportPayload(workspaceId, 'people', profile);
    return {
      ...base,
      projects: projects.items,
      people: people.items,
    };
  }

  private async logAction(
    actor: Actor,
    workspaceId: string,
    action: string,
    summary: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.sql.run((tx) =>
      this.insertActivity(tx, {
        workspaceId,
        actorId: actor.userId,
        action,
        summary,
        metadata,
      }),
    );
  }

  private async readProfile(workspaceId: string): Promise<unknown> {
    const rows = await this.sql.read((tx) =>
      tx.query<{ settingsProfile: unknown }>(
        `SELECT settings_profile AS "settingsProfile"
           FROM core_workspaces
          WHERE id = $1 AND deleted_at IS NULL`,
        [workspaceId],
      ),
    );

    if (rows.length === 0) {
      throw new NotFoundError('Workspace', workspaceId);
    }

    return rows[0]!.settingsProfile;
  }

  private async insertActivity(
    tx: { query: (text: string, params?: unknown[]) => Promise<unknown> },
    input: {
      workspaceId: string;
      actorId: string | null;
      action: string;
      summary: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO core_workspace_activity (workspace_id, actor_id, action, summary, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        input.workspaceId,
        input.actorId,
        input.action,
        input.summary,
        input.metadata === undefined ? null : JSON.stringify(input.metadata),
      ],
    );
  }
}
