import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { defaultDocument, documentMatchesKind, isBoardKind, type BoardKind } from '../lib/board-documents.js';
import { AppError } from '../errors/app-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { WhiteboardRepository, type Row } from '../repositories/whiteboard.repository.js';
import type { Actor } from '../types/actor.js';

const DEFAULT_DOCUMENT = {
  engine: 'canvas-v1',
  document: {
    version: 1,
    viewport: { x: 0, y: 0, scale: 1 },
    nodes: [],
    meta: {},
    nodeMeta: {},
    layers: [{ id: 'layer-default', name: 'Layer 1', visible: true, order: 0 }],
  },
};

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 60);
  return slug.length > 0 ? slug : 'board';
}

function hashShareToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export class WhiteboardService {
  private readonly boards = new WhiteboardRepository();
  private readonly projects = new ProjectRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async list(
    actor: Actor,
    workspaceId: string,
    scope: string,
    projectId: string | null,
    kind: string | null,
    query: { page?: number; pageSize?: number; q?: string | null } = {},
  ): Promise<{ whiteboards: Row[]; total: number; page: number; pageSize: number; totalPages: number }> {
    if (kind && !isBoardKind(kind)) throw new AppError('VALIDATION_FAILED', 'Unknown board type', 400);
    const listed = await this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.boards.listBoardsPage(tx, workspaceId, scope, actor.userId, projectId, kind, query);
    });
    return { whiteboards: listed.items, total: listed.total, page: listed.page, pageSize: listed.pageSize, totalPages: listed.totalPages };
  }

  async create(
    actor: Actor,
    workspaceId: string,
    body: {
      title: string;
      description?: string | null;
      projectId?: string | null;
      templateId?: string;
      templateSlug?: string;
      kind?: BoardKind;
    },
  ): Promise<{ whiteboard: Row }> {
    const id = randomUUID();
    const kind: BoardKind = body.kind ?? 'diagram';
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const organizationId = await this.requireOrganization(tx, workspaceId);
      await this.boards.ensureBuiltinTemplates(tx, organizationId, DEFAULT_DOCUMENT);
      if (body.projectId) {
        const ok = await this.boards.projectInWorkspace(tx, workspaceId, body.projectId);
        if (!ok) throw new AppError('VALIDATION_FAILED', 'Project not in this workspace', 400);
      }
      let document: unknown = defaultDocument(kind, body.title.trim());
      if (kind === 'diagram' && (body.templateId || body.templateSlug)) {
        const template = await this.boards.findTemplate(tx, organizationId, workspaceId, {
          id: body.templateId,
          slug: body.templateSlug,
        });
        if (!template) throw new AppError('VALIDATION_FAILED', 'Template not found', 400);
        document = template.document;
      }
      let slug = slugify(body.title);
      let n = 0;
      while (await this.boards.slugTaken(tx, workspaceId, slug)) {
        n += 1;
        slug = `${slugify(body.title)}-${n}`;
      }
      await this.boards.insertBoard(tx, {
        id,
        workspaceId,
        organizationId,
        projectId: body.projectId ?? null,
        title: body.title.trim(),
        slug,
        description: body.description?.trim() || null,
        document,
        createdById: actor.userId,
        kind,
      });
    });
    return { whiteboard: await this.requireBoard(actor, workspaceId, id) };
  }

  async get(actor: Actor, workspaceId: string, boardId: string): Promise<{ whiteboard: Row }> {
    return { whiteboard: await this.requireBoard(actor, workspaceId, boardId) };
  }

  async update(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: {
      title?: string;
      description?: string | null;
      projectId?: string | null;
      document?: unknown;
      presentationMode?: boolean;
    },
  ): Promise<{ whiteboard: Row }> {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.boards.findBoard(tx, workspaceId, boardId);
      if (!existing) throw new NotFoundError('Whiteboard', boardId);
      if (body.document !== undefined) {
        const kind = isBoardKind(String(existing.kind)) ? (existing.kind as BoardKind) : 'diagram';
        if (!documentMatchesKind(kind, body.document)) {
          throw new AppError('VALIDATION_FAILED', 'Document does not match this board type', 400);
        }
      }
      if (body.projectId) {
        const ok = await this.boards.projectInWorkspace(tx, workspaceId, body.projectId);
        if (!ok) throw new AppError('VALIDATION_FAILED', 'Project not in this workspace', 400);
      }
      await this.boards.updateBoard(tx, workspaceId, boardId, {
        title: body.title?.trim(),
        description: body.description === undefined ? undefined : body.description?.trim() || null,
        projectId: body.projectId,
        document: body.document,
        presentationMode: body.presentationMode,
      });
    });
    if (body.document !== undefined) this.dispatch(workspaceId, boardId, 'board.updated', { updatedBy: actor.userId });
    return { whiteboard: await this.requireBoard(actor, workspaceId, boardId) };
  }

  async remove(actor: Actor, workspaceId: string, boardId: string): Promise<{ ok: true }> {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.boards.findBoard(tx, workspaceId, boardId))) throw new NotFoundError('Whiteboard', boardId);
      await this.boards.deleteBoard(tx, workspaceId, boardId);
    });
    return { ok: true };
  }

  async comments(actor: Actor, workspaceId: string, boardId: string) {
    const comments = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listComments(tx, boardId);
    });
    return { comments };
  }

  async addComment(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { body: string; parentId?: string | null; anchor?: Record<string, unknown> },
  ) {
    const id = randomUUID();
    const comment = await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.insertComment(tx, {
        id,
        boardId,
        userId: actor.userId,
        body: body.body.trim(),
        parentId: body.parentId ?? null,
        anchor: body.anchor ?? {},
      });
    });
    this.dispatch(workspaceId, boardId, 'comment.created', { commentId: id, userId: actor.userId });
    return { comment };
  }

  async patchComment(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    commentId: string,
    body: { body?: string; resolvedAt?: string | null },
  ) {
    const comment = await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      const row = await this.boards.updateComment(tx, boardId, commentId, {
        body: body.body?.trim(),
        resolvedAt: body.resolvedAt,
      });
      if (!row) throw new NotFoundError('Comment', commentId);
      return row;
    });
    return { comment };
  }

  async removeComment(actor: Actor, workspaceId: string, boardId: string, commentId: string) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.deleteComment(tx, boardId, commentId))) throw new NotFoundError('Comment', commentId);
    });
    return { ok: true as const };
  }

  async presence(actor: Actor, workspaceId: string, boardId: string) {
    const presence = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listPresence(tx, boardId);
    });
    return { presence };
  }

  async upsertPresence(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { color?: string; cursor?: { x: number; y: number } | null; viewport?: { x: number; y: number; scale: number } | null },
  ) {
    const presence = await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.upsertPresence(tx, {
        id: randomUUID(),
        boardId,
        userId: actor.userId,
        color: body.color,
        cursor: body.cursor,
        viewport: body.viewport,
      });
    });
    return { presence };
  }

  async revisions(actor: Actor, workspaceId: string, boardId: string) {
    const revisions = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listRevisions(tx, boardId);
    });
    return { revisions };
  }

  async addRevision(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { label?: string | null; document: unknown },
  ) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      await this.boards.insertRevision(tx, {
        id,
        boardId,
        label: body.label?.trim() || null,
        document: body.document,
        userId: actor.userId,
      });
    });
    this.dispatch(workspaceId, boardId, 'revision.created', { revisionId: id });
    const revisions = await this.revisions(actor, workspaceId, boardId);
    return { revision: revisions.revisions.find((row) => row.id === id) ?? { id } };
  }

  async assumptions(actor: Actor, workspaceId: string, boardId: string) {
    const assumptions = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listAssumptions(tx, boardId);
    });
    return { assumptions };
  }

  async addAssumption(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: {
      title: string;
      detail?: string | null;
      confidence?: string;
      status?: string;
      linkedNodeIds?: string[];
    },
  ) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      await this.boards.insertAssumption(tx, {
        id,
        boardId,
        title: body.title.trim(),
        detail: body.detail?.trim() || null,
        confidence: body.confidence ?? 'MEDIUM',
        status: body.status ?? 'OPEN',
        ownerUserId: actor.userId,
        linkedNodeIds: body.linkedNodeIds ?? null,
      });
    });
    const assumptions = await this.assumptions(actor, workspaceId, boardId);
    return { assumption: assumptions.assumptions.find((row) => row.id === id) ?? { id } };
  }

  async patchAssumption(actor: Actor, workspaceId: string, boardId: string, assumptionId: string, body: Record<string, unknown>) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.updateAssumption(tx, boardId, assumptionId, body))) {
        throw new NotFoundError('Assumption', assumptionId);
      }
    });
    const assumptions = await this.assumptions(actor, workspaceId, boardId);
    return { assumption: assumptions.assumptions.find((row) => row.id === assumptionId) };
  }

  async removeAssumption(actor: Actor, workspaceId: string, boardId: string, assumptionId: string) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.deleteAssumption(tx, boardId, assumptionId))) throw new NotFoundError('Assumption', assumptionId);
    });
    return { ok: true as const };
  }

  async facilitation(actor: Actor, workspaceId: string, boardId: string) {
    const facilitation = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listFacilitation(tx, boardId);
    });
    return { facilitation };
  }

  async addFacilitation(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { type: string; title?: string | null; config?: Record<string, unknown> },
  ) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      await this.boards.insertFacilitation(tx, {
        id,
        boardId,
        type: body.type,
        title: body.title?.trim() || null,
        config: body.config ?? {},
        userId: actor.userId,
      });
    });
    const facilitation = await this.facilitation(actor, workspaceId, boardId);
    return { facilitation: facilitation.facilitation.find((row) => row.id === id) ?? { id } };
  }

  async patchFacilitation(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    facilitationId: string,
    body: { title?: string | null; config?: Record<string, unknown>; isClosed?: boolean },
  ) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.updateFacilitation(tx, boardId, facilitationId, body))) {
        throw new NotFoundError('Facilitation', facilitationId);
      }
    });
    const facilitation = await this.facilitation(actor, workspaceId, boardId);
    return { facilitation: facilitation.facilitation.find((row) => row.id === facilitationId) };
  }

  async vote(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    facilitationId: string,
    body: { voterKey: string; payload?: Record<string, unknown> },
  ) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      const item = await this.boards.findFacilitation(tx, boardId, facilitationId);
      if (!item) throw new NotFoundError('Facilitation', facilitationId);
      if (item.isClosed === true) throw new AppError('VALIDATION_FAILED', 'Closed', 400);
      await this.boards.upsertVote(tx, {
        id: randomUUID(),
        facilitationId,
        voterKey: body.voterKey,
        payload: body.payload ?? {},
      });
    });
    return { ok: true as const };
  }

  async shareLinks(actor: Actor, workspaceId: string, boardId: string) {
    const shareLinks = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listShareLinks(tx, boardId);
    });
    return { shareLinks };
  }

  async addShareLink(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { role?: string; label?: string | null; expiresAt?: string | null },
  ) {
    const raw = randomBytes(24).toString('base64url');
    const link = await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.insertShareLink(tx, {
        id: randomUUID(),
        boardId,
        tokenHash: hashShareToken(raw),
        role: body.role ?? 'VIEW',
        label: body.label?.trim() || null,
        expiresAt: body.expiresAt ?? null,
        userId: actor.userId,
      });
    });
    this.dispatch(workspaceId, boardId, 'share.created', { shareLinkId: link?.id, role: link?.role });
    return {
      shareLink: link,
      token: raw,
      shareUrl: `/share/board/${encodeURIComponent(raw)}`,
    };
  }

  async removeShareLink(actor: Actor, workspaceId: string, boardId: string, linkId: string) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.deleteShareLink(tx, boardId, linkId))) throw new NotFoundError('Share link', linkId);
    });
    return { ok: true as const };
  }

  async publicShare(token: string) {
    const raw = decodeURIComponent(token);
    const link = await this.sql.run(async (tx) => {
      const row = await this.boards.findShare(tx, hashShareToken(raw));
      if (!row) throw new NotFoundError('Share link');
      if (row.expiresAt && new Date(String(row.expiresAt)).getTime() < Date.now()) {
        throw new AppError('GONE', 'Link expired', 410);
      }
      await this.boards.touchShare(tx, String(row.id));
      return row;
    });
    const role = String(link.role);
    return {
      role,
      whiteboard: {
        id: link.boardId,
        title: link.title,
        kind: link.kind ?? 'diagram',
        description: link.description,
        document: link.document,
        presentationMode: link.presentationMode,
        updatedAt: link.updatedAt,
        createdBy: link.createdBy,
      },
      workspace: { id: link.workspaceId, name: link.workspaceName },
      capabilities: {
        canComment: role !== 'VIEW',
        canEdit: role === 'EDIT',
      },
    };
  }

  async publicSave(token: string, document: unknown) {
    const raw = decodeURIComponent(token);
    await this.sql.run(async (tx) => {
      const row = await this.boards.findShare(tx, hashShareToken(raw));
      if (!row) throw new NotFoundError('Share link');
      if (row.expiresAt && new Date(String(row.expiresAt)).getTime() < Date.now()) {
        throw new AppError('GONE', 'Link expired', 410);
      }
      if (row.role !== 'EDIT') throw new AppError('FORBIDDEN', 'Edit not allowed for this link', 403);
      const kind = isBoardKind(String(row.kind)) ? (row.kind as BoardKind) : 'diagram';
      if (!documentMatchesKind(kind, document)) {
        throw new AppError('VALIDATION_FAILED', 'Document does not match this board type', 400);
      }
      await this.boards.updateBoard(tx, String(row.workspaceId), String(row.boardId), { document });
    });
    return { ok: true as const };
  }

  async startVideo(actor: Actor, workspaceId: string, boardId: string) {
    const suffix = randomBytes(6).toString('hex');
    const roomName = `wb-${boardId.slice(0, 8)}-${suffix}`.replace(/[^a-zA-Z0-9-]/g, '');
    const session = await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.insertVideo(tx, { id: randomUUID(), boardId, roomName, userId: actor.userId });
    });
    return { session, embedUrl: `https://meet.jit.si/${encodeURIComponent(roomName)}` };
  }

  async currentVideo(actor: Actor, workspaceId: string, boardId: string) {
    const session = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.openVideo(tx, boardId);
    });
    return {
      session,
      embedUrl: session ? `https://meet.jit.si/${encodeURIComponent(String(session.roomName))}` : null,
    };
  }

  async exports(actor: Actor, workspaceId: string, boardId: string) {
    const exportArtifacts = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listExports(tx, boardId);
    });
    return { exportArtifacts };
  }

  async addExport(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { format: string; byteSize?: number; note?: string | null },
  ) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      await this.boards.insertExport(tx, {
        id,
        boardId,
        format: body.format,
        byteSize: body.byteSize ?? null,
        note: body.note ?? null,
        userId: actor.userId,
      });
    });
    return { ok: true as const, id };
  }

  async diagramSources(actor: Actor, workspaceId: string, boardId: string) {
    const diagramSources = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listDiagramSources(tx, boardId);
    });
    return { diagramSources };
  }

  async addDiagramSource(actor: Actor, workspaceId: string, boardId: string, body: Record<string, unknown>) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      await this.boards.insertDiagramSource(tx, { ...body, id, boardId, userId: actor.userId });
    });
    const diagramSources = await this.diagramSources(actor, workspaceId, boardId);
    return { diagramSource: diagramSources.diagramSources.find((row) => row.id === id) ?? { id } };
  }

  async patchDiagramSource(actor: Actor, workspaceId: string, boardId: string, sourceId: string, body: Record<string, unknown>) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.updateDiagramSource(tx, boardId, sourceId, body))) throw new NotFoundError('Diagram source', sourceId);
    });
    const diagramSources = await this.diagramSources(actor, workspaceId, boardId);
    return { diagramSource: diagramSources.diagramSources.find((row) => row.id === sourceId) };
  }

  async removeDiagramSource(actor: Actor, workspaceId: string, boardId: string, sourceId: string) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.deleteDiagramSource(tx, boardId, sourceId))) throw new NotFoundError('Diagram source', sourceId);
    });
    return { ok: true as const };
  }

  async imports(actor: Actor, workspaceId: string, boardId: string) {
    const importJobs = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listImports(tx, boardId);
    });
    return { importJobs };
  }

  async addImport(actor: Actor, workspaceId: string, boardId: string, body: { format?: string; payload?: Record<string, unknown> }) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      await this.boards.insertImport(tx, {
        id,
        boardId,
        format: body.format ?? 'OTHER',
        payload: body.payload ?? null,
        userId: actor.userId,
      });
    });
    return { importJob: { id, status: 'DONE' } };
  }

  async templates(actor: Actor, workspaceId: string, category: string | null) {
    const templates = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const organizationId = await this.requireOrganization(tx, workspaceId);
      await this.boards.ensureBuiltinTemplates(tx, organizationId, DEFAULT_DOCUMENT);
      return this.boards.listTemplates(tx, organizationId, workspaceId, category);
    });
    return { templates };
  }

  async addTemplate(actor: Actor, workspaceId: string, body: Record<string, unknown>) {
    const template = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const organizationId = await this.requireOrganization(tx, workspaceId);
      const title = String(body.title);
      return this.boards.insertTemplate(tx, {
        ...body,
        id: randomUUID(),
        organizationId,
        workspaceId,
        title,
        slug: typeof body.slug === 'string' && body.slug.trim() ? slugify(body.slug) : slugify(title),
      });
    });
    return { template };
  }

  async removeTemplate(actor: Actor, workspaceId: string, templateId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const organizationId = await this.requireOrganization(tx, workspaceId);
      if (!(await this.boards.deleteTemplate(tx, organizationId, templateId))) throw new NotFoundError('Template', templateId);
    });
    return { ok: true as const };
  }

  async integrations(actor: Actor, workspaceId: string, boardId: string | null) {
    const integrations = await this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.boards.listIntegrations(tx, workspaceId, boardId);
    });
    return { integrations };
  }

  async addIntegration(actor: Actor, workspaceId: string, body: Record<string, unknown>) {
    const integration = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (typeof body.whiteboardId === 'string') {
        if (!(await this.boards.findBoard(tx, workspaceId, body.whiteboardId))) {
          throw new NotFoundError('Whiteboard', body.whiteboardId);
        }
      }
      return this.boards.insertIntegration(tx, { ...body, id: randomUUID(), workspaceId });
    });
    return { integration };
  }

  async patchIntegration(actor: Actor, workspaceId: string, integrationId: string, body: Record<string, unknown>) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.boards.updateIntegration(tx, workspaceId, integrationId, body))) {
        throw new NotFoundError('Integration', integrationId);
      }
    });
    return { ok: true as const };
  }

  async removeIntegration(actor: Actor, workspaceId: string, integrationId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (!(await this.boards.deleteIntegration(tx, workspaceId, integrationId))) {
        throw new NotFoundError('Integration', integrationId);
      }
    });
    return { ok: true as const };
  }

  async invites(actor: Actor, workspaceId: string, boardId: string) {
    const invites = await this.sql.read(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      return this.boards.listInvites(tx, boardId);
    });
    return { invites };
  }

  async addInvite(
    actor: Actor,
    workspaceId: string,
    boardId: string,
    body: { email: string; role?: 'VIEW' | 'EDIT' | 'PRESENT' },
  ) {
    const email = body.email.trim().toLowerCase();
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      const user = await this.boards.findUserByEmail(tx, email);
      await this.boards.insertInvite(tx, {
        id,
        boardId,
        email,
        userId: user?.id ?? null,
        role: body.role ?? 'EDIT',
        status: user ? 'accepted' : 'pending',
        invitedById: actor.userId,
      });
    });
    return { invites: (await this.invites(actor, workspaceId, boardId)).invites };
  }

  async removeInvite(actor: Actor, workspaceId: string, boardId: string, inviteId: string) {
    await this.sql.run(async (tx) => {
      await this.requireBoardTx(tx, actor, workspaceId, boardId);
      if (!(await this.boards.deleteInvite(tx, boardId, inviteId))) throw new NotFoundError('Invite', inviteId);
    });
    return { ok: true as const };
  }

  async collabRole(
    userId: string,
    workspaceId: string,
    boardId: string,
  ): Promise<'VIEW' | 'EDIT' | 'PRESENT' | null> {
    return this.sql.read((tx) => this.boards.collabRole(tx, userId, workspaceId, boardId));
  }

  async canJoin(userId: string, workspaceId: string, boardId: string): Promise<boolean> {
    return (await this.collabRole(userId, workspaceId, boardId)) !== null;
  }

  async displayName(userId: string): Promise<string | null> {
    return this.sql.read((tx) => this.boards.displayName(tx, userId));
  }

  private async requireBoard(actor: Actor, workspaceId: string, boardId: string): Promise<Row> {
    return this.sql.read(async (tx) => this.requireBoardTx(tx, actor, workspaceId, boardId));
  }

  private async requireBoardTx(tx: SqlExecutor, actor: Actor, workspaceId: string, boardId: string): Promise<Row> {
    await this.requireMember(tx, actor, workspaceId);
    const board = await this.boards.findBoard(tx, workspaceId, boardId);
    if (!board) throw new NotFoundError('Whiteboard', boardId);
    return board;
  }

  private async requireOrganization(tx: SqlExecutor, workspaceId: string): Promise<string> {
    const organizationId = await this.boards.organizationId(tx, workspaceId);
    if (!organizationId) throw new NotFoundError('Workspace', workspaceId);
    return organizationId;
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<void> {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization && !actor.isSuper) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !privileged) throw new NotFoundError('Workspace', workspaceId);
  }

  private dispatch(workspaceId: string, boardId: string, event: string, payload: Record<string, unknown>): void {
    void this.sql
      .read(async (tx) => {
        const hooks = await this.boards.hooksForEvent(tx, workspaceId, boardId, event);
        await Promise.all(
          hooks.map(async (hook) => {
            const target = hook.targetUrl;
            if (typeof target !== 'string' || target.length === 0) return;
            await fetch(target, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ event, workspaceId, whiteboardId: boardId, ...payload }),
            }).catch(() => undefined);
          }),
        );
      })
      .catch(() => undefined);
  }
}
