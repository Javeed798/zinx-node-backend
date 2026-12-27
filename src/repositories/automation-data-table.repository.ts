import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { AutomationDataRowRecord } from '../persistence/automation-data-row.record.js';
import { AutomationDataTableRecord } from '../persistence/automation-data-table.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type DataTableRow = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  rowCount?: number;
};

export type DataRowRecord = {
  id: string;
  tableId: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

function toDataTableRow(row: AutomationDataTableRecord): DataTableRow {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as unknown as DataTableRow;
}

function toDataRow(row: AutomationDataRowRecord): DataRowRecord {
  return {
    id: row.id,
    tableId: row.tableId,
    data: row.data,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as unknown as DataRowRecord;
}

export class AutomationDataTableRepository {
  async list(sql: SqlExecutor, workspaceId: string): Promise<DataTableRow[]> {
    // return sql.query<DataTableRow>(
    //   `SELECT id, name, created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_data_tables
    //     WHERE workspace_id = $1 AND deleted_at IS NULL
    //     ORDER BY name ASC`,
    //   [workspaceId],
    // );
    const rows = await orm().find(AutomationDataTableRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { name: 'ASC' },
    });
    return rows.map(toDataTableRow);
  }

  async listWithCounts(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { q?: string; skip?: number; take?: number } = {},
  ): Promise<DataTableRow[]> {
    const params: unknown[] = [workspaceId];
    let where = `t.workspace_id = $1 AND t.deleted_at IS NULL`;
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND t.name ILIKE $${params.length}`;
    }
    let limit = '';
    if (filter.take != null) {
      params.push(filter.take, filter.skip ?? 0);
      limit = ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }
    return sql.query<DataTableRow>(
      `SELECT t.id,
              t.name,
              t.created_at AS "createdAt",
              t.updated_at AS "updatedAt",
              COALESCE(COUNT(r.id), 0)::int AS "rowCount"
         FROM automation_data_tables t
         LEFT JOIN automation_data_rows r ON r.table_id = t.id
        WHERE ${where}
        GROUP BY t.id
        ORDER BY t.name ASC${limit}`,
      params,
    );
  }

  async countTables(sql: SqlExecutor, workspaceId: string, q = '') {
    const params: unknown[] = [workspaceId];
    let where = `workspace_id = $1 AND deleted_at IS NULL`;
    if (q) {
      params.push(`%${q}%`);
      where += ` AND name ILIKE $${params.length}`;
    }
    const found = await sql.query<{ count: number; rowTotal: number }>(
      `SELECT count(*)::int AS count,
              coalesce(sum((SELECT count(*) FROM automation_data_rows r WHERE r.table_id = t.id)), 0)::int AS "rowTotal"
         FROM automation_data_tables t
        WHERE ${where}`,
      params,
    );
    return { count: found[0]?.count ?? 0, rows: found[0]?.rowTotal ?? 0 };
  }

  async rename(sql: SqlExecutor, workspaceId: string, id: string, name: string): Promise<DataTableRow | null> {
    await sql.query(
      `UPDATE automation_data_tables
          SET name = $3, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, name],
    );
    return this.find(sql, workspaceId, id);
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE automation_data_tables
          SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [workspaceId, id],
    );
    return rows.length > 0;
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<DataTableRow | null> {
    // const rows = await sql.query<DataTableRow>(
    //   `SELECT id, name, created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_data_tables
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(AutomationDataTableRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    return row === null ? null : toDataTableRow(row);
  }

  async create(sql: SqlExecutor, workspaceId: string, name: string): Promise<DataTableRow> {
    const id = randomUUID();
    await sql.query(
      `INSERT INTO automation_data_tables (id, workspace_id, name) VALUES ($1, $2, $3)`,
      [id, workspaceId, name],
    );
    const rows = await sql.query<DataTableRow>(
      `SELECT id, name, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_data_tables
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
    const row = rows[0];
    if (!row) throw new Error('Failed to create data table');
    return row;
  }

  async insertRow(
    sql: SqlExecutor,
    tableId: string,
    data: Record<string, unknown>,
  ): Promise<DataRowRecord> {
    const id = randomUUID();
    await sql.query(`INSERT INTO automation_data_rows (id, table_id, data) VALUES ($1, $2, $3)`, [
      id,
      tableId,
      JSON.stringify(data),
    ]);
    const rows = await sql.query<DataRowRecord>(
      `SELECT id, table_id AS "tableId", data, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_data_rows WHERE id = $1`,
      [id],
    );
    return rows[0]!;
  }

  async listRows(
    sql: SqlExecutor,
    tableId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: DataRowRecord[]; total: number }> {
    // const items = await sql.query<DataRowRecord>(
    //   `SELECT id, table_id AS "tableId", data, created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_data_rows
    //     WHERE table_id = $1
    //     ORDER BY created_at DESC
    //     LIMIT ${limit} OFFSET ${offset}`,
    //   [tableId],
    // );
    // const totalRows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM automation_data_rows WHERE table_id = $1`,
    //   [tableId],
    // );
    const items = await orm().find(AutomationDataRowRecord, {
      where: { tableId },
      order: { createdAt: 'DESC' },
      take: limit,
      skip: offset,
    });
    const total = await orm().count(AutomationDataRowRecord, { where: { tableId } });
    return { items: items.map(toDataRow), total };
  }

  async getRow(sql: SqlExecutor, tableId: string, rowId: string): Promise<DataRowRecord | null> {
    // const rows = await sql.query<DataRowRecord>(
    //   `SELECT id, table_id AS "tableId", data, created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM automation_data_rows WHERE table_id = $1 AND id = $2`,
    //   [tableId, rowId],
    // );
    const row = await orm().findOne(AutomationDataRowRecord, {
      where: { tableId, id: rowId },
    });
    return row === null ? null : toDataRow(row);
  }

  async updateRow(
    sql: SqlExecutor,
    tableId: string,
    rowId: string,
    data: Record<string, unknown>,
  ): Promise<DataRowRecord | null> {
    await sql.query(
      `UPDATE automation_data_rows SET data = $3, updated_at = now() WHERE table_id = $1 AND id = $2`,
      [tableId, rowId, JSON.stringify(data)],
    );
    const rows = await sql.query<DataRowRecord>(
      `SELECT id, table_id AS "tableId", data, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM automation_data_rows WHERE table_id = $1 AND id = $2`,
      [tableId, rowId],
    );
    return rows[0] ?? null;
  }

  async deleteRow(sql: SqlExecutor, tableId: string, rowId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM automation_data_rows WHERE table_id = $1 AND id = $2 RETURNING id`,
      [tableId, rowId],
    );
    return rows.length > 0;
  }
}
