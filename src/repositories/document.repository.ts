import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { DocAssetRecord } from '../persistence/doc-asset.record.js';
import { DocFolderRecord } from '../persistence/doc-folder.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { DocumentListQuery } from '../dtos/document.schema.js';
import type { PageQuery } from '../http/page.js';

export type FolderRow = {
  id: string;
  name: string;
  color: string;
  docCount: number;
  updatedAt: string;
  createdByName: string;
};

export type DocumentRow = {
  id: string;
  folderId: string | null;
  folderName: string | null;
  name: string;
  summary: string | null;
  kind: 'document' | 'note' | 'template';
  starred: boolean;
  createdBy: string;
  ownerName: string;
  updatedByName: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type DocProperty = { id: string; label: string; value: string };

export type DocumentDetailRow = DocumentRow & {
  summary: string | null;
  body: string | null;
  content: Record<string, unknown> | null;
  status: 'draft' | 'published';
  properties: DocProperty[];
  icon: string | null;
  coverAssetId: string | null;
};

export type AssetRow = {
  id: string;
  storageKey: string;
  mime: string;
  bytes: number;
  originalName: string;
};

export type CommentRow = {
  id: string;
  body: string;
  authorName: string | null;
  createdAt: string;
};

export type OwnerRow = { id: string; name: string };

export type ActivityRow = {
  id: string;
  action: string;
  subject: string;
  actorName: string;
  documentId: string | null;
  createdAt: string;
};

export type StorageRow = {
  bytes: number;
  documents: number;
  notes: number;
  templates: number;
  documentBytes: number;
  noteBytes: number;
  templateBytes: number;
};

const DOC_SELECT = `
  SELECT d.id,
         d.folder_id AS "folderId",
         f.name AS "folderName",
         d.name,
         d.summary,
         d.kind,
         d.starred,
         d.created_by AS "createdBy",
         NULLIF(trim(ou.first_name || ' ' || ou.last_name), '') AS "ownerName",
         NULLIF(trim(uu.first_name || ' ' || uu.last_name), '') AS "updatedByName",
         d.updated_at AS "updatedAt",
         d.deleted_at AS "deletedAt"
`;

export class DocumentRepository {
  async listFolders(sql: SqlExecutor, workspaceId: string): Promise<FolderRow[]> {
    return sql.query<FolderRow>(
      `SELECT f.id,
              f.name,
              f.color,
              (
                SELECT count(*)::int FROM doc_documents d
                 WHERE d.folder_id = f.id AND d.deleted_at IS NULL
              ) AS "docCount",
              f.updated_at AS "updatedAt",
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "createdByName"
         FROM doc_folders f
         JOIN core_users u ON u.id = f.created_by
        WHERE f.workspace_id = $1
          AND f.deleted_at IS NULL
        ORDER BY f.name
        LIMIT 100`,
      [workspaceId],
    );
  }

  async findFolder(sql: SqlExecutor, workspaceId: string, folderId: string): Promise<{ id: string } | null> {
    // const rows = await sql.query<{ id: string }>(
    //   `SELECT id FROM doc_folders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    //   [folderId, workspaceId],
    // );
    const row = await orm().findOne(DocFolderRecord, {
      where: { id: folderId, workspaceId, deletedAt: IsNull() },
    });
    return row === null ? null : { id: row.id };
  }

  async insertFolder(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; name: string; color: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO doc_folders (id, workspace_id, name, color, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.workspaceId, input.name, input.color, input.createdBy],
    );
  }

  async updateFolder(
    sql: SqlExecutor,
    workspaceId: string,
    folderId: string,
    input: { name?: string; color?: string },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE doc_folders
          SET name = COALESCE($3, name),
              color = COALESCE($4, color),
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [folderId, workspaceId, input.name ?? null, input.color ?? null],
    );
    return rows.length > 0;
  }

  async archiveFolder(sql: SqlExecutor, workspaceId: string, folderId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE doc_folders
          SET deleted_at = now(), updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [folderId, workspaceId],
    );
    if (rows.length === 0) return false;
    await sql.query(
      `UPDATE doc_documents
          SET folder_id = NULL, updated_at = now()
        WHERE folder_id = $1 AND workspace_id = $2`,
      [folderId, workspaceId],
    );
    return true;
  }

  async listDocuments(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    filter: DocumentListQuery,
    page: PageQuery,
  ): Promise<{ items: DocumentRow[]; total: number }> {
    const { where, params } = documentWhere(workspaceId, userId, filter);
    const counted = await sql.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM doc_documents d ${where}`,
      params,
    );
    const limit = params.length + 1;
    const offset = params.length + 2;
    const items = await sql.query<DocumentRow>(
      `${DOC_SELECT}
         FROM doc_documents d
         LEFT JOIN doc_folders f ON f.id = d.folder_id
         JOIN core_users ou ON ou.id = d.created_by
         JOIN core_users uu ON uu.id = d.updated_by
         ${where}
        ORDER BY d.updated_at DESC
        LIMIT $${limit} OFFSET $${offset}`,
      [...params, page.pageSize, page.offset],
    );
    return { items, total: counted[0]?.total ?? 0 };
  }

  async findDocument(sql: SqlExecutor, workspaceId: string, documentId: string): Promise<DocumentDetailRow | null> {
    const rows = await sql.query<DocumentDetailRow>(
      `${DOC_SELECT},
              d.body,
              d.content,
              d.status,
              d.properties,
              d.icon,
              d.cover_asset_id AS "coverAssetId"
         FROM doc_documents d
         LEFT JOIN doc_folders f ON f.id = d.folder_id
         JOIN core_users ou ON ou.id = d.created_by
         JOIN core_users uu ON uu.id = d.updated_by
        WHERE d.id = $1 AND d.workspace_id = $2`,
      [documentId, workspaceId],
    );
    return rows[0] ?? null;
  }

  async insertDocument(
    sql: SqlExecutor,
    input: {
      id: string;
      workspaceId: string;
      folderId: string | null;
      name: string;
      summary: string | null;
      body: string | null;
      kind: string;
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO doc_documents (
         id, workspace_id, folder_id, name, summary, body, kind, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [
        input.id,
        input.workspaceId,
        input.folderId,
        input.name,
        input.summary,
        input.body,
        input.kind,
        input.createdBy,
      ],
    );
  }

  async updateDocument(
    sql: SqlExecutor,
    workspaceId: string,
    documentId: string,
    userId: string,
    input: {
      name?: string;
      summary?: string | null;
      body?: string | null;
      kind?: string;
      folderId?: string | null;
      starred?: boolean;
      folderProvided: boolean;
    },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE doc_documents
          SET name = COALESCE($4, name),
              summary = CASE WHEN $5::boolean THEN $6 ELSE summary END,
              body = CASE WHEN $7::boolean THEN $8 ELSE body END,
              kind = COALESCE($9, kind),
              folder_id = CASE WHEN $10::boolean THEN $11::uuid ELSE folder_id END,
              starred = COALESCE($12, starred),
              updated_by = $3,
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [
        documentId,
        workspaceId,
        userId,
        input.name ?? null,
        input.summary !== undefined,
        input.summary ?? null,
        input.body !== undefined,
        input.body ?? null,
        input.kind ?? null,
        input.folderProvided,
        input.folderId ?? null,
        input.starred ?? null,
      ],
    );
    return rows.length > 0;
  }

  async setDeleted(
    sql: SqlExecutor,
    workspaceId: string,
    documentId: string,
    userId: string,
    deleted: boolean,
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE doc_documents
          SET deleted_at = CASE WHEN $4::boolean THEN now() ELSE NULL END,
              updated_by = $3,
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2
        RETURNING id`,
      [documentId, workspaceId, userId, deleted],
    );
    return rows.length > 0;
  }

  async listOwners(sql: SqlExecutor, workspaceId: string): Promise<OwnerRow[]> {
    return sql.query<OwnerRow>(
      `SELECT DISTINCT u.id,
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS name
         FROM doc_documents d
         JOIN core_users u ON u.id = d.created_by
        WHERE d.workspace_id = $1
        ORDER BY name
        LIMIT 100`,
      [workspaceId],
    );
  }

  async listActivity(sql: SqlExecutor, workspaceId: string): Promise<ActivityRow[]> {
    return sql.query<ActivityRow>(
      `SELECT e.id,
              e.action,
              e.subject,
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "actorName",
              e.document_id AS "documentId",
              e.created_at AS "createdAt"
         FROM doc_events e
         JOIN core_users u ON u.id = e.actor_id
        WHERE e.workspace_id = $1
        ORDER BY e.created_at DESC
        LIMIT 8`,
      [workspaceId],
    );
  }

  async insertEvent(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; documentId: string | null; actorId: string; action: string; subject: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO doc_events (id, workspace_id, document_id, actor_id, action, subject)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.id, input.workspaceId, input.documentId, input.actorId, input.action, input.subject],
    );
  }

  async savePage(
    sql: SqlExecutor,
    workspaceId: string,
    documentId: string,
    userId: string,
    input: {
      name: string;
      summary: string | null;
      body: string | null;
      content: unknown;
      status?: string;
      properties?: DocProperty[];
      icon?: string | null;
      iconProvided: boolean;
      coverAssetId?: string | null;
      coverProvided: boolean;
      folderId?: string | null;
      folderProvided: boolean;
    },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE doc_documents
          SET name = $4,
              summary = $5,
              body = $6,
              content = $7::jsonb,
              status = COALESCE($8, status),
              properties = COALESCE($9::jsonb, properties),
              icon = CASE WHEN $10::boolean THEN $11 ELSE icon END,
              cover_asset_id = CASE WHEN $12::boolean THEN $13::uuid ELSE cover_asset_id END,
              folder_id = CASE WHEN $14::boolean THEN $15::uuid ELSE folder_id END,
              updated_by = $3,
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [
        documentId,
        workspaceId,
        userId,
        input.name,
        input.summary,
        input.body,
        input.content === null ? null : JSON.stringify(input.content),
        input.status ?? null,
        input.properties === undefined ? null : JSON.stringify(input.properties),
        input.iconProvided,
        input.icon ?? null,
        input.coverProvided,
        input.coverAssetId ?? null,
        input.folderProvided,
        input.folderId ?? null,
      ],
    );
    return rows.length > 0;
  }

  async insertAsset(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; documentId: string | null; storageKey: string; mime: string; bytes: number; originalName: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO doc_assets (id, workspace_id, document_id, storage_key, mime, bytes, original_name, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [input.id, input.workspaceId, input.documentId, input.storageKey, input.mime, input.bytes, input.originalName, input.createdBy],
    );
  }

  async findAsset(sql: SqlExecutor, workspaceId: string, assetId: string): Promise<AssetRow | null> {
    // const rows = await sql.query<AssetRow>(
    //   `SELECT id, storage_key AS "storageKey", mime, bytes, original_name AS "originalName"
    //      FROM doc_assets
    //     WHERE id = $1 AND workspace_id = $2`,
    //   [assetId, workspaceId],
    // );
    const row = await orm().findOne(DocAssetRecord, {
      where: { id: assetId, workspaceId },
    });
    if (row === null) return null;
    return {
      id: row.id,
      storageKey: row.storageKey,
      mime: row.mime,
      bytes: row.bytes,
      originalName: row.originalName,
    };
  }

  async listComments(sql: SqlExecutor, workspaceId: string, documentId: string): Promise<CommentRow[]> {
    return sql.query<CommentRow>(
      `SELECT c.id,
              c.body,
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "authorName",
              c.created_at AS "createdAt"
         FROM doc_comments c
         JOIN core_users u ON u.id = c.created_by
        WHERE c.workspace_id = $1
          AND c.document_id = $2
          AND c.deleted_at IS NULL
        ORDER BY c.created_at
        LIMIT 100`,
      [workspaceId, documentId],
    );
  }

  async insertComment(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; documentId: string; body: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO doc_comments (id, workspace_id, document_id, body, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.workspaceId, input.documentId, input.body, input.createdBy],
    );
  }

  async storage(sql: SqlExecutor, workspaceId: string): Promise<StorageRow> {
    const rows = await sql.query<StorageRow>(
      `SELECT coalesce(sum(octet_length(coalesce(body, '')) + octet_length(name) + octet_length(coalesce(summary, ''))), 0)::int AS bytes,
              count(*) FILTER (WHERE kind = 'document')::int AS documents,
              count(*) FILTER (WHERE kind = 'note')::int AS notes,
              count(*) FILTER (WHERE kind = 'template')::int AS templates,
              coalesce(sum(octet_length(coalesce(body, '')) + octet_length(name) + octet_length(coalesce(summary, ''))) FILTER (WHERE kind = 'document'), 0)::int AS "documentBytes",
              coalesce(sum(octet_length(coalesce(body, '')) + octet_length(name) + octet_length(coalesce(summary, ''))) FILTER (WHERE kind = 'note'), 0)::int AS "noteBytes",
              coalesce(sum(octet_length(coalesce(body, '')) + octet_length(name) + octet_length(coalesce(summary, ''))) FILTER (WHERE kind = 'template'), 0)::int AS "templateBytes"
         FROM doc_documents
        WHERE workspace_id = $1
          AND deleted_at IS NULL`,
      [workspaceId],
    );
    return (
      rows[0] ?? {
        bytes: 0,
        documents: 0,
        notes: 0,
        templates: 0,
        documentBytes: 0,
        noteBytes: 0,
        templateBytes: 0,
      }
    );
  }
}

