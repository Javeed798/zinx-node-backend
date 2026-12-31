import { randomUUID } from 'node:crypto';

import { ValidationError } from '../errors/validation-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { baseMime, categoryForMime, MIME_RULES } from '../storage/mime-catalog.js';
import type { ObjectStore } from '../storage/object-store.js';
import { StorageFileRepository } from '../repositories/storage-file.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { sanitizeFileName } from './people/file-store.js';
import type { Actor } from '../types/actor.js';

const NAMESPACE = 'files';

export class WorkspaceFileService {
  private readonly files = new StorageFileRepository();
  private readonly projects = new ProjectRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly objects: ObjectStore,
  ) {}

  async list(actor: Actor, workspaceId: string, category: string | null, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const found = await this.files.list(tx, workspaceId, category, page);
      const items = found.items.map((row) => ({
        ...row,
        url: `/api/v1/workspaces/${workspaceId}/files/${row.id}/content`,
      }));
      return { files: pageOf(items, found.total, page), driver: this.objects.driver };
    });
  }

  async upload(actor: Actor, workspaceId: string, file: Express.Multer.File | undefined) {
    if (!file) throw new ValidationError({ file: 'Choose a file to upload' });
    const mimeType = baseMime(file.mimetype);
    const rule = MIME_RULES.get(mimeType);
    if (!rule) throw new ValidationError({ file: 'Unsupported file type' });
    if (file.size === 0) throw new ValidationError({ file: 'The file is empty' });
    if (rule.sniff && !rule.sniff(file.buffer.subarray(0, 12))) {
      throw new ValidationError({ file: 'The file content does not match its type' });
    }

    const stored = await this.objects.put({
      namespace: NAMESPACE,
      workspaceId,
      fileName: sanitizeFileName(file.originalname),
      mimeType,
      body: file.buffer,
    });

    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.files.insert(tx, {
        id,
        workspaceId,
        objectKey: stored.objectKey,
        fileName: stored.fileName,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        category: categoryForMime(mimeType),
        createdBy: actor.userId,
      });
    });

    return {
      file: {
        id,
        fileName: stored.fileName,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        category: categoryForMime(mimeType),
        url: `/api/v1/workspaces/${workspaceId}/files/${id}/content`,
      },
      driver: this.objects.driver,
    };
  }

  async openContent(actor: Actor, workspaceId: string, fileId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.files.find(tx, workspaceId, fileId);
      if (row === null) throw new NotFoundError('File', fileId);
      const stream = await this.objects.getStream(row.objectKey);
      if (stream === null) throw new NotFoundError('File', fileId);
      return {
        stream: stream.stream,
        mimeType: row.mimeType,
        fileName: row.fileName,
        sizeBytes: row.sizeBytes,
      };
    });
  }

  async remove(actor: Actor, workspaceId: string, fileId: string) {
    const objectKey = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.files.find(tx, workspaceId, fileId);
      if (row === null) throw new NotFoundError('File', fileId);
      const ok = await this.files.softDelete(tx, workspaceId, fileId);
      if (!ok) throw new NotFoundError('File', fileId);
      return row.objectKey;
    });
    await this.objects.remove(objectKey);
    return { ok: true };
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<void> {
    const row = await this.projects.workspaceMember(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin;
    if (row === null && !privileged) throw new NotFoundError('Workspace', workspaceId);
  }
}
