import { IsNull } from 'typeorm';

import { orm } from '../../database/orm.js';
import { PeoEmployeeRecord } from '../../persistence/peo-employee.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type AnnouncementRow = {
  id: string;
  workspaceId: string;
  title: string;
  content: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'draft' | 'published' | 'archived';
  isPinned: boolean;
  publishedAt: string | null;
  expiresAt: string | null;
  targetDepartmentId: string | null;
  targetDepartmentName: string | null;
  createdBy: string;
  createdByName: string;
  updatedByName: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AnnouncementFilter = {
  status?: string;
  priority?: string;
  includeArchived: boolean;
};

export type AnnouncementWrite = Partial<{
  title: string;
  content: string;
  priority: string;
  status: string;
  isPinned: boolean;
  publishedAt: string | null;
  expiresAt: string | null;
  targetDepartmentId: string | null;
}>;

const COLUMNS: Record<keyof AnnouncementWrite, string> = {
  title: 'title',
  content: 'content',
  priority: 'priority',
  status: 'status',
  isPinned: 'is_pinned',
  publishedAt: 'published_at',
  expiresAt: 'expires_at',
  targetDepartmentId: 'target_department_id',
};

const SELECT = `
  SELECT a.id, a.workspace_id AS "workspaceId", a.title, a.content, a.priority, a.status,
         a.is_pinned AS "isPinned", a.published_at AS "publishedAt", a.expires_at AS "expiresAt",
         a.target_department_id AS "targetDepartmentId", dept.name AS "targetDepartmentName",
         a.created_by AS "createdBy",
         trim(creator.first_name || ' ' || creator.last_name) AS "createdByName",
         NULLIF(trim(coalesce(updater.first_name, '') || ' ' || coalesce(updater.last_name, '')), '') AS "updatedByName",
         a.created_at AS "createdAt", a.updated_at AS "updatedAt"
    FROM peo_announcements a
    JOIN core_users creator ON creator.id = a.created_by
    LEFT JOIN core_users updater ON updater.id = a.updated_by
    LEFT JOIN cfg_options dept ON dept.id = a.target_department_id`;

export class AnnouncementRepository {
  /**
   * `viewerDepartmentId` is only used for the member view (`hrView = false`):
   * members see published, unexpired items aimed at everyone or at their department.
   */
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: AnnouncementFilter,
    hrView: boolean,
    viewerDepartmentId: string | null,
    limit: number,
    offset: number,
  ): Promise<{ items: AnnouncementRow[]; total: number }> {
    const where = `
      WHERE a.workspace_id = $1 AND a.deleted_at IS NULL
        AND ($2::text IS NULL OR a.priority = $2)
        AND (
          ($3::boolean AND (
              ($4::text IS NOT NULL AND a.status = $4)
              OR ($4::text IS NULL AND ($5::boolean OR a.status <> 'archived'))))
          OR (NOT $3::boolean AND a.status = 'published'
              AND (a.published_at IS NULL OR a.published_at <= now())
              AND (a.expires_at IS NULL OR a.expires_at > now())
              AND (a.target_department_id IS NULL OR a.target_department_id = $6::uuid))
        )`;
    const params = [
      workspaceId,
      filter.priority ?? null,
      hrView,
      filter.status ?? null,
      filter.includeArchived,
      viewerDepartmentId,
    ];
    const items = await sql.query<AnnouncementRow>(
      `${SELECT} ${where}
       ORDER BY a.is_pinned DESC, a.published_at DESC NULLS LAST, a.created_at DESC
       LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM peo_announcements a ${where}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await sql.query<AnnouncementRow>(
      `${SELECT} WHERE a.workspace_id = $1 AND a.id = $2 AND a.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(
    sql: SqlExecutor,
    id: string,
    workspaceId: string,
    createdBy: string,
    values: AnnouncementWrite,
  ) {
    await sql.query(
      `INSERT INTO peo_announcements
         (id, workspace_id, title, content, priority, status, is_pinned, published_at,
          expires_at, target_department_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        workspaceId,
        values.title,
        values.content,
        values.priority ?? 'medium',
        values.status ?? 'draft',
        values.isPinned ?? false,
        values.publishedAt ?? null,
        values.expiresAt ?? null,
        values.targetDepartmentId ?? null,
        createdBy,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, updatedBy: string, values: AnnouncementWrite) {
    const sets: string[] = [];
    const params: unknown[] = [workspaceId, id, updatedBy];
    for (const [field, value] of Object.entries(values)) {
      const column = COLUMNS[field as keyof AnnouncementWrite];
      if (column === undefined || value === undefined) continue;
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    }
    await sql.query(
      `UPDATE peo_announcements SET ${sets.length > 0 ? `${sets.join(', ')}, ` : ''}updated_by = $3, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string) {
    await sql.query(
      `UPDATE peo_announcements SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  /** Users who should hear about a newly published announcement. */
  async audience(sql: SqlExecutor, workspaceId: string, departmentId: string | null): Promise<string[]> {
    const rows = await sql.query<{ userId: string }>(
      `SELECT DISTINCT e.user_id AS "userId"
         FROM peo_employees e
        WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.user_id IS NOT NULL
          AND e.status IN ('active', 'on_leave')
          AND ($2::uuid IS NULL OR e.department_id = $2)`,
      [workspaceId, departmentId],
    );
    return rows.map((row) => row.userId);
  }

  async viewerDepartment(sql: SqlExecutor, workspaceId: string, userId: string): Promise<string | null> {
    // const rows = await sql.query<{ departmentId: string | null }>(
    //   `SELECT department_id AS "departmentId" FROM peo_employees
    //     WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, userId],
    // );
    const row = await orm().findOne(PeoEmployeeRecord, {
      where: { workspaceId, userId, deletedAt: IsNull() },
    });
    return row?.departmentId ?? null;
  }

  async departmentValid(sql: SqlExecutor, organizationId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `SELECT id FROM cfg_options
        WHERE id = $1 AND kind = 'department' AND deleted_at IS NULL
          AND (organization_id IS NULL OR organization_id = $2)`,
      [id, organizationId],
    );
    return rows.length > 0;
  }
}