function documentWhere(workspaceId: string, userId: string, filter: DocumentListQuery) {
  const params: unknown[] = [workspaceId];
  const clauses = ['d.workspace_id = $1'];
  const view = filter.view ?? 'all';
  if (view === 'trash') clauses.push('d.deleted_at IS NOT NULL');
  else clauses.push('d.deleted_at IS NULL');
  if (view === 'mine') {
    params.push(userId);
    clauses.push(`d.created_by = $${params.length}`);
  }
  if (view === 'shared') {
    params.push(userId);
    clauses.push(`d.created_by <> $${params.length}`);
  }
  if (view === 'starred') clauses.push('d.starred = true');
  if (view === 'templates') clauses.push(`d.kind = 'template'`);
  if (filter.kind && view !== 'templates') {
    params.push(filter.kind);
    clauses.push(`d.kind = $${params.length}`);
  }
  if (filter.ownerId) {
    params.push(filter.ownerId);
    clauses.push(`d.created_by = $${params.length}`);
  }
  if (filter.folderId) {
    params.push(filter.folderId);
    clauses.push(`d.folder_id = $${params.length}`);
  }
  if (filter.q) {
    params.push(`%${filter.q}%`);
    clauses.push(`(d.name ILIKE $${params.length} OR coalesce(d.summary, '') ILIKE $${params.length})`);
  }
  return { where: `WHERE ${clauses.join(' AND ')}`, params };
}
