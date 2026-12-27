import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { ProjectRecord } from '../persistence/project.record.js';
import { WhiteboardFacilitationRecord } from '../persistence/whiteboard-facilitation.record.js';
import { WhiteboardRecord } from '../persistence/whiteboard.record.js';
import { WhiteboardVideoSessionRecord } from '../persistence/whiteboard-video-session.record.js';
import { WorkspaceRecord } from '../persistence/workspace.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type Row = Record<string, unknown>;

function userJson(alias: string, withEmail = false): string {
  return `json_build_object(
    'id', ${alias}.id,
    'name', NULLIF(btrim(concat_ws(' ', ${alias}.first_name, ${alias}.last_name)), ''),
    'image', NULL
    ${withEmail ? `, 'email', ${alias}.email` : ''}
  )`;
}

const BOARD_FROM = `
  FROM whiteboards b
  LEFT JOIN prj_projects p ON p.id = b.project_id AND p.deleted_at IS NULL
  JOIN core_users u ON u.id = b.created_by_id
`;

const BOARD_LIST = `
  b.id,
  b.title,
  b.kind,
  b.slug,
  b.description,
  b.project_id AS "projectId",
  b.created_at AS "createdAt",
  b.updated_at AS "updatedAt",
  b.created_by_id AS "createdById",
  CASE WHEN p.id IS NULL THEN NULL ELSE json_build_object(
    'id', p.id, 'name', p.name, 'slug', p.code, 'color', p.color
  ) END AS project,
  ${userJson('u')} AS "createdBy"
`;

const BOARD_DETAIL = `
  ${BOARD_LIST},
  b.presentation_mode AS "presentationMode",
  b.document,
  b.workspace_id AS "workspaceId",
  b.organization_id AS "organizationId"
`;

export class WhiteboardRepository {
  async organizationId(tx: SqlExecutor, workspaceId: string): Promise<string | null> {
    // const rows = await tx.query<{ organizationId: string | null }>(
    //   `SELECT organization_id AS "organizationId"
    //      FROM core_workspaces
    //     WHERE id = $1 AND deleted_at IS NULL`,
    //   [workspaceId],
    // );
    const row = await orm().findOne(WorkspaceRecord, {
      where: { id: workspaceId, deletedAt: IsNull() },
    });
    return row?.organizationId ?? null;
  }

  async displayName(tx: SqlExecutor, userId: string): Promise<string | null> {
    const rows = await tx.query<{ name: string | null }>(
      `SELECT NULLIF(btrim(concat_ws(' ', first_name, last_name)), '') AS name
         FROM core_users WHERE id = $1 AND deleted_at IS NULL`,
      [userId],
    );
    return rows[0]?.name ?? null;
  }

  async projectInWorkspace(tx: SqlExecutor, workspaceId: string, projectId: string): Promise<boolean> {
    // const rows = await tx.query<{ id: string }>(
    //   `SELECT id FROM prj_projects
    //     WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    //   [projectId, workspaceId],
    // );
    return orm().exists(ProjectRecord, {
      where: { id: projectId, workspaceId, deletedAt: IsNull() },
    });
  }

  async slugTaken(tx: SqlExecutor, workspaceId: string, slug: string): Promise<boolean> {
    // const rows = await tx.query<{ id: string }>(
    //   `SELECT id FROM whiteboards WHERE workspace_id = $1 AND slug = $2`,
    //   [workspaceId, slug],
    // );
    return orm().exists(WhiteboardRecord, { where: { workspaceId, slug } });
  }

  async listBoards(
    tx: SqlExecutor,
    workspaceId: string,
    scope: string,
    userId: string,
    projectId: string | null,
    kind: string | null,
  ): Promise<Row[]> {
    const params: unknown[] = [workspaceId];
    let where = `b.workspace_id = $1`;
    if (kind) {
      params.push(kind);
      where += ` AND b.kind = $${params.length}`;
    }
    if (projectId === 'none' || projectId === 'unassigned') {
      where += ` AND b.project_id IS NULL`;
    } else if (projectId) {
      params.push(projectId);
      where += ` AND b.project_id = $${params.length}`;
    }
    if (scope === 'shared') {
      params.push(userId);
      where += ` AND b.created_by_id <> $${params.length}`;
    }
    return tx.query<Row>(
      `SELECT ${BOARD_LIST} ${BOARD_FROM} WHERE ${where} ORDER BY b.updated_at DESC`,
      params,
    );
  }

