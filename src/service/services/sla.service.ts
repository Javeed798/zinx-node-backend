import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { pageFields, requestedPage, type ListQuery } from '../../http/list-page.js';
import type { Actor } from '../../types/actor.js';
import {
  DEFAULT_TARGETS,
  PRIORITIES,
  type Priority,
  RESOLUTION_SLA_SQL,
  RESPONSE_SLA_SQL,
  type ServiceAccess,
  SVC_SLUGS as S,
  svcAudit,
} from '../common.js';

const minutes = z.coerce.number().int().min(1).max(365 * 24 * 60);
const target = z
  .object({ priority: z.enum(PRIORITIES), firstResponseMinutes: minutes, resolutionMinutes: minutes })
  .refine((t) => t.resolutionMinutes >= t.firstResponseMinutes, { message: 'Resolution must be at least the first response time', path: ['resolutionMinutes'] });

export const policyBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  isDefault: z.boolean().default(false),
  companyIds: z.array(z.string().uuid()).max(500).default([]),
  targets: z.array(target).min(1).max(4),
});
export const policyPatch = policyBody.partial().extend({ isActive: z.boolean().optional() });

export type Targets = { policyId: string | null; firstResponseMinutes: number; resolutionMinutes: number };

/** SLA policies: first-response and resolution targets per priority, optionally scoped to accounts. */
export class SlaService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ServiceAccess,
  ) {}

  async policies(actor: Actor, workspaceId: string, query: ListQuery = {}) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, S.slas);
      const page = requestedPage(query);
      const items = await this.list(tx, workspaceId, page);
      if (!page) return items;
      const total = (
        await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM svc_sla_policies WHERE workspace_id = $1 AND deleted_at IS NULL`,
          [workspaceId],
        )
      )[0]?.count ?? 0;
      return { items, ...pageFields(total, page) };
    });
  }

  private async list(tx: SqlExecutor, workspaceId: string, page: ReturnType<typeof requestedPage> = null) {
    return tx.query(
      `SELECT p.id, p.name, p.description, p.is_default AS "isDefault", p.is_active AS "isActive", p.company_ids AS "companyIds",
              coalesce((SELECT json_agg(json_build_object('id', c.id, 'name', c.name) ORDER BY c.name)
                          FROM crm_companies c WHERE c.id = ANY(p.company_ids)), '[]') AS companies,
              coalesce((SELECT json_agg(json_build_object('priority', t.priority, 'firstResponseMinutes', t.first_response_minutes,
                                                          'resolutionMinutes', t.resolution_minutes)
                                        ORDER BY array_position(ARRAY['urgent','high','normal','low'], t.priority))
                          FROM svc_sla_targets t WHERE t.policy_id = p.id), '[]') AS targets,
              (SELECT count(*) FROM svc_tickets x WHERE x.sla_policy_id = p.id AND x.deleted_at IS NULL
                 AND x.status IN ('new','open','pending'))::int AS "openTickets",
              (SELECT round(100.0 * count(*) FILTER (WHERE ${RESOLUTION_SLA_SQL('x')} = 'met') / nullif(count(*), 0))
                 FROM svc_tickets x WHERE x.sla_policy_id = p.id AND x.deleted_at IS NULL AND x.resolved_at > now() - interval '30 days')::int AS "resolutionCompliance",
              (SELECT round(100.0 * count(*) FILTER (WHERE ${RESPONSE_SLA_SQL('x')} = 'met') / nullif(count(*), 0))
                 FROM svc_tickets x WHERE x.sla_policy_id = p.id AND x.deleted_at IS NULL AND x.first_responded_at > now() - interval '30 days')::int AS "responseCompliance",
              p.updated_at AS "updatedAt"
         FROM svc_sla_policies p
        WHERE p.workspace_id = $1 AND p.deleted_at IS NULL
        ORDER BY p.is_default DESC, p.name
        ${page ? 'LIMIT $2 OFFSET $3' : ''}`,
      page ? [workspaceId, page.pageSize, page.offset] : [workspaceId],
    );
  }

  async create(actor: Actor, workspaceId: string, body: z.infer<typeof policyBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.slas);
      const id = randomUUID();
      const first = (await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM svc_sla_policies WHERE workspace_id = $1 AND deleted_at IS NULL`,
        [workspaceId],
      ))[0];
      const isDefault = body.isDefault || (first?.n ?? 0) === 0;
      await this.ensureUniqueName(tx, workspaceId, body.name, null);
      if (isDefault) await this.clearDefault(tx, workspaceId);
      await tx.query(
        `INSERT INTO svc_sla_policies (id, organization_id, workspace_id, name, description, is_default, company_ids, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, scope.organizationId, workspaceId, body.name, body.description ?? null, isDefault, body.companyIds, actor.userId],
      );
      await this.writeTargets(tx, id, body.targets);
      await svcAudit(tx, scope, 'svc_sla_policy', id, 'created', { name: body.name });
      return this.one(tx, workspaceId, id);
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof policyPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.slas);
      const current = await this.lock(tx, workspaceId, id);
      if (body.name !== undefined) await this.ensureUniqueName(tx, workspaceId, body.name, id);
      if (body.isDefault === true) await this.clearDefault(tx, workspaceId);
      if (body.isDefault === false && current.isDefault) {
        throw new ConflictError('SVC_SLA_DEFAULT', 'Make another policy the default instead of unsetting this one');
      }
      if (body.isActive === false && current.isDefault) throw new ConflictError('SVC_SLA_DEFAULT', 'The default policy cannot be deactivated');
      await tx.query(
        `UPDATE svc_sla_policies SET name = coalesce($3, name), description = CASE WHEN $4 THEN $5 ELSE description END,
                is_default = coalesce($6, is_default), company_ids = coalesce($7, company_ids), is_active = coalesce($8, is_active),
                updated_at = now()
          WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId, body.name ?? null, body.description !== undefined, body.description ?? null, body.isDefault ?? null,
          body.companyIds ?? null, body.isActive ?? null],
      );
      if (body.targets) {
        await tx.query(`DELETE FROM svc_sla_targets WHERE policy_id = $1`, [id]);
        await this.writeTargets(tx, id, body.targets);
      }
      await svcAudit(tx, scope, 'svc_sla_policy', id, 'updated', { fields: Object.keys(body) });
      return this.one(tx, workspaceId, id);
    });
  }

  /** Open tickets keep their due dates; they simply stop referencing the policy for future re-targeting. */
  async remove(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, S.slas);
      const current = await this.lock(tx, workspaceId, id);
      if (current.isDefault) throw new ConflictError('SVC_SLA_DEFAULT', 'Make another policy the default before deleting this one');
      await tx.query(`UPDATE svc_sla_policies SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await svcAudit(tx, scope, 'svc_sla_policy', id, 'deleted', { name: current.name });
      return { id };
    });
  }

  /**
   * Targets for a ticket: an explicit policy, else an active policy naming the account,
   * else the workspace default, else built-in defaults.
   */
  async targetsFor(tx: SqlExecutor, workspaceId: string, priority: Priority, companyId: string | null, policyId: string | null): Promise<Targets> {
    const rows = await tx.query<{ policyId: string; firstResponseMinutes: number | null; resolutionMinutes: number | null }>(
      `SELECT p.id AS "policyId", t.first_response_minutes AS "firstResponseMinutes", t.resolution_minutes AS "resolutionMinutes"
         FROM svc_sla_policies p LEFT JOIN svc_sla_targets t ON t.policy_id = p.id AND t.priority = $2
        WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND p.is_active
          AND ($4::uuid IS NULL OR p.id = $4)
          AND ($4::uuid IS NOT NULL OR p.is_default OR ($3::uuid IS NOT NULL AND $3 = ANY(p.company_ids)))
        ORDER BY (p.id = $4) DESC NULLS LAST, ($3::uuid IS NOT NULL AND $3 = ANY(p.company_ids)) DESC, p.is_default DESC
        LIMIT 1`,
      [workspaceId, priority, companyId, policyId],
    );
    const row = rows[0];
    if (policyId && !row) throw new NotFoundError('SLA policy', policyId);
    const fallback = DEFAULT_TARGETS[priority];
    return {
      policyId: row?.policyId ?? null,
      firstResponseMinutes: row?.firstResponseMinutes ?? fallback.firstResponse,
      resolutionMinutes: row?.resolutionMinutes ?? fallback.resolution,
    };
  }

  private async one(tx: SqlExecutor, workspaceId: string, id: string) {
    const all = await this.list(tx, workspaceId);
    return (all as { id: string }[]).find((p) => p.id === id);
  }

  private async writeTargets(tx: SqlExecutor, policyId: string, targets: z.infer<typeof policyBody>['targets']) {
    const seen = new Set<string>();
    for (const t of targets) {
      if (seen.has(t.priority)) continue;
      seen.add(t.priority);
      await tx.query(
        `INSERT INTO svc_sla_targets (policy_id, priority, first_response_minutes, resolution_minutes) VALUES ($1,$2,$3,$4)`,
        [policyId, t.priority, t.firstResponseMinutes, t.resolutionMinutes],
      );
    }
  }

  private async clearDefault(tx: SqlExecutor, workspaceId: string) {
    await tx.query(`UPDATE svc_sla_policies SET is_default = false, updated_at = now() WHERE workspace_id = $1 AND is_default AND deleted_at IS NULL`, [workspaceId]);
  }

  private async ensureUniqueName(tx: SqlExecutor, workspaceId: string, name: string, exceptId: string | null) {
    const rows = await tx.query(
      `SELECT 1 FROM svc_sla_policies WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, name, exceptId],
    );
    if (rows.length) throw new ConflictError('SVC_SLA_NAME', `A policy called “${name}” already exists`);
  }

  private async lock(tx: SqlExecutor, workspaceId: string, id: string) {
    const rows = await tx.query<{ id: string; name: string; isDefault: boolean }>(
      `SELECT id, name, is_default AS "isDefault" FROM svc_sla_policies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, workspaceId],
    );
    if (!rows[0]) throw new NotFoundError('SLA policy', id);
    return rows[0];
  }
}
