import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { audit } from '../../supply/common.js';
import type { Actor } from '../../types/actor.js';
import type { FinanceAccess } from '../access.js';
import { FINANCE_SLUGS as F } from '../common.js';

export const classBody = z.object({
  code: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).nullable().optional(),
});
export const classPatch = classBody.partial().extend({ isActive: z.boolean().optional() });

export const SEGMENT_KINDS = ['department', 'location', 'project', 'class'] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];

/**
 * Reporting segments for journal lines. Departments, locations and projects are the ones
 * HR and Projects already maintain; classes are the finance-only free segment (product line,
 * channel, fund) that this service manages.
 */
export class SegmentsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: FinanceAccess,
  ) {}

  /** Everything a journal line can be tagged with, for pickers. */
  async options(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.ledger);
      return this.load(tx, scope.organizationId, workspaceId, false);
    });
  }

  private async load(tx: SqlExecutor, organizationId: string, workspaceId: string, includeInactive: boolean) {
    const departments = await tx.query(
      `SELECT id, name, code FROM cfg_options
        WHERE kind = 'department' AND deleted_at IS NULL AND (organization_id IS NULL OR organization_id = $1)
        ORDER BY position, name`,
      [organizationId],
    );
    const locations = await tx.query(
      `SELECT id, name, city FROM peo_locations WHERE workspace_id = $1 AND deleted_at IS NULL AND ($2::boolean OR is_active) ORDER BY name`,
      [workspaceId, includeInactive],
    );
    const projects = await tx.query(
      `SELECT id, name, code FROM prj_projects WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY name`,
      [workspaceId],
    );
    const classes = await tx.query(
      `SELECT c.id, c.code, c.name, c.description, c.is_active AS "isActive",
              (SELECT count(*)::int FROM fin_journal_lines l WHERE l.class_id = c.id) AS "lineCount"
         FROM fin_classes c WHERE c.workspace_id = $1 AND ($2::boolean OR c.is_active) ORDER BY c.code`,
      [workspaceId, includeInactive],
    );
    return { departments, locations, projects, classes };
  }

  async manage(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.segments);
      const data = await this.load(tx, scope.organizationId, workspaceId, true);
      const usage = await tx.query<{ kind: string; lines: number }>(
        `SELECT 'department' AS kind, count(*) FILTER (WHERE department_id IS NOT NULL)::int AS lines FROM fin_journal_lines WHERE workspace_id = $1
         UNION ALL SELECT 'location', count(*) FILTER (WHERE location_id IS NOT NULL)::int FROM fin_journal_lines WHERE workspace_id = $1
         UNION ALL SELECT 'project', count(*) FILTER (WHERE project_id IS NOT NULL)::int FROM fin_journal_lines WHERE workspace_id = $1
         UNION ALL SELECT 'class', count(*) FILTER (WHERE class_id IS NOT NULL)::int FROM fin_journal_lines WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { ...data, usage: Object.fromEntries(usage.map((u) => [u.kind, u.lines])) };
    });
  }

  async createClass(actor: Actor, workspaceId: string, body: z.infer<typeof classBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.segments);
      await this.assertCodeFree(tx, workspaceId, body.code, null);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO fin_classes (id, workspace_id, code, name, description, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, workspaceId, body.code, body.name, body.description ?? null, actor.userId],
      );
      await audit(tx, { organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, entity: 'fin_class', entityId: id, entityRef: body.code, action: 'created', data: body });
      return { id };
    });
  }

  async updateClass(actor: Actor, workspaceId: string, id: string, body: z.infer<typeof classPatch>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, F.segments);
      const rows = await tx.query(`SELECT 1 FROM fin_classes WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [id, workspaceId]);
      if (!rows.length) throw new NotFoundError('Class', id);
      if (body.code) await this.assertCodeFree(tx, workspaceId, body.code, id);
      await tx.query(
        `UPDATE fin_classes SET code = coalesce($2, code), name = coalesce($3, name),
                description = CASE WHEN $4::boolean THEN $5 ELSE description END,
                is_active = coalesce($6, is_active), updated_at = now()
          WHERE id = $1`,
        [id, body.code ?? null, body.name ?? null, body.description !== undefined, body.description ?? null, body.isActive ?? null],
      );
      await audit(tx, { organizationId: scope.organizationId, workspaceId, actor: scope.auditActor, entity: 'fin_class', entityId: id, entityRef: body.code ?? null, action: 'updated', data: body });
      return { id };
    });
  }

  private async assertCodeFree(tx: SqlExecutor, workspaceId: string, code: string, exceptId: string | null) {
    const rows = await tx.query(
      `SELECT 1 FROM fin_classes WHERE workspace_id = $1 AND lower(code) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, code, exceptId],
    );
    if (rows.length) throw new ConflictError('FIN_CLASS_CODE_TAKEN', `Class code ${code} is already used`);
  }
}