  async listBoardsPage(
    tx: SqlExecutor,
    workspaceId: string,
    scope: string,
    userId: string,
    projectId: string | null,
    kind: string | null,
    query: { page?: number; pageSize?: number; q?: string | null },
  ): Promise<{ items: Row[]; total: number; page: number; pageSize: number; totalPages: number }> {
    const params: unknown[] = [workspaceId];
    let where = `b.workspace_id = $1`;
    if (kind) {
      params.push(kind);
      where += ` AND b.kind = $${params.length}`;
    }
    if (projectId === 'none' || projectId === 'unassigned') {
      where += ` AND b.project_id IS NULL`;
    } else if (projectId) {
      params.push(projectId);
      where += ` AND b.project_id = $${params.length}`;
    }
    if (scope === 'shared') {
      params.push(userId);
      where += ` AND b.created_by_id <> $${params.length}`;
    }
    const q = query.q?.trim();
    if (q) {
      params.push(`%${q}%`);
      where += ` AND (b.title ILIKE $${params.length} OR coalesce(b.description, '') ILIKE $${params.length} OR coalesce(p.name, '') ILIKE $${params.length})`;
    }
    const counted = await tx.query<{ n: number }>(`SELECT count(*)::int AS n ${BOARD_FROM} WHERE ${where}`, params);
    const matched = counted[0]?.n ?? 0;
    const recentWindow = scope === 'recent' && !q;
    const total = recentWindow ? Math.min(matched, 80) : matched;
    if (query.page === undefined) {
      const limitSql = recentWindow ? ' LIMIT 80' : '';
      const items = await tx.query<Row>(
        `SELECT ${BOARD_LIST} ${BOARD_FROM} WHERE ${where} ORDER BY b.updated_at DESC${limitSql}`,
        params,
      );
      return { items, total: items.length, page: 1, pageSize: Math.max(items.length, 1), totalPages: 1 };
    }
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 25;
    const page = query.page > 0 ? query.page : 1;
    const offset = (page - 1) * pageSize;
    const limit = recentWindow ? Math.max(0, Math.min(pageSize, 80 - offset)) : pageSize;
    const items =
      limit === 0
        ? []
        : await tx.query<Row>(
            `SELECT ${BOARD_LIST} ${BOARD_FROM} WHERE ${where} ORDER BY b.updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset],
          );
    return {
      items,
      total,
      page,
      pageSize,
      totalPages: total === 0 ? 1 : Math.ceil(total / pageSize),
    };
  }

  async findBoard(tx: SqlExecutor, workspaceId: string, boardId: string): Promise<Row | null> {
    const rows = await tx.query<Row>(
      `SELECT ${BOARD_DETAIL} ${BOARD_FROM} WHERE b.workspace_id = $1 AND b.id = $2`,
      [workspaceId, boardId],
    );
    return rows[0] ?? null;
  }

  async insertBoard(
    tx: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      organizationId: string;
      projectId: string | null;
      title: string;
      slug: string;
      description: string | null;
      document: unknown;
      createdById: string;
      kind: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboards (
         id, workspace_id, organization_id, project_id, title, slug, description, document, created_by_id, kind
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)`,
      [
        row.id,
        row.workspaceId,
        row.organizationId,
        row.projectId,
        row.title,
        row.slug,
        row.description,
        JSON.stringify(row.document ?? {}),
        row.createdById,
        row.kind,
      ],
    );
  }

