import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import type { PageQuery } from '../http/page.js';
import { CfgOptionRecord } from '../persistence/cfg-option.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { OptionKind } from '../catalog/option-catalog.js';
import type { OptionLifecycleStatus } from '../catalog/option-lifecycle.js';

export type OptionRow = {
  id: string;
  organizationId: string | null;
  kind: OptionKind;
  name: string;
  code: string;
  color: string | null;
  symbol: string | null;
  position: number;
  isLocked: boolean;
  lifecycleStatus: OptionLifecycleStatus;
};

const COLUMNS = `
  id,
  organization_id AS "organizationId",
  kind,
  name,
  code,
  color,
  symbol,
  position,
  is_locked AS "isLocked",
  lifecycle_status AS "lifecycleStatus"
`;

function toOptionRow(row: CfgOptionRecord): OptionRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    kind: row.kind,
    name: row.name,
    code: row.code,
    color: row.color,
    symbol: row.symbol,
    position: row.position,
    isLocked: row.isLocked,
    lifecycleStatus: row.lifecycleStatus,
  } as OptionRow;
}

export type OptionListFilters = {
  lifecycleStatus?: OptionLifecycleStatus;
  assignableOnly?: boolean;
};

export class OptionRepository {
  async list(
    sql: SqlExecutor,
    organizationId: string,
    kind: OptionKind,
    page: PageQuery,
    filters: OptionListFilters = {},
  ): Promise<{ items: OptionRow[]; total: number }> {
    const params: unknown[] = [organizationId, kind];
    let where = `
      WHERE deleted_at IS NULL
        AND kind = $2
        AND (organization_id IS NULL OR organization_id = $1)`;
    if (filters.assignableOnly) {
      where += ` AND lifecycle_status = 'active'`;
    } else if (filters.lifecycleStatus) {
      params.push(filters.lifecycleStatus);
      where += ` AND lifecycle_status = $${params.length}`;
    }
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM cfg_options ${where}`,
      params,
    );
    params.push(page.pageSize, page.offset);
    const items = await sql.query<OptionRow>(
      `SELECT ${COLUMNS}
         FROM cfg_options
        ${where}
        ORDER BY
          CASE lifecycle_status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
          is_locked DESC,
          position,
          name
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async findUsable(
    sql: SqlExecutor,
    id: string,
    organizationId: string,
    kind: OptionKind,
    requireActive = false,
  ): Promise<OptionRow | null> {
    const rows = await sql.query<OptionRow>(
      `SELECT ${COLUMNS}
         FROM cfg_options
        WHERE id = $1
          AND deleted_at IS NULL
          AND kind = $3
          AND (organization_id IS NULL OR organization_id = $2)
          AND ($4::boolean = false OR lifecycle_status = 'active')`,
      [id, organizationId, kind, requireActive],
    );
    return rows[0] ?? null;
  }

  async findById(sql: SqlExecutor, id: string): Promise<OptionRow | null> {
    // const rows = await sql.query<OptionRow>(
    //   `SELECT ${COLUMNS}
    //      FROM cfg_options
    //     WHERE id = $1
    //       AND deleted_at IS NULL`,
    //   [id],
    // );
    const row = await orm().findOne(CfgOptionRecord, {
      where: { id, deletedAt: IsNull() },
    });
    return row === null ? null : toOptionRow(row);
  }

  async findSystemByCode(
    sql: SqlExecutor,
    kind: OptionKind,
    code: string,
  ): Promise<OptionRow | null> {
    // const rows = await sql.query<OptionRow>(
    //   `SELECT ${COLUMNS}
    //      FROM cfg_options
    //     WHERE organization_id IS NULL
    //       AND kind = $1
    //       AND code = $2
    //       AND deleted_at IS NULL`,
    //   [kind, code],
    // );
    const row = await orm().findOne(CfgOptionRecord, {
      where: { organizationId: IsNull(), kind, code, deletedAt: IsNull() },
    });
    return row === null ? null : toOptionRow(row);
  }

  async codeTaken(
    sql: SqlExecutor,
    organizationId: string,
    kind: OptionKind,
    code: string,
  ): Promise<boolean> {
    // const rows = await sql.query<{ ok: boolean }>(
    //   `SELECT true AS ok
    //      FROM cfg_options
    //     WHERE organization_id = $1
    //       AND kind = $2
    //       AND code = $3
    //       AND deleted_at IS NULL`,
    //   [organizationId, kind, code],
    // );
    return orm().exists(CfgOptionRecord, {
      where: { organizationId, kind, code, deletedAt: IsNull() },
    });
  }

  async insert(
    sql: SqlExecutor,
    input: {
      id: string;
      organizationId: string;
      kind: OptionKind;
      name: string;
      code: string;
      symbol: string | null;
      color: string | null;
      lifecycleStatus: OptionLifecycleStatus;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO cfg_options (
         id, organization_id, kind, name, code, symbol, color, position, is_locked, lifecycle_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1000, false, $8)`,
      [
        input.id,
        input.organizationId,
        input.kind,
        input.name,
        input.code,
        input.symbol,
        input.color,
        input.lifecycleStatus,
      ],
    );
  }

  async paint(sql: SqlExecutor, id: string, color: string | null): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE cfg_options
          SET color = $2,
              updated_at = now()
        WHERE id = $1
          AND deleted_at IS NULL
        RETURNING id`,
      [id, color],
    );
    return rows.length > 0;
  }

  async setLifecycleStatus(
    sql: SqlExecutor,
    id: string,
    organizationId: string,
    lifecycleStatus: OptionLifecycleStatus,
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE cfg_options
          SET lifecycle_status = $3,
              updated_at = now()
        WHERE id = $1
          AND organization_id = $2
          AND is_locked = false
          AND deleted_at IS NULL
        RETURNING id`,
      [id, organizationId, lifecycleStatus],
    );
    return rows.length > 0;
  }

  async rename(sql: SqlExecutor, id: string, organizationId: string, name: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE cfg_options
          SET name = $3,
              updated_at = now()
        WHERE id = $1
          AND organization_id = $2
          AND is_locked = false
          AND deleted_at IS NULL
        RETURNING id`,
      [id, organizationId, name],
    );
    return rows.length > 0;
  }

