import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { PageQuery } from '../http/page.js';

export type StorageFileRow = {
  id: string;
  workspaceId: string;
  objectKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  category: string;
  createdBy: string;
  createdAt: string;
  createdByName: string | null;
};

export class StorageFileRepository {
  async insert(
    tx: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      objectKey: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      category: string;
      createdBy: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO storage_files
         (id, workspace_id, object_key, file_name, mime_type, size_bytes, category, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        row.id,
        row.workspaceId,
        row.objectKey,
        row.fileName,
        row.mimeType,
        row.sizeBytes,
        row.category,
        row.createdBy,
      ],
    );
  }

  async find(tx: SqlExecutor, workspaceId: string, fileId: string): Promise<StorageFileRow | null> {
    const rows = await tx.query<StorageFileRow>(
      `SELECT
         f.id,
         f.workspace_id AS "workspaceId",
         f.object_key AS "objectKey",
         f.file_name AS "fileName",
         f.mime_type AS "mimeType",
         f.size_bytes::text AS "sizeBytes",
         f.category,
         f.created_by AS "createdBy",
         f.created_at AS "createdAt",
         NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS "createdByName"
       FROM storage_files f
       JOIN core_users u ON u.id = f.created_by
      WHERE f.id = $1 AND f.workspace_id = $2 AND f.deleted_at IS NULL`,
      [fileId, workspaceId],
    );
    const row = rows[0];
    if (!row) return null;
    return { ...row, sizeBytes: Number(row.sizeBytes) };
  }

  async list(
    tx: SqlExecutor,
    workspaceId: string,
    category: string | null,
    page: PageQuery,
  ): Promise<{ items: StorageFileRow[]; total: number }> {
    const params: unknown[] = [workspaceId];
    let catSql = '';
    if (category) {
      params.push(category);
      catSql = `AND f.category = $${params.length}`;
    }
    params.push(page.pageSize, page.offset);

    const items = await tx.query<StorageFileRow & { sizeBytes: string }>(
      `SELECT
         f.id,
         f.workspace_id AS "workspaceId",
         f.object_key AS "objectKey",
         f.file_name AS "fileName",
         f.mime_type AS "mimeType",
         f.size_bytes::text AS "sizeBytes",
         f.category,
         f.created_by AS "createdBy",
         f.created_at AS "createdAt",
         NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS "createdByName"
       FROM storage_files f
       JOIN core_users u ON u.id = f.created_by
      WHERE f.workspace_id = $1 AND f.deleted_at IS NULL ${catSql}
      ORDER BY f.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    const countParams = category ? [workspaceId, category] : [workspaceId];
    const countSql = category
      ? `SELECT count(*)::text AS n FROM storage_files f WHERE f.workspace_id = $1 AND f.deleted_at IS NULL AND f.category = $2`
      : `SELECT count(*)::text AS n FROM storage_files f WHERE f.workspace_id = $1 AND f.deleted_at IS NULL`;
    const counted = await tx.query<{ n: string }>(countSql, countParams);

    return {
      items: items.map((r) => ({ ...r, sizeBytes: Number(r.sizeBytes) })),
      total: Number(counted[0]?.n ?? 0),
    };
  }

  async softDelete(tx: SqlExecutor, workspaceId: string, fileId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE storage_files SET deleted_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [fileId, workspaceId],
    );
    return rows.length > 0;
  }
}