  async updateBoard(
    tx: SqlExecutor,
    workspaceId: string,
    boardId: string,
    patch: {
      title?: string;
      description?: string | null;
      projectId?: string | null;
      document?: unknown;
      presentationMode?: boolean;
    },
  ): Promise<void> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      sets.push(sql.replace('?', `$${params.length}`));
    };
    if (patch.title !== undefined) add('title = ?', patch.title);
    if (patch.description !== undefined) add('description = ?', patch.description);
    if (patch.projectId !== undefined) add('project_id = ?', patch.projectId);
    if (patch.presentationMode !== undefined) add('presentation_mode = ?', patch.presentationMode);
    if (patch.document !== undefined) add('document = ?::jsonb', JSON.stringify(patch.document));
    params.push(workspaceId, boardId);
    await tx.query(
      `UPDATE whiteboards SET ${sets.join(', ')}
        WHERE workspace_id = $${params.length - 1} AND id = $${params.length}`,
      params,
    );
  }

  async deleteBoard(tx: SqlExecutor, workspaceId: string, boardId: string): Promise<void> {
    await tx.query(`DELETE FROM whiteboards WHERE workspace_id = $1 AND id = $2`, [workspaceId, boardId]);
  }

  async listComments(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT c.id, c.body, c.anchor, c.parent_id AS "parentId", c.resolved_at AS "resolvedAt",
              c.created_at AS "createdAt", c.updated_at AS "updatedAt", c.user_id AS "userId",
              ${userJson('u', true)} AS "user"
         FROM whiteboard_comments c
         JOIN core_users u ON u.id = c.user_id
        WHERE c.whiteboard_id = $1
        ORDER BY c.created_at ASC`,
      [boardId],
    );
  }

  async insertComment(
    tx: SqlExecutor,
    row: { id: string; boardId: string; userId: string; body: string; parentId: string | null; anchor: unknown },
  ): Promise<Row | null> {
    await tx.query(
      `INSERT INTO whiteboard_comments (id, whiteboard_id, user_id, body, parent_id, anchor)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [row.id, row.boardId, row.userId, row.body, row.parentId, JSON.stringify(row.anchor ?? {})],
    );
    const rows = await this.listComments(tx, row.boardId);
    return rows.find((item) => item.id === row.id) ?? null;
  }

  async updateComment(
    tx: SqlExecutor,
    boardId: string,
    commentId: string,
    patch: { body?: string; resolvedAt?: string | null },
  ): Promise<Row | null> {
    const sets = ['updated_at = now()'];
    const params: unknown[] = [];
    if (patch.body !== undefined) {
      params.push(patch.body);
      sets.push(`body = $${params.length}`);
    }
    if (patch.resolvedAt !== undefined) {
      params.push(patch.resolvedAt);
      sets.push(`resolved_at = $${params.length}`);
    }
    params.push(boardId, commentId);
    await tx.query(
      `UPDATE whiteboard_comments SET ${sets.join(', ')}
        WHERE whiteboard_id = $${params.length - 1} AND id = $${params.length}`,
      params,
    );
    const rows = await this.listComments(tx, boardId);
    return rows.find((item) => item.id === commentId) ?? null;
  }

  async deleteComment(tx: SqlExecutor, boardId: string, commentId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM whiteboard_comments WHERE whiteboard_id = $1 AND id = $2 RETURNING id`,
      [boardId, commentId],
    );
    return rows.length > 0;
  }

  async listPresence(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT pr.id, pr.color, pr.cursor, pr.viewport, pr.last_seen_at AS "lastSeenAt",
              pr.user_id AS "userId", ${userJson('u')} AS "user"
         FROM whiteboard_presence pr
         JOIN core_users u ON u.id = pr.user_id
        WHERE pr.whiteboard_id = $1 AND pr.last_seen_at >= now() - interval '2 minutes'`,
      [boardId],
    );
  }

  async upsertPresence(
    tx: SqlExecutor,
    row: { id: string; boardId: string; userId: string; color?: string; cursor?: unknown; viewport?: unknown },
  ): Promise<Row | null> {
    await tx.query(
      `INSERT INTO whiteboard_presence (id, whiteboard_id, user_id, color, cursor, viewport)
       VALUES ($1,$2,$3,COALESCE($4, '#6366f1'), $5::jsonb, $6::jsonb)
       ON CONFLICT (whiteboard_id, user_id) DO UPDATE SET
         last_seen_at = now(),
         color = COALESCE($4, whiteboard_presence.color),
         cursor = CASE WHEN $7 THEN $5::jsonb ELSE whiteboard_presence.cursor END,
         viewport = CASE WHEN $8 THEN $6::jsonb ELSE whiteboard_presence.viewport END`,
      [
        row.id,
        row.boardId,
        row.userId,
        row.color ?? null,
        row.cursor === undefined ? null : JSON.stringify(row.cursor),
        row.viewport === undefined ? null : JSON.stringify(row.viewport),
        row.cursor !== undefined,
        row.viewport !== undefined,
      ],
    );
    const rows = await this.listPresence(tx, row.boardId);
    return rows.find((item) => item.userId === row.userId) ?? null;
  }

  async listRevisions(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT r.id, r.label, r.document, r.created_at AS "createdAt",
              ${userJson('u')} AS "createdBy"
         FROM whiteboard_revisions r
         JOIN core_users u ON u.id = r.created_by_id
        WHERE r.whiteboard_id = $1
        ORDER BY r.created_at DESC
        LIMIT 100`,
      [boardId],
    );
  }

  async insertRevision(
    tx: SqlExecutor,
    row: { id: string; boardId: string; label: string | null; document: unknown; userId: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_revisions (id, whiteboard_id, label, document, created_by_id)
       VALUES ($1,$2,$3,$4::jsonb,$5)`,
      [row.id, row.boardId, row.label, JSON.stringify(row.document), row.userId],
    );
  }

  async listAssumptions(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT a.id, a.title, a.detail, a.confidence, a.status,
              a.linked_node_ids AS "linkedNodeIds",
              a.created_at AS "createdAt", a.updated_at AS "updatedAt",
              ${userJson('u')} AS owner
         FROM whiteboard_assumptions a
         JOIN core_users u ON u.id = a.owner_user_id
        WHERE a.whiteboard_id = $1
        ORDER BY a.updated_at DESC`,
      [boardId],
    );
  }

  async insertAssumption(
    tx: SqlExecutor,
    row: {
      id: string;
      boardId: string;
      title: string;
      detail: string | null;
      confidence: string;
      status: string;
      ownerUserId: string;
      linkedNodeIds: unknown;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_assumptions (
         id, whiteboard_id, title, detail, confidence, status, owner_user_id, linked_node_ids
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [
        row.id,
        row.boardId,
        row.title,
        row.detail,
        row.confidence,
        row.status,
        row.ownerUserId,
        row.linkedNodeIds == null ? null : JSON.stringify(row.linkedNodeIds),
      ],
    );
  }

  async updateAssumption(
    tx: SqlExecutor,
    boardId: string,
    assumptionId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const map: Record<string, string> = {
      title: 'title',
      detail: 'detail',
      confidence: 'confidence',
      status: 'status',
      linkedNodeIds: 'linked_node_ids',
    };
    const sets = ['updated_at = now()'];
    const params: unknown[] = [];
    for (const [key, column] of Object.entries(map)) {
      if (patch[key] === undefined) continue;
      params.push(key === 'linkedNodeIds' ? JSON.stringify(patch[key]) : patch[key]);
      sets.push(key === 'linkedNodeIds' ? `${column} = $${params.length}::jsonb` : `${column} = $${params.length}`);
    }
    params.push(boardId, assumptionId);
    const rows = await tx.query<{ id: string }>(
      `UPDATE whiteboard_assumptions SET ${sets.join(', ')}
        WHERE whiteboard_id = $${params.length - 1} AND id = $${params.length}
        RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async deleteAssumption(tx: SqlExecutor, boardId: string, assumptionId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM whiteboard_assumptions WHERE whiteboard_id = $1 AND id = $2 RETURNING id`,
      [boardId, assumptionId],
    );
    return rows.length > 0;
  }

  async listFacilitation(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT f.id, f.type, f.title, f.config, f.is_closed AS "isClosed",
              f.created_at AS "createdAt", f.updated_at AS "updatedAt",
              ${userJson('u')} AS "createdBy",
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', v.id, 'voterKey', v.voter_key, 'payload', v.payload, 'createdAt', v.created_at
                ) ORDER BY v.created_at)
                  FROM whiteboard_facilitation_votes v WHERE v.facilitation_id = f.id
              ), '[]'::json) AS votes
         FROM whiteboard_facilitation f
         JOIN core_users u ON u.id = f.created_by_id
        WHERE f.whiteboard_id = $1
        ORDER BY f.created_at DESC`,
      [boardId],
    );
  }

  async insertFacilitation(
    tx: SqlExecutor,
    row: { id: string; boardId: string; type: string; title: string | null; config: unknown; userId: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_facilitation (id, whiteboard_id, type, title, config, created_by_id)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
      [row.id, row.boardId, row.type, row.title, JSON.stringify(row.config ?? {}), row.userId],
    );
  }

  async findFacilitation(tx: SqlExecutor, boardId: string, facilitationId: string): Promise<Row | null> {
    // const rows = await tx.query<Row>(
    //   `SELECT id, is_closed AS "isClosed" FROM whiteboard_facilitation
    //     WHERE whiteboard_id = $1 AND id = $2`,
    //   [boardId, facilitationId],
    // );
    const row = await orm().findOne(WhiteboardFacilitationRecord, {
      where: { whiteboardId: boardId, id: facilitationId },
    });
    if (row === null) return null;
    return { id: row.id, isClosed: row.isClosed };
  }

  async updateFacilitation(
    tx: SqlExecutor,
    boardId: string,
    facilitationId: string,
    patch: { title?: string | null; config?: unknown; isClosed?: boolean },
  ): Promise<boolean> {
    const sets = ['updated_at = now()'];
    const params: unknown[] = [];
    if (patch.title !== undefined) {
      params.push(patch.title);
      sets.push(`title = $${params.length}`);
    }
    if (patch.config !== undefined) {
      params.push(JSON.stringify(patch.config));
      sets.push(`config = $${params.length}::jsonb`);
    }
    if (patch.isClosed !== undefined) {
      params.push(patch.isClosed);
      sets.push(`is_closed = $${params.length}`);
    }
    params.push(boardId, facilitationId);
    const rows = await tx.query<{ id: string }>(
      `UPDATE whiteboard_facilitation SET ${sets.join(', ')}
        WHERE whiteboard_id = $${params.length - 1} AND id = $${params.length} RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async upsertVote(
    tx: SqlExecutor,
    row: { id: string; facilitationId: string; voterKey: string; payload: unknown },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_facilitation_votes (id, facilitation_id, voter_key, payload)
       VALUES ($1,$2,$3,$4::jsonb)
       ON CONFLICT (facilitation_id, voter_key) DO UPDATE SET payload = EXCLUDED.payload`,
      [row.id, row.facilitationId, row.voterKey, JSON.stringify(row.payload ?? {})],
    );
  }

  async listShareLinks(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT s.id, s.role, s.label, s.expires_at AS "expiresAt", s.created_at AS "createdAt",
              s.last_used_at AS "lastUsedAt", ${userJson('u')} AS "createdBy"
         FROM whiteboard_share_links s
         JOIN core_users u ON u.id = s.created_by_id
        WHERE s.whiteboard_id = $1
        ORDER BY s.created_at DESC`,
      [boardId],
    );
  }

  async insertShareLink(
    tx: SqlExecutor,
    row: {
      id: string;
      boardId: string;
      tokenHash: string;
      role: string;
      label: string | null;
      expiresAt: string | null;
      userId: string;
    },
  ): Promise<Row | null> {
    const rows = await tx.query<Row>(
      `INSERT INTO whiteboard_share_links (id, whiteboard_id, token_hash, role, label, expires_at, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, role, label, expires_at AS "expiresAt", created_at AS "createdAt"`,
      [row.id, row.boardId, row.tokenHash, row.role, row.label, row.expiresAt, row.userId],
    );
    return rows[0] ?? null;
  }

  async deleteShareLink(tx: SqlExecutor, boardId: string, linkId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM whiteboard_share_links WHERE whiteboard_id = $1 AND id = $2 RETURNING id`,
      [boardId, linkId],
    );
    return rows.length > 0;
  }

  async findShare(tx: SqlExecutor, tokenHash: string): Promise<Row | null> {
    const rows = await tx.query<Row>(
      `SELECT s.id, s.role, s.expires_at AS "expiresAt", s.whiteboard_id AS "whiteboardId",
              b.id AS "boardId", b.title, b.kind, b.description, b.document,
              b.presentation_mode AS "presentationMode", b.updated_at AS "updatedAt",
              b.workspace_id AS "workspaceId",
              w.name AS "workspaceName",
              ${userJson('u')} AS "createdBy"
         FROM whiteboard_share_links s
         JOIN whiteboards b ON b.id = s.whiteboard_id
         JOIN core_workspaces w ON w.id = b.workspace_id
         JOIN core_users u ON u.id = b.created_by_id
        WHERE s.token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  }

  async touchShare(tx: SqlExecutor, linkId: string): Promise<void> {
    await tx.query(`UPDATE whiteboard_share_links SET last_used_at = now() WHERE id = $1`, [linkId]);
  }

  async insertVideo(
    tx: SqlExecutor,
    row: { id: string; boardId: string; roomName: string; userId: string },
  ): Promise<Row | null> {
    const rows = await tx.query<Row>(
      `INSERT INTO whiteboard_video_sessions (id, whiteboard_id, room_name, started_by_id)
       VALUES ($1,$2,$3,$4)
       RETURNING id, provider, room_name AS "roomName", started_at AS "startedAt"`,
      [row.id, row.boardId, row.roomName, row.userId],
    );
    return rows[0] ?? null;
  }

  async openVideo(tx: SqlExecutor, boardId: string): Promise<Row | null> {
    // const rows = await tx.query<Row>(
    //   `SELECT id, provider, room_name AS "roomName", started_at AS "startedAt"
    //      FROM whiteboard_video_sessions
    //     WHERE whiteboard_id = $1 AND ended_at IS NULL
    //     ORDER BY started_at DESC LIMIT 1`,
    //   [boardId],
    // );
    const row = await orm().findOne(WhiteboardVideoSessionRecord, {
      where: { whiteboardId: boardId, endedAt: IsNull() },
      order: { startedAt: 'DESC' },
    });
    if (row === null) return null;
    return {
      id: row.id,
      provider: row.provider,
      roomName: row.roomName,
      startedAt: row.startedAt,
    };
  }

  async listExports(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT e.id, e.format, e.byte_size AS "byteSize", e.note, e.created_at AS "createdAt",
              ${userJson('u')} AS "createdBy"
         FROM whiteboard_export_artifacts e
         JOIN core_users u ON u.id = e.created_by_id
        WHERE e.whiteboard_id = $1
        ORDER BY e.created_at DESC LIMIT 80`,
      [boardId],
    );
  }

  async insertExport(
    tx: SqlExecutor,
    row: { id: string; boardId: string; format: string; byteSize: number | null; note: string | null; userId: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_export_artifacts (id, whiteboard_id, format, byte_size, note, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.id, row.boardId, row.format, row.byteSize, row.note, row.userId],
    );
  }

  async listDiagramSources(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT d.id, d.kind, d.title, d.source, d.syntax_ok AS "syntaxOk", d.last_error AS "lastError",
              d.linked_node_ids AS "linkedNodeIds", d.created_at AS "createdAt", d.updated_at AS "updatedAt",
              ${userJson('u')} AS "createdBy"
         FROM whiteboard_diagram_sources d
         JOIN core_users u ON u.id = d.created_by_id
        WHERE d.whiteboard_id = $1
        ORDER BY d.updated_at DESC`,
      [boardId],
    );
  }

  async insertDiagramSource(tx: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_diagram_sources (
         id, whiteboard_id, kind, title, source, syntax_ok, last_error, linked_node_ids, created_by_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
      [
        row.id,
        row.boardId,
        row.kind,
        row.title ?? null,
        row.source,
        row.syntaxOk === true,
        row.lastError ?? null,
        row.linkedNodeIds == null ? null : JSON.stringify(row.linkedNodeIds),
        row.userId,
      ],
    );
  }

  async updateDiagramSource(tx: SqlExecutor, boardId: string, sourceId: string, patch: Record<string, unknown>): Promise<boolean> {
    const sets = ['updated_at = now()'];
    const params: unknown[] = [];
    const fields: Array<[string, string, boolean]> = [
      ['title', 'title', false],
      ['source', 'source', false],
      ['syntaxOk', 'syntax_ok', false],
      ['lastError', 'last_error', false],
      ['linkedNodeIds', 'linked_node_ids', true],
    ];
    for (const [key, column, json] of fields) {
      if (patch[key] === undefined) continue;
      params.push(json ? JSON.stringify(patch[key]) : patch[key]);
      sets.push(`${column} = $${params.length}${json ? '::jsonb' : ''}`);
    }
    params.push(boardId, sourceId);
    const rows = await tx.query<{ id: string }>(
      `UPDATE whiteboard_diagram_sources SET ${sets.join(', ')}
        WHERE whiteboard_id = $${params.length - 1} AND id = $${params.length} RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async deleteDiagramSource(tx: SqlExecutor, boardId: string, sourceId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM whiteboard_diagram_sources WHERE whiteboard_id = $1 AND id = $2 RETURNING id`,
      [boardId, sourceId],
    );
    return rows.length > 0;
  }

  async listImports(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT j.id, j.format, j.status, j.payload, j.result, j.error,
              j.created_at AS "createdAt", j.updated_at AS "updatedAt",
              ${userJson('u')} AS "createdBy"
         FROM whiteboard_import_jobs j
         JOIN core_users u ON u.id = j.created_by_id
        WHERE j.whiteboard_id = $1
        ORDER BY j.created_at DESC LIMIT 50`,
      [boardId],
    );
  }

  async insertImport(
    tx: SqlExecutor,
    row: { id: string; boardId: string; format: string; payload: unknown; userId: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_import_jobs (id, whiteboard_id, format, status, payload, created_by_id)
       VALUES ($1,$2,$3,'DONE',$4::jsonb,$5)`,
      [row.id, row.boardId, row.format, row.payload == null ? null : JSON.stringify(row.payload), row.userId],
    );
  }

  async listTemplates(tx: SqlExecutor, organizationId: string, workspaceId: string, category: string | null): Promise<Row[]> {
    const params: unknown[] = [organizationId, workspaceId];
    let categorySql = '';
    if (category) {
      params.push(category);
      categorySql = ` AND category = $3`;
    }
    return tx.query<Row>(
      `SELECT id, title, slug, category, description, is_featured AS "isFeatured",
              sort_order AS "sortOrder", thumbnail_data_url AS "thumbnailDataUrl",
              workspace_id AS "workspaceId", document, created_at AS "createdAt"
         FROM whiteboard_templates
        WHERE organization_id = $1
          AND (workspace_id IS NULL OR workspace_id = $2)
          ${categorySql}
        ORDER BY is_featured DESC, sort_order ASC, title ASC`,
      params,
    );
  }

  async findTemplate(
    tx: SqlExecutor,
    organizationId: string,
    workspaceId: string,
    lookup: { id?: string; slug?: string },
  ): Promise<Row | null> {
    const params: unknown[] = [organizationId, workspaceId];
    let match = '';
    if (lookup.id) {
      params.push(lookup.id);
      match = `id = $${params.length}`;
    } else if (lookup.slug) {
      params.push(lookup.slug);
      match = `slug = $${params.length}`;
    } else {
      return null;
    }
    const rows = await tx.query<Row>(
      `SELECT id, title, slug, document
         FROM whiteboard_templates
        WHERE organization_id = $1
          AND (workspace_id IS NULL OR workspace_id = $2)
          AND ${match}
        LIMIT 1`,
      params,
    );
    return rows[0] ?? null;
  }

  async ensureBuiltinTemplates(tx: SqlExecutor, organizationId: string, document: unknown): Promise<void> {
    const builtins = [
      ['blank-canvas', 'Blank canvas', 'general', 'Starter scene with layers and a clear canvas.', true, 0],
      ['sprint-retro', 'Sprint retrospective', 'agile', 'Frames for what went well, what to change, and actions.', true, 1],
      ['tech-arch-mermaid', 'Technical architecture', 'diagram', 'Starting scene for architecture and diagram-as-code.', false, 2],
    ] as const;
    for (const [slug, title, category, description, featured, sort] of builtins) {
      await tx.query(
        `INSERT INTO whiteboard_templates (
           organization_id, title, slug, category, description, document, is_featured, sort_order
         )
         SELECT $1, $2, $3, $4, $5, $6::jsonb, $7, $8
          WHERE NOT EXISTS (
            SELECT 1 FROM whiteboard_templates
             WHERE organization_id = $1 AND slug = $3 AND workspace_id IS NULL
          )`,
        [organizationId, title, slug, category, description, JSON.stringify(document), featured, sort],
      );
    }
  }

  async insertTemplate(tx: SqlExecutor, row: Record<string, unknown>): Promise<Row | null> {
    const rows = await tx.query<Row>(
      `INSERT INTO whiteboard_templates (
         id, organization_id, workspace_id, title, slug, category, description, document, is_featured, sort_order, thumbnail_data_url
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
       RETURNING id, title, slug, category, description, is_featured AS "isFeatured"`,
      [
        row.id,
        row.organizationId,
        row.workspaceId,
        row.title,
        row.slug,
        row.category,
        row.description ?? null,
        JSON.stringify(row.document),
        row.isFeatured === true,
        row.sortOrder ?? 0,
        row.thumbnailDataUrl ?? null,
      ],
    );
    return rows[0] ?? null;
  }

  async deleteTemplate(tx: SqlExecutor, organizationId: string, templateId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM whiteboard_templates WHERE organization_id = $1 AND id = $2 RETURNING id`,
      [organizationId, templateId],
    );
    return rows.length > 0;
  }

  async listIntegrations(tx: SqlExecutor, workspaceId: string, boardId: string | null): Promise<Row[]> {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (boardId) {
      params.push(boardId);
      extra = ` AND (whiteboard_id IS NULL OR whiteboard_id = $2)`;
    }
    return tx.query<Row>(
      `SELECT id, name, provider, target_url AS "targetUrl", events, enabled,
              whiteboard_id AS "whiteboardId", created_at AS "createdAt"
         FROM workspace_board_integrations
        WHERE workspace_id = $1 ${extra}
        ORDER BY created_at DESC`,
      params,
    );
  }

  async insertIntegration(tx: SqlExecutor, row: Record<string, unknown>): Promise<Row | null> {
    const rows = await tx.query<Row>(
      `INSERT INTO workspace_board_integrations (
         id, workspace_id, whiteboard_id, provider, name, target_url, events, enabled
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, name, provider, target_url AS "targetUrl", events, enabled, whiteboard_id AS "whiteboardId"`,
      [
        row.id,
        row.workspaceId,
        row.whiteboardId ?? null,
        row.provider ?? 'GENERIC_JSON',
        row.name,
        row.targetUrl,
        row.events ?? [],
        row.enabled !== false,
      ],
    );
    return rows[0] ?? null;
  }

  async updateIntegration(tx: SqlExecutor, workspaceId: string, integrationId: string, patch: Record<string, unknown>): Promise<boolean> {
    const sets = ['updated_at = now()'];
    const params: unknown[] = [];
    const fields: Array<[string, string]> = [
      ['name', 'name'],
      ['targetUrl', 'target_url'],
      ['provider', 'provider'],
      ['enabled', 'enabled'],
      ['whiteboardId', 'whiteboard_id'],
      ['events', 'events'],
    ];
    for (const [key, column] of fields) {
      if (patch[key] === undefined) continue;
      params.push(patch[key]);
      sets.push(`${column} = $${params.length}`);
    }
    params.push(workspaceId, integrationId);
    const rows = await tx.query<{ id: string }>(
      `UPDATE workspace_board_integrations SET ${sets.join(', ')}
        WHERE workspace_id = $${params.length - 1} AND id = $${params.length} RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async deleteIntegration(tx: SqlExecutor, workspaceId: string, integrationId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM workspace_board_integrations WHERE workspace_id = $1 AND id = $2 RETURNING id`,
      [workspaceId, integrationId],
    );
    return rows.length > 0;
  }

  async listInvites(tx: SqlExecutor, boardId: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT i.id, i.email, i.user_id AS "userId", i.role, i.status, i.created_at AS "createdAt",
              ${userJson('u')} AS "user"
         FROM whiteboard_invites i
         LEFT JOIN core_users u ON u.id = i.user_id
        WHERE i.whiteboard_id = $1
        ORDER BY i.created_at DESC`,
      [boardId],
    );
  }

  async findUserByEmail(tx: SqlExecutor, email: string): Promise<{ id: string; email: string } | null> {
    const rows = await tx.query<{ id: string; email: string }>(
      `SELECT id, email FROM core_users WHERE lower(email) = lower($1) AND deleted_at IS NULL`,
      [email],
    );
    return rows[0] ?? null;
  }

  async insertInvite(
    tx: SqlExecutor,
    row: { id: string; boardId: string; email: string; userId: string | null; role: string; status: string; invitedById: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO whiteboard_invites (id, whiteboard_id, email, user_id, role, status, invited_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (whiteboard_id, email)
       DO UPDATE SET user_id = EXCLUDED.user_id, role = EXCLUDED.role, status = EXCLUDED.status`,
      [row.id, row.boardId, row.email, row.userId, row.role, row.status, row.invitedById],
    );
  }

  async deleteInvite(tx: SqlExecutor, boardId: string, inviteId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM whiteboard_invites WHERE whiteboard_id = $1 AND id = $2 RETURNING id`,
      [boardId, inviteId],
    );
    return rows.length > 0;
  }

  async collabRole(
    tx: SqlExecutor,
    userId: string,
    workspaceId: string,
    boardId: string,
  ): Promise<'VIEW' | 'EDIT' | 'PRESENT' | null> {
    const rows = await tx.query<{ role: 'VIEW' | 'EDIT' | 'PRESENT' | null; member: boolean }>(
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
             FROM whiteboard_invites i
             JOIN core_users u ON u.id = $3 AND u.deleted_at IS NULL
            WHERE i.whiteboard_id = b.id
              AND (i.user_id = u.id OR lower(i.email) = lower(u.email))
            ORDER BY CASE i.role WHEN 'PRESENT' THEN 0 WHEN 'EDIT' THEN 1 ELSE 2 END
            LIMIT 1
         ) AS role
         FROM whiteboards b
        WHERE b.id = $1 AND b.workspace_id = $2`,
      [boardId, workspaceId, userId],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.member) return 'PRESENT';
    return row.role;
  }

  async hooksForEvent(tx: SqlExecutor, workspaceId: string, boardId: string, event: string): Promise<Row[]> {
    return tx.query<Row>(
      `SELECT target_url AS "targetUrl", provider, events
         FROM workspace_board_integrations
        WHERE workspace_id = $1
          AND enabled = true
          AND (whiteboard_id IS NULL OR whiteboard_id = $2)
          AND ($3 = ANY(events) OR cardinality(events) = 0)`,
      [workspaceId, boardId, event],
    );
  }
}