  async softDelete(sql: SqlExecutor, id: string, organizationId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE cfg_options
          SET deleted_at = now(),
              updated_at = now()
        WHERE id = $1
          AND organization_id = $2
          AND is_locked = false
          AND deleted_at IS NULL
        RETURNING id`,
      [id, organizationId],
    );
    return rows.length > 0;
  }

  async inUse(sql: SqlExecutor, id: string): Promise<boolean> {
    const rows = await sql.query<{ ok: boolean }>(
      `SELECT true AS ok
         FROM prj_projects
        WHERE deleted_at IS NULL
          AND (
            status_id = $1
            OR priority_id = $1
            OR health_id = $1
            OR department_id = $1
            OR currency_id = $1
          )
        UNION ALL
       SELECT true
         FROM prj_tasks
        WHERE deleted_at IS NULL
          AND (
            status_id = $1
            OR priority_id = $1
            OR task_type_id = $1
          )
        UNION ALL
       SELECT true
         FROM peo_employees
        WHERE deleted_at IS NULL
          AND (department_id = $1 OR designation_id = $1)
        UNION ALL
       SELECT true
         FROM peo_job_postings
        WHERE deleted_at IS NULL AND department_id = $1
        UNION ALL
       SELECT true
         FROM peo_transfers
        WHERE deleted_at IS NULL
          AND (from_department_id = $1 OR to_department_id = $1)
        UNION ALL
       SELECT true
         FROM peo_promotions
        WHERE deleted_at IS NULL
          AND (from_designation_id = $1 OR to_designation_id = $1)
        LIMIT 1`,
      [id],
    );
    return rows.length > 0;
  }
}
