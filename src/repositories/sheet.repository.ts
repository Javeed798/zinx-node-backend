import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { PageQuery } from '../http/page.js';
import type { SheetListQuery } from '../dtos/sheet.schema.js';
import type { WorkbookModel } from '../sheets/model.js';

export type SheetFolderRow = {
  id: string;
  name: string;
  color: string;
  bookCount: number;
  updatedAt: string;
  createdByName: string;
};

export type SheetBookRow = {
  id: string;
  folderId: string | null;
  folderName: string | null;
  name: string;
  starred: boolean;
  version: number;
  sheetCount: number;
  cellCount: number;
  createdBy: string;
  ownerName: string;
  updatedByName: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type SheetBookDetail = SheetBookRow & { workbook: WorkbookModel };

export type SheetCommentRow = {
  id: string;
  sheetId: string;
  cell: string;
  body: string;
  authorName: string | null;
  createdAt: string;
};

export type SheetVersionRow = {
  id: string;
  version: number;
  name: string;
  authorName: string | null;
  createdAt: string;
};

export type SheetActivityRow = {
  id: string;
  action: string;
  subject: string;
  actorName: string;
  bookId: string | null;
  createdAt: string;
};

const BOOK_SELECT = `
  SELECT b.id,
         b.folder_id AS "folderId",
         f.name AS "folderName",
         b.name,
         b.starred,
         b.version,
         b.sheet_count AS "sheetCount",
         b.cell_count AS "cellCount",
         b.created_by AS "createdBy",
         NULLIF(trim(ou.first_name || ' ' || ou.last_name), '') AS "ownerName",
         NULLIF(trim(uu.first_name || ' ' || uu.last_name), '') AS "updatedByName",
         b.updated_at AS "updatedAt",
         b.deleted_at AS "deletedAt"
`;

export class SheetRepository {
  async listFolders(sql: SqlExecutor, workspaceId: string): Promise<SheetFolderRow[]> {
    return sql.query<SheetFolderRow>(
      `SELECT f.id, f.name, f.color,
              (SELECT count(*)::int FROM sheet_books b WHERE b.folder_id = f.id AND b.deleted_at IS NULL) AS "bookCount",
              f.updated_at AS "updatedAt",
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "createdByName"
         FROM sheet_folders f
         JOIN core_users u ON u.id = f.created_by
        WHERE f.workspace_id = $1 AND f.deleted_at IS NULL
        ORDER BY f.name
        LIMIT 100`,
      [workspaceId],
    );
  }

  async findFolder(sql: SqlExecutor, workspaceId: string, folderId: string): Promise<{ id: string } | null> {
    const rows = await sql.query<{ id: string }>(
      `SELECT id FROM sheet_folders WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [folderId, workspaceId],
    );
    return rows[0] ?? null;
  }

  async insertFolder(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; name: string; color: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_folders (id, workspace_id, name, color, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [input.id, input.workspaceId, input.name, input.color, input.createdBy],
    );
  }

  async updateFolder(sql: SqlExecutor, workspaceId: string, folderId: string, input: { name?: string; color?: string }): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE sheet_folders
          SET name = COALESCE($3, name), color = COALESCE($4, color), updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [folderId, workspaceId, input.name ?? null, input.color ?? null],
    );
    return rows.length > 0;
  }

  async archiveFolder(sql: SqlExecutor, workspaceId: string, folderId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE sheet_folders SET deleted_at = now(), updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [folderId, workspaceId],
    );
    if (rows.length === 0) return false;
    await sql.query(`UPDATE sheet_books SET folder_id = NULL, updated_at = now() WHERE folder_id = $1 AND workspace_id = $2`, [
      folderId,
      workspaceId,
    ]);
    return true;
  }

  async listBooks(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    filter: SheetListQuery,
    page: PageQuery,
  ): Promise<{ items: SheetBookRow[]; total: number }> {
    const where = [`b.workspace_id = $1`];
    const params: unknown[] = [workspaceId];
    if (filter.view === 'trash') where.push(`b.deleted_at IS NOT NULL`);
    else where.push(`b.deleted_at IS NULL`);
    if (filter.view === 'mine') {
      params.push(userId);
      where.push(`b.created_by = $${params.length}`);
    }
    if (filter.view === 'starred') where.push(`b.starred = true`);
    if (filter.folderId) {
      params.push(filter.folderId);
      where.push(`b.folder_id = $${params.length}`);
    }
    if (filter.q) {
      params.push(`%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
      where.push(`b.name ILIKE $${params.length}`);
    }
    const whereSql = where.join(' AND ');
    const totalRows = await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM sheet_books b WHERE ${whereSql}`, params);
    params.push(page.pageSize, page.offset);
    const items = await sql.query<SheetBookRow>(
      `${BOOK_SELECT}
         FROM sheet_books b
         LEFT JOIN sheet_folders f ON f.id = b.folder_id
         JOIN core_users ou ON ou.id = b.created_by
         JOIN core_users uu ON uu.id = b.updated_by
        WHERE ${whereSql}
        ORDER BY b.updated_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { items, total: totalRows[0]?.n ?? 0 };
  }

  async findBook(sql: SqlExecutor, workspaceId: string, bookId: string, includeTrash = false): Promise<SheetBookDetail | null> {
    const rows = await sql.query<SheetBookDetail>(
      `${BOOK_SELECT}, b.workbook
         FROM sheet_books b
         LEFT JOIN sheet_folders f ON f.id = b.folder_id
         JOIN core_users ou ON ou.id = b.created_by
         JOIN core_users uu ON uu.id = b.updated_by
        WHERE b.id = $1 AND b.workspace_id = $2 ${includeTrash ? '' : 'AND b.deleted_at IS NULL'}`,
      [bookId, workspaceId],
    );
    return rows[0] ?? null;
  }

  async insertBook(
    sql: SqlExecutor,
    input: {
      id: string;
      workspaceId: string;
      folderId: string | null;
      name: string;
      workbook: WorkbookModel;
      cellCount: number;
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_books (id, workspace_id, folder_id, name, sheet_count, cell_count, workbook, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)`,
      [input.id, input.workspaceId, input.folderId, input.name, input.workbook.sheets.length, input.cellCount, JSON.stringify(input.workbook), input.createdBy],
    );
  }

  async updateBook(
    sql: SqlExecutor,
    workspaceId: string,
    bookId: string,
    actorId: string,
    input: { name?: string; starred?: boolean; folderId?: string | null },
  ): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE sheet_books
          SET name = COALESCE($4, name),
              starred = COALESCE($5, starred),
              folder_id = CASE WHEN $6::boolean THEN $7 ELSE folder_id END,
              updated_by = $3,
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [bookId, workspaceId, actorId, input.name ?? null, input.starred ?? null, input.folderId !== undefined, input.folderId ?? null],
    );
    return rows.length > 0;
  }

  async saveWorkbook(
    sql: SqlExecutor,
    workspaceId: string,
    bookId: string,
    actorId: string,
    expectedVersion: number,
    workbook: WorkbookModel,
    cellCount: number,
  ): Promise<number | null> {
    const rows = await sql.query<{ version: number }>(
      `UPDATE sheet_books
          SET workbook = $5::jsonb,
              sheet_count = $6,
              cell_count = $7,
              version = version + 1,
              updated_by = $4,
              updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL AND version = $3
        RETURNING version`,
      [bookId, workspaceId, expectedVersion, actorId, JSON.stringify(workbook), workbook.sheets.length, cellCount],
    );
    return rows[0]?.version ?? null;
  }

  async setTrash(sql: SqlExecutor, workspaceId: string, bookId: string, trash: boolean): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      trash
        ? `UPDATE sheet_books SET deleted_at = now(), updated_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL RETURNING id`
        : `UPDATE sheet_books SET deleted_at = NULL, updated_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NOT NULL RETURNING id`,
      [bookId, workspaceId],
    );
    return rows.length > 0;
  }

  async insertComment(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; bookId: string; sheetId: string; cell: string; body: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_comments (id, workspace_id, book_id, sheet_id, cell, body, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [input.id, input.workspaceId, input.bookId, input.sheetId, input.cell.toUpperCase(), input.body, input.createdBy],
    );
  }

  async listComments(sql: SqlExecutor, bookId: string): Promise<SheetCommentRow[]> {
    return sql.query<SheetCommentRow>(
      `SELECT c.id, c.sheet_id AS "sheetId", c.cell, c.body,
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "authorName",
              c.created_at AS "createdAt"
         FROM sheet_comments c
         JOIN core_users u ON u.id = c.created_by
        WHERE c.book_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.created_at`,
      [bookId],
    );
  }

  async insertVersion(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; bookId: string; version: number; name: string; workbook: WorkbookModel; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_versions (id, workspace_id, book_id, version, name, workbook, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [input.id, input.workspaceId, input.bookId, input.version, input.name, JSON.stringify(input.workbook), input.createdBy],
    );
    await sql.query(
      `DELETE FROM sheet_versions
        WHERE book_id = $1
          AND id NOT IN (SELECT id FROM sheet_versions WHERE book_id = $1 ORDER BY version DESC LIMIT 30)`,
      [input.bookId],
    );
  }

  async listVersions(sql: SqlExecutor, bookId: string): Promise<SheetVersionRow[]> {
    return sql.query<SheetVersionRow>(
      `SELECT v.id, v.version, v.name,
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "authorName",
              v.created_at AS "createdAt"
         FROM sheet_versions v
         JOIN core_users u ON u.id = v.created_by
        WHERE v.book_id = $1
        ORDER BY v.version DESC
        LIMIT 30`,
      [bookId],
    );
  }

  async findVersion(sql: SqlExecutor, bookId: string, versionId: string): Promise<{ workbook: WorkbookModel } | null> {
    const rows = await sql.query<{ workbook: WorkbookModel }>(
      `SELECT workbook FROM sheet_versions WHERE id = $1 AND book_id = $2`,
      [versionId, bookId],
    );
    return rows[0] ?? null;
  }

  async insertEvent(
    sql: SqlExecutor,
    input: { id: string; workspaceId: string; bookId: string | null; actorId: string; action: string; subject: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_events (id, workspace_id, book_id, actor_id, action, subject) VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.id, input.workspaceId, input.bookId, input.actorId, input.action, input.subject],
    );
  }

  async listActivity(sql: SqlExecutor, workspaceId: string): Promise<SheetActivityRow[]> {
    return sql.query<SheetActivityRow>(
      `SELECT e.id, e.action, e.subject, e.book_id AS "bookId", e.created_at AS "createdAt",
              NULLIF(trim(u.first_name || ' ' || u.last_name), '') AS "actorName"
         FROM sheet_events e
         JOIN core_users u ON u.id = e.actor_id
        WHERE e.workspace_id = $1
        ORDER BY e.created_at DESC
        LIMIT 20`,
      [workspaceId],
    );
  }

  async liveSnapshot(sql: SqlExecutor, workspaceId: string): Promise<Record<string, number>> {
    const rows = await sql.query<Record<string, number>>(
      `SELECT
          (SELECT count(*)::int FROM prj_projects WHERE workspace_id = $1 AND deleted_at IS NULL) AS projects,
          (SELECT count(*)::int FROM prj_projects p JOIN cfg_options s ON s.id = p.status_id
            WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND s.code = 'active') AS "projects.active",
          (SELECT count(*)::int FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id
            WHERE p.workspace_id = $1 AND t.deleted_at IS NULL AND p.deleted_at IS NULL) AS tasks,
          (SELECT count(*)::int FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id
            JOIN cfg_options s ON s.id = t.status_id
            WHERE p.workspace_id = $1 AND t.deleted_at IS NULL AND p.deleted_at IS NULL
              AND s.code NOT IN ('completed', 'archived', 'done')) AS "tasks.open",
          (SELECT count(*)::int FROM prj_tasks t JOIN prj_projects p ON p.id = t.project_id
            JOIN cfg_options s ON s.id = t.status_id
            WHERE p.workspace_id = $1 AND t.deleted_at IS NULL AND p.deleted_at IS NULL
              AND s.code IN ('completed', 'done')) AS "tasks.done",
          (SELECT count(*)::int FROM crm_contacts WHERE workspace_id = $1 AND deleted_at IS NULL) AS contacts,
          (SELECT count(*)::int FROM crm_deals WHERE workspace_id = $1 AND deleted_at IS NULL) AS deals,
          (SELECT count(*)::int FROM crm_deals WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open') AS "deals.open",
          (SELECT coalesce(sum(amount), 0)::float FROM crm_deals WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'open') AS "deals.amount",
          (SELECT count(*)::int FROM crm_leads WHERE workspace_id = $1 AND deleted_at IS NULL) AS leads,
          (SELECT count(*)::int FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL) AS companies,
          (SELECT count(*)::int FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL) AS employees,
          (SELECT count(*)::int FROM peo_employees WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active') AS "employees.active",
          (SELECT count(*)::int FROM svc_tickets WHERE workspace_id = $1 AND deleted_at IS NULL) AS tickets,
          (SELECT count(*)::int FROM svc_tickets WHERE workspace_id = $1 AND deleted_at IS NULL AND status IN ('new','open','pending')) AS "tickets.open"`,
      [workspaceId],
    );
    return rows[0] ?? {};
  }

  async displayName(sql: SqlExecutor, userId: string): Promise<string | null> {
    const rows = await sql.query<{ name: string | null }>(
      `SELECT NULLIF(btrim(concat_ws(' ', first_name, last_name)), '') AS name
         FROM core_users WHERE id = $1 AND deleted_at IS NULL`,
      [userId],
    );
    return rows[0]?.name ?? null;
  }

  async findUserByEmail(sql: SqlExecutor, email: string): Promise<{ id: string; email: string } | null> {
    const rows = await sql.query<{ id: string; email: string }>(
      `SELECT id, email FROM core_users WHERE lower(email) = lower($1) AND deleted_at IS NULL`,
      [email],
    );
    return rows[0] ?? null;
  }

  async collabRole(
    sql: SqlExecutor,
    userId: string,
    workspaceId: string,
    bookId: string,
  ): Promise<'VIEW' | 'EDIT' | null> {
    const rows = await sql.query<{ role: 'VIEW' | 'EDIT' | null; member: boolean }>(
      `SELECT
         EXISTS (
           SELECT 1
             FROM core_members m
             JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
             JOIN core_workspaces w ON w.id = m.workspace_id AND w.deleted_at IS NULL
            WHERE m.workspace_id = b.workspace_id
              AND m.user_id = $3
              AND m.deleted_at IS NULL
              AND u.organization_id = w.organization_id
         ) AS member,
         (
           SELECT i.role
             FROM sheet_invites i
             JOIN core_users u ON u.id = $3 AND u.deleted_at IS NULL
            WHERE i.book_id = b.id
              AND (i.user_id = u.id OR lower(i.email) = lower(u.email))
            ORDER BY CASE i.role WHEN 'EDIT' THEN 0 ELSE 1 END
            LIMIT 1
         ) AS role
         FROM sheet_books b
        WHERE b.id = $1 AND b.workspace_id = $2 AND b.deleted_at IS NULL`,
      [bookId, workspaceId, userId],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.role === 'VIEW') return 'VIEW';
    if (row.member || row.role === 'EDIT') return 'EDIT';
    return null;
  }

  async listInvites(sql: SqlExecutor, bookId: string) {
    return sql.query<{
      id: string;
      email: string;
      userId: string | null;
      role: string;
      status: string;
      createdAt: string;
      user: { name: string | null } | null;
    }>(
      `SELECT i.id, i.email, i.user_id AS "userId", i.role, i.status, i.created_at AS "createdAt",
              CASE WHEN u.id IS NULL THEN NULL ELSE json_build_object(
                'name', NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '')
              ) END AS "user"
         FROM sheet_invites i
         LEFT JOIN core_users u ON u.id = i.user_id
        WHERE i.book_id = $1
        ORDER BY i.created_at DESC`,
      [bookId],
    );
  }

  async insertInvite(
    sql: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      bookId: string;
      email: string;
      userId: string | null;
      role: string;
      status: string;
      invitedBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_invites (id, workspace_id, book_id, email, user_id, role, status, invited_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (book_id, email)
       DO UPDATE SET user_id = EXCLUDED.user_id, role = EXCLUDED.role, status = EXCLUDED.status`,
      [row.id, row.workspaceId, row.bookId, row.email, row.userId, row.role, row.status, row.invitedBy],
    );
  }

  async deleteInvite(sql: SqlExecutor, bookId: string, inviteId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `DELETE FROM sheet_invites WHERE book_id = $1 AND id = $2 RETURNING id`,
      [bookId, inviteId],
    );
    return rows.length > 0;
  }

  async listPresence(sql: SqlExecutor, bookId: string) {
    return sql.query<{
      userId: string;
      color: string;
      sheetId: string | null;
      cell: string | null;
      editing: boolean;
      lastSeenAt: string;
      name: string | null;
    }>(
      `SELECT p.user_id AS "userId", p.color, p.sheet_id AS "sheetId", p.cell, p.editing,
              p.last_seen_at AS "lastSeenAt",
              NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS name
         FROM sheet_presence p
         JOIN core_users u ON u.id = p.user_id
        WHERE p.book_id = $1 AND p.last_seen_at >= now() - interval '2 minutes'`,
      [bookId],
    );
  }

  async upsertPresence(
    sql: SqlExecutor,
    row: {
      id: string;
      bookId: string;
      userId: string;
      color?: string;
      sheetId?: string | null;
      cell?: string | null;
      editing?: boolean;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_presence (id, book_id, user_id, color, sheet_id, cell, editing)
       VALUES ($1,$2,$3,COALESCE($4, '#1a73e8'), $5, $6, COALESCE($7, false))
       ON CONFLICT (book_id, user_id) DO UPDATE SET
         last_seen_at = now(),
         color = COALESCE($4, sheet_presence.color),
         sheet_id = CASE WHEN $8 THEN $5 ELSE sheet_presence.sheet_id END,
         cell = CASE WHEN $9 THEN $6 ELSE sheet_presence.cell END,
         editing = CASE WHEN $10 THEN COALESCE($7, false) ELSE sheet_presence.editing END`,
      [
        row.id,
        row.bookId,
        row.userId,
        row.color ?? null,
        row.sheetId ?? null,
        row.cell ?? null,
        row.editing ?? false,
        row.sheetId !== undefined,
        row.cell !== undefined,
        row.editing !== undefined,
      ],
    );
  }

  async openSession(sql: SqlExecutor, bookId: string) {
    const rows = await sql.query<{
      id: string;
      startedBy: string;
      startedAt: string;
      starterName: string | null;
    }>(
      `SELECT s.id, s.started_by AS "startedBy", s.started_at AS "startedAt",
              NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS "starterName"
         FROM sheet_sessions s
         JOIN core_users u ON u.id = s.started_by
        WHERE s.book_id = $1 AND s.ended_at IS NULL
        ORDER BY s.started_at DESC
        LIMIT 1`,
      [bookId],
    );
    return rows[0] ?? null;
  }

  async insertSession(
    sql: SqlExecutor,
    row: { id: string; workspaceId: string; bookId: string; startedBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_sessions (id, workspace_id, book_id, started_by)
       VALUES ($1,$2,$3,$4)`,
      [row.id, row.workspaceId, row.bookId, row.startedBy],
    );
  }

  async endSession(sql: SqlExecutor, bookId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE sheet_sessions SET ended_at = now() WHERE book_id = $1 AND ended_at IS NULL RETURNING id`,
      [bookId],
    );
    return rows.length > 0;
  }

  async listShareLinks(sql: SqlExecutor, bookId: string) {
    return sql.query<{ id: string; token: string; role: string; createdAt: string }>(
      `SELECT id, token, role, created_at AS "createdAt"
         FROM sheet_share_links
        WHERE book_id = $1 AND revoked_at IS NULL
        ORDER BY created_at DESC`,
      [bookId],
    );
  }

  async insertShareLink(
    sql: SqlExecutor,
    row: { id: string; workspaceId: string; bookId: string; token: string; role: string; createdBy: string },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO sheet_share_links (id, workspace_id, book_id, token, role, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.id, row.workspaceId, row.bookId, row.token, row.role, row.createdBy],
    );
  }

  async revokeShareLink(sql: SqlExecutor, bookId: string, linkId: string): Promise<boolean> {
    const rows = await sql.query<{ id: string }>(
      `UPDATE sheet_share_links SET revoked_at = now()
        WHERE book_id = $1 AND id = $2 AND revoked_at IS NULL
        RETURNING id`,
      [bookId, linkId],
    );
    return rows.length > 0;
  }

  async findShareLink(sql: SqlExecutor, token: string) {
    const rows = await sql.query<{
      id: string;
      workspaceId: string;
      bookId: string;
      role: 'VIEW' | 'EDIT';
    }>(
      `SELECT id, workspace_id AS "workspaceId", book_id AS "bookId", role
         FROM sheet_share_links
        WHERE token = $1 AND revoked_at IS NULL`,
      [token],
    );
    return rows[0] ?? null;
  }

  async openVideo(sql: SqlExecutor, bookId: string) {
    const rows = await sql.query<{ id: string; roomName: string; startedAt: string }>(
      `SELECT id, room_name AS "roomName", started_at AS "startedAt"
         FROM sheet_video_sessions
        WHERE book_id = $1 AND ended_at IS NULL
        ORDER BY started_at DESC
        LIMIT 1`,
      [bookId],
    );
    return rows[0] ?? null;
  }

  async insertVideo(sql: SqlExecutor, row: { id: string; bookId: string; roomName: string; startedBy: string }) {
    const rows = await sql.query<{ id: string; roomName: string; startedAt: string }>(
      `INSERT INTO sheet_video_sessions (id, book_id, room_name, started_by)
       VALUES ($1,$2,$3,$4)
       RETURNING id, room_name AS "roomName", started_at AS "startedAt"`,
      [row.id, row.bookId, row.roomName, row.startedBy],
    );
    return rows[0] ?? null;
  }

  async endVideo(sql: SqlExecutor, bookId: string) {
    await sql.query(
      `UPDATE sheet_video_sessions
          SET ended_at = now()
        WHERE book_id = $1 AND ended_at IS NULL`,
      [bookId],
    );
  }
}
