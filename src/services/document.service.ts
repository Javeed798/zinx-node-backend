import { randomUUID } from 'node:crypto';

import fs from 'node:fs';

import type {
  CreateCommentBody,
  CreateDocumentBody,
  CreateFolderBody,
  DocumentListQuery,
  UpdateDocumentBody,
  UpdateFolderBody,
} from '../dtos/document.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { resolveStoredFile } from '../files/local-doc-store.js';
import { sanitizeFileName } from './people/file-store.js';
import type { ObjectStore } from '../storage/object-store.js';
import { legacyStorageKey } from '../storage/object-store.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { pageOf, type Page, type PageQuery } from '../http/page.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import {
  DocumentRepository,
  type AssetRow,
  type ActivityRow,
  type CommentRow,
  type DocumentDetailRow,
  type DocumentRow,
  type FolderRow,
  type OwnerRow,
  type StorageRow,
} from '../repositories/document.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';

const FOLDER_COLORS = ['#3B82F6', '#8B5CF6', '#F43F5E', '#22C55E', '#F59E0B', '#14B8A6', '#6366F1', '#94A3B8'];

export class DocumentService {
  private readonly docs = new DocumentRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly objects: ObjectStore,
  ) {}

  async desk(
    actor: Actor,
    workspaceId: string,
    filter: DocumentListQuery,
    page: PageQuery,
  ): Promise<{
    folders: FolderRow[];
    documents: Page<DocumentRow>;
    owners: OwnerRow[];
    activity: ActivityRow[];
    storage: StorageRow;
  }> {
    return this.sql.read(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const found = await this.docs.listDocuments(tx, workspaceId, actor.userId, filter, page);
      const folders = await this.docs.listFolders(tx, workspaceId);
      const owners = await this.docs.listOwners(tx, workspaceId);
      const activity = await this.docs.listActivity(tx, workspaceId);
      const storage = await this.docs.storage(tx, workspaceId);
      return {
        folders,
        documents: pageOf(found.items, found.total, page),
        owners,
        activity,
        storage,
      };
    });
  }

  async get(actor: Actor, workspaceId: string, documentId: string): Promise<DocumentDetailRow> {
    return this.sql.read(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const doc = await this.docs.findDocument(tx, workspaceId, documentId);
      if (doc === null) throw new NotFoundError('Document', documentId);
      return doc;
    });
  }

  async createFolder(actor: Actor, workspaceId: string, input: CreateFolderBody): Promise<FolderRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const id = randomUUID();
      const color = input.color ?? FOLDER_COLORS[Math.floor(Math.random() * FOLDER_COLORS.length)]!;
      await this.docs.insertFolder(tx, {
        id,
        workspaceId,
        name: input.name,
        color,
        createdBy: actor.userId,
      });
      await this.docs.insertEvent(tx, {
        id: randomUUID(),
        workspaceId,
        documentId: null,
        actorId: actor.userId,
        action: 'created a folder',
        subject: input.name,
      });
      const folders = await this.docs.listFolders(tx, workspaceId);
      const created = folders.find((folder) => folder.id === id);
      if (created === undefined) throw new NotFoundError('Folder', id);
      return created;
    });
  }

  async updateFolder(actor: Actor, workspaceId: string, folderId: string, input: UpdateFolderBody): Promise<FolderRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const ok = await this.docs.updateFolder(tx, workspaceId, folderId, input);
      if (!ok) throw new NotFoundError('Folder', folderId);
      const folders = await this.docs.listFolders(tx, workspaceId);
      const updated = folders.find((folder) => folder.id === folderId);
      if (updated === undefined) throw new NotFoundError('Folder', folderId);
      return updated;
    });
  }

  async archiveFolder(actor: Actor, workspaceId: string, folderId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const ok = await this.docs.archiveFolder(tx, workspaceId, folderId);
      if (!ok) throw new NotFoundError('Folder', folderId);
    });
  }

  async createDocument(actor: Actor, workspaceId: string, input: CreateDocumentBody): Promise<DocumentDetailRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const folderId = await this.folderOrNull(tx, workspaceId, input.folderId ?? null);
      const id = randomUUID();
      const kind = input.kind ?? 'document';
      await this.docs.insertDocument(tx, {
        id,
        workspaceId,
        folderId,
        name: input.name,
        summary: blank(input.summary),
        body: input.body ?? null,
        kind,
        createdBy: actor.userId,
      });
      await this.docs.insertEvent(tx, {
        id: randomUUID(),
        workspaceId,
        documentId: id,
        actorId: actor.userId,
        action: kind === 'template' ? 'created a template' : 'created a doc',
        subject: input.name,
      });
      const created = await this.docs.findDocument(tx, workspaceId, id);
      if (created === null) throw new NotFoundError('Document', id);
      return created;
    });
  }

  async updateDocument(
    actor: Actor,
    workspaceId: string,
    documentId: string,
    input: UpdateDocumentBody,
  ): Promise<DocumentDetailRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const current = await this.docs.findDocument(tx, workspaceId, documentId);
      if (current === null || current.deletedAt !== null) throw new NotFoundError('Document', documentId);
      const folderProvided = input.folderId !== undefined;
      const folderId = folderProvided ? await this.folderOrNull(tx, workspaceId, input.folderId ?? null) : null;
      const ok = await this.docs.updateDocument(tx, workspaceId, documentId, actor.userId, {
        name: input.name,
        summary: input.summary === undefined ? undefined : blank(input.summary),
        body: input.body,
        kind: input.kind,
        folderId,
        folderProvided,
        starred: input.starred,
      });
      if (!ok) throw new NotFoundError('Document', documentId);
      const action =
        input.starred === true ? 'starred' : input.starred === false ? 'removed a star from' : 'edited';
      await this.docs.insertEvent(tx, {
        id: randomUUID(),
        workspaceId,
        documentId,
        actorId: actor.userId,
        action,
        subject: input.name ?? current.name,
      });
      const updated = await this.docs.findDocument(tx, workspaceId, documentId);
      if (updated === null) throw new NotFoundError('Document', documentId);
      return updated;
    });
  }

  async savePage(actor: Actor, workspaceId: string, documentId: string, input: UpdateDocumentBody): Promise<DocumentDetailRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const current = await this.docs.findDocument(tx, workspaceId, documentId);
      if (current === null || current.deletedAt !== null) throw new NotFoundError('Document', documentId);
      if (input.coverAssetId) {
        const cover = await this.docs.findAsset(tx, workspaceId, input.coverAssetId);
        if (cover === null) throw new NotFoundError('Asset', input.coverAssetId);
      }
      const folderProvided = input.folderId !== undefined;
      const folderId = folderProvided ? await this.folderOrNull(tx, workspaceId, input.folderId ?? null) : null;
      const ok = await this.docs.savePage(tx, workspaceId, documentId, actor.userId, {
        name: input.name ?? current.name,
        summary: input.summary === undefined ? current.summary : blank(input.summary),
        body: input.body === undefined ? null : input.body,
        content: input.content === undefined ? current.content : input.content,
        status: input.status,
        properties: input.properties,
        icon: input.icon,
        iconProvided: input.icon !== undefined,
        coverAssetId: input.coverAssetId,
        coverProvided: input.coverAssetId !== undefined,
        folderId,
        folderProvided,
      });
      if (!ok) throw new NotFoundError('Document', documentId);
      const updated = await this.docs.findDocument(tx, workspaceId, documentId);
      if (updated === null) throw new NotFoundError('Document', documentId);
      return updated;
    });
  }

  async upload(
    actor: Actor,
    workspaceId: string,
    file: Express.Multer.File | undefined,
    documentId: string | null,
  ): Promise<AssetRow & { url: string }> {
    if (!file?.buffer) throw new ValidationError({ file: 'Choose an image' });
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      if (documentId) {
        const doc = await this.docs.findDocument(tx, workspaceId, documentId);
        if (doc === null) throw new NotFoundError('Document', documentId);
      }
      const stored = await this.objects.put({
        namespace: 'docs',
        workspaceId,
        fileName: sanitizeFileName(file.originalname),
        mimeType: file.mimetype,
        body: file.buffer,
      });
      const id = randomUUID();
      await this.docs.insertAsset(tx, {
        id,
        workspaceId,
        documentId,
        storageKey: stored.storageKey,
        mime: file.mimetype,
        bytes: file.size,
        originalName: file.originalname.slice(0, 180),
        createdBy: actor.userId,
      });
      const saved = await this.docs.findAsset(tx, workspaceId, id);
      if (saved === null) throw new NotFoundError('Asset', id);
      return { ...saved, url: `/api/v1/workspaces/${workspaceId}/doc-assets/${id}` };
    });
  }

  async openAsset(
    actor: Actor,
    workspaceId: string,
    assetId: string,
  ): Promise<{ mime: string; stream: NodeJS.ReadableStream }> {
    return this.sql.read(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const asset = await this.docs.findAsset(tx, workspaceId, assetId);
      if (asset === null) throw new NotFoundError('Asset', assetId);
      const objectKey = legacyStorageKey('docs', asset.storageKey);
      const remote = await this.objects.getStream(objectKey);
      if (remote) return { mime: asset.mime, stream: remote.stream };
      const full = resolveStoredFile(asset.storageKey);
      if (full === null || !fs.existsSync(full)) throw new NotFoundError('Asset', assetId);
      return { mime: asset.mime, stream: fs.createReadStream(full) };
    });
  }

  async listComments(actor: Actor, workspaceId: string, documentId: string): Promise<CommentRow[]> {
    return this.sql.read(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const doc = await this.docs.findDocument(tx, workspaceId, documentId);
      if (doc === null) throw new NotFoundError('Document', documentId);
      return this.docs.listComments(tx, workspaceId, documentId);
    });
  }

  async addComment(actor: Actor, workspaceId: string, documentId: string, input: CreateCommentBody): Promise<CommentRow[]> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const doc = await this.docs.findDocument(tx, workspaceId, documentId);
      if (doc === null || doc.deletedAt !== null) throw new NotFoundError('Document', documentId);
      await this.docs.insertComment(tx, {
        id: randomUUID(),
        workspaceId,
        documentId,
        body: input.body,
        createdBy: actor.userId,
      });
      return this.docs.listComments(tx, workspaceId, documentId);
    });
  }

  async setTrash(actor: Actor, workspaceId: string, documentId: string, trashed: boolean): Promise<void> {
    await this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const current = await this.docs.findDocument(tx, workspaceId, documentId);
      if (current === null) throw new NotFoundError('Document', documentId);
      const ok = await this.docs.setDeleted(tx, workspaceId, documentId, actor.userId, trashed);
      if (!ok) throw new NotFoundError('Document', documentId);
      await this.docs.insertEvent(tx, {
        id: randomUUID(),
        workspaceId,
        documentId,
        actorId: actor.userId,
        action: trashed ? 'moved to trash' : 'restored',
        subject: current.name,
      });
    });
  }

  private async folderOrNull(tx: SqlExecutor, workspaceId: string, folderId: string | null): Promise<string | null> {
    if (folderId === null) return null;
    const folder = await this.docs.findFolder(tx, workspaceId, folderId);
    if (folder === null) throw new NotFoundError('Folder', folderId);
    return folder.id;
  }

  private async visible(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<void> {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization && !actor.isSuper) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !privileged) throw new NotFoundError('Workspace', workspaceId);
  }
}

function blank(value: string | undefined): string | null {
  const text = value?.trim() ?? '';
  return text.length === 0 ? null : text;
}
