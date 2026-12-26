import type { ListDocumentsQuery } from '../../dtos/people/document.schema.js';
import type { PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type DocumentRow = {
  id: string;
  organizationId: string;
  workspaceId: string;
  employeeId: string | null;
  employeeName: string | null;
  employeeUserId: string | null;
  managerEmployeeId: string | null;
  workflowId: string | null;
  workflowTaskId: string | null;
  name: string;
  category: string;
  description: string | null;
  isRequired: boolean;
  /** `expired` is derived from `expiresAt` for uploaded/verified files. */
  status: string;
  currentVersion: number;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  expiresAt: string | null;
  uploadedBy: string | null;
  uploadedByName: string | null;
  uploadedAt: Date | null;
  verifiedAt: Date | null;
  verifiedByName: string | null;
  verificationNotes: string | null;
  rejectionReason: string | null;
  createdBy: string;
  createdAt: Date;
};

export type DocumentVersionRow = {
  id: string;
  documentId: string;
  versionNumber: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  notes: string | null;
  uploadedBy: string;
  uploadedByName: string;
  uploadedAt: Date;
};

export type StoredFile = {
  storageKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  versionNumber: number;
};

export type DocumentFilter = ListDocumentsQuery & {
  /** Visibility for non-HR viewers. Null = HR sees everything. */
  viewerEmployeeId: string | null;
  isHr: boolean;
};

const USER_NAME = (alias: string) => `COALESCE(NULLIF(trim(${alias}.first_name || ' ' || ${alias}.last_name), ''), ${alias}.email)`;

const SELECT = `
  SELECT d.id,
         d.organization_id AS "organizationId",
         d.workspace_id AS "workspaceId",
         d.employee_id AS "employeeId",
         CASE WHEN e.id IS NULL THEN NULL ELSE e.first_name || ' ' || e.last_name END AS "employeeName",
         e.user_id AS "employeeUserId",
         e.manager_id AS "managerEmployeeId",
         d.workflow_id AS "workflowId",
         d.workflow_task_id AS "workflowTaskId",
         d.name,
         d.category,
         d.description,
         d.is_required AS "isRequired",
         CASE WHEN d.status IN ('uploaded', 'verified') AND d.expires_at IS NOT NULL AND d.expires_at < current_date
              THEN 'expired' ELSE d.status END AS status,
         d.current_version AS "currentVersion",
         d.file_name AS "fileName",
         d.mime_type AS "mimeType",
         d.size_bytes AS "sizeBytes",
         to_char(d.expires_at, 'YYYY-MM-DD') AS "expiresAt",
         d.uploaded_by AS "uploadedBy",
         ${USER_NAME('up')} AS "uploadedByName",
         d.uploaded_at AS "uploadedAt",
         d.verified_at AS "verifiedAt",
         ${USER_NAME('vf')} AS "verifiedByName",
         d.verification_notes AS "verificationNotes",
         d.rejection_reason AS "rejectionReason",
         d.created_by AS "createdBy",
         d.created_at AS "createdAt"
    FROM peo_documents d
    LEFT JOIN peo_employees e ON e.id = d.employee_id
    LEFT JOIN core_users up ON up.id = d.uploaded_by
    LEFT JOIN core_users vf ON vf.id = d.verified_by`;

export type NewDocument = {
  id: string;
  organizationId: string;
  workspaceId: string;
  employeeId: string | null;
  workflowId: string | null;
  workflowTaskId: string | null;
  name: string;
  category: string;
  description: string | null;
  isRequired: boolean;
  expiresAt: string | null;
  createdBy: string;
};

export type DocumentStats = { pending: number; verified: number; expired: number };

export class DocumentRepository {
  async list(
    tx: SqlExecutor,
    workspaceId: string,
    filter: DocumentFilter,
    page: PageQuery,
  ): Promise<{ items: DocumentRow[]; total: number; stats: DocumentStats }> {
    const params: unknown[] = [workspaceId];
    const clauses = ['d.workspace_id = $1', 'd.deleted_at IS NULL'];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      clauses.push(clause.replaceAll('?', `$${params.length}`));
    };
    if (!filter.isHr) {
      add(`(d.employee_id IS NULL OR d.employee_id = ? OR e.manager_id = ?)`, filter.viewerEmployeeId);
    }
    if (filter.scope === 'mine') add(`d.employee_id = ?`, filter.viewerEmployeeId);
    else if (filter.scope === 'company') clauses.push('d.employee_id IS NULL');
    if (filter.employeeId) add(`d.employee_id = ?`, filter.employeeId);
    if (filter.category) add(`d.category = ?`, filter.category);
    if (filter.status === 'expired') {
      clauses.push(`d.status IN ('uploaded', 'verified') AND d.expires_at < current_date`);
    } else if (filter.status) {
      add(`d.status = ?`, filter.status);
    }
    if (filter.search) {
      add(`(d.name ILIKE ? OR d.file_name ILIKE ?)`, `%${filter.search.replace(/[%_\\]/g, '\\$&')}%`);
    }
    const where = clauses.join(' AND ');
    const totals = await tx.query<{ n: number } & DocumentStats>(
      `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE d.status IN ('pending', 'uploaded'))::int AS pending,
              count(*) FILTER (WHERE d.status = 'verified')::int AS verified,
              count(*) FILTER (WHERE d.status = 'expired' OR (d.status IN ('uploaded', 'verified') AND d.expires_at < current_date))::int AS expired
         FROM peo_documents d LEFT JOIN peo_employees e ON e.id = d.employee_id WHERE ${where}`,
      params,
    );
    const items = await tx.query<DocumentRow>(
      `${SELECT} WHERE ${where} ORDER BY d.created_at DESC, d.id LIMIT ${page.pageSize} OFFSET ${page.offset}`,
      params,
    );
    const t = totals[0];
    return { items, total: t?.n ?? 0, stats: { pending: t?.pending ?? 0, verified: t?.verified ?? 0, expired: t?.expired ?? 0 } };
  }

  async find(tx: SqlExecutor, workspaceId: string, id: string): Promise<DocumentRow | null> {
    const rows = await tx.query<DocumentRow>(`${SELECT} WHERE d.id = $1 AND d.workspace_id = $2 AND d.deleted_at IS NULL`, [
      id,
      workspaceId,
    ]);
    return rows[0] ?? null;
  }

  async forTask(tx: SqlExecutor, taskId: string): Promise<DocumentRow[]> {
    return tx.query<DocumentRow>(`${SELECT} WHERE d.workflow_task_id = $1 AND d.deleted_at IS NULL ORDER BY d.created_at`, [
      taskId,
    ]);
  }

  async forWorkflow(tx: SqlExecutor, workflowId: string): Promise<DocumentRow[]> {
    return tx.query<DocumentRow>(`${SELECT} WHERE d.workflow_id = $1 AND d.deleted_at IS NULL ORDER BY d.created_at`, [
      workflowId,
    ]);
  }

  async versions(tx: SqlExecutor, documentId: string): Promise<DocumentVersionRow[]> {
    return tx.query<DocumentVersionRow>(
      `SELECT v.id, v.document_id AS "documentId", v.version_number AS "versionNumber",
              v.file_name AS "fileName", v.mime_type AS "mimeType", v.size_bytes AS "sizeBytes",
              v.notes, v.uploaded_by AS "uploadedBy", ${USER_NAME('u')} AS "uploadedByName",
              v.uploaded_at AS "uploadedAt"
         FROM peo_document_versions v JOIN core_users u ON u.id = v.uploaded_by
        WHERE v.document_id = $1 ORDER BY v.version_number DESC`,
      [documentId],
    );
  }

  async file(tx: SqlExecutor, documentId: string, version?: number): Promise<StoredFile | null> {
    const rows = await tx.query<StoredFile>(
      `SELECT storage_key AS "storageKey", file_name AS "fileName", mime_type AS "mimeType",
              size_bytes AS "sizeBytes", version_number AS "versionNumber"
         FROM peo_document_versions
        WHERE document_id = $1
          AND version_number = COALESCE($2::int, (SELECT current_version FROM peo_documents WHERE id = $1))`,
      [documentId, version ?? null],
    );
    return rows[0] ?? null;
  }

  async insert(tx: SqlExecutor, doc: NewDocument): Promise<void> {
    await tx.query(
      `INSERT INTO peo_documents
         (id, organization_id, workspace_id, employee_id, workflow_id, workflow_task_id, name, category,
          description, is_required, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        doc.id,
        doc.organizationId,
        doc.workspaceId,
        doc.employeeId,
        doc.workflowId,
        doc.workflowTaskId,
        doc.name,
        doc.category,
        doc.description,
        doc.isRequired,
        doc.expiresAt,
        doc.createdBy,
      ],
    );
  }

  /** Appends a version and points the document at it. Returns the new version number. */
  async addVersion(
    tx: SqlExecutor,
    input: {
      versionId: string;
      documentId: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      storageKey: string;
      notes: string | null;
      uploadedBy: string;
    },
  ): Promise<number> {
    const rows = await tx.query<{ n: number }>(
      `UPDATE peo_documents
          SET current_version = current_version + 1, file_name = $2, mime_type = $3, size_bytes = $4,
              storage_key = $5, status = 'uploaded', uploaded_by = $6, uploaded_at = now(),
              verified_by = NULL, verified_at = NULL, verification_notes = NULL, rejection_reason = NULL,
              updated_at = now()
        WHERE id = $1
        RETURNING current_version AS n`,
      [input.documentId, input.fileName, input.mimeType, input.sizeBytes, input.storageKey, input.uploadedBy],
    );
    const version = rows[0]?.n ?? 1;
    await tx.query(
      `INSERT INTO peo_document_versions
         (id, document_id, version_number, file_name, mime_type, size_bytes, storage_key, notes, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        input.versionId,
        input.documentId,
        version,
        input.fileName,
        input.mimeType,
        input.sizeBytes,
        input.storageKey,
        input.notes,
        input.uploadedBy,
      ],
    );
    return version;
  }

  async update(
    tx: SqlExecutor,
    id: string,
    values: { name?: string; category?: string; description?: string | null; expiresAt?: string | null },
  ): Promise<void> {
    const map = { name: 'name', category: 'category', description: 'description', expiresAt: 'expires_at' } as const;
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [field, column] of Object.entries(map) as [keyof typeof map, string][]) {
      const value = values[field];
      if (value === undefined) continue;
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    }
    if (sets.length === 0) return;
    await tx.query(`UPDATE peo_documents SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }

  async review(
    tx: SqlExecutor,
    id: string,
    input: { status: 'verified' | 'rejected'; notes: string | null; reviewer: string },
  ): Promise<void> {
    await tx.query(
      `UPDATE peo_documents
          SET status = $2, verified_by = $3, verified_at = now(),
              verification_notes = $4,
              rejection_reason = CASE WHEN $2 = 'rejected' THEN $4 ELSE NULL END,
              updated_at = now()
        WHERE id = $1`,
      [id, input.status, input.reviewer, input.notes],
    );
  }

  async softDelete(tx: SqlExecutor, id: string): Promise<void> {
    await tx.query(`UPDATE peo_documents SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
  }
}
