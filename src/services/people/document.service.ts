import { randomUUID } from 'node:crypto';

import type {
  CreateDocumentBody,
  ListDocumentsQuery,
  ReviewDocumentBody,
  UpdateDocumentBody,
} from '../../dtos/people/document.schema.js';
import type { WorkflowKind } from '../../dtos/people/workflow.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { DocumentRepository, type DocumentRow } from '../../repositories/people/document.repository.js';
import { WorkflowRepository } from '../../repositories/people/workflow.repository.js';
import { WorkflowTaskRepository } from '../../repositories/people/workflow-task.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleFileStore, SavedFile } from './file-store.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';
import type { PeopleNotifier } from './people-notifier.js';
import { canActOnTask, canViewWorkflow, DOCUMENTS_SLUG, slugFor } from './workflow-common.js';

const taskCategory = (taskType: string): string =>
  taskType === 'document_signing' || taskType === 'equipment_return' ? 'offboarding' : 'other';

/** Employee documents (personal + company-wide) with versions, plus task attachments. */
export class DocumentService {
  private readonly documents = new DocumentRepository();
  private readonly workflows = new WorkflowRepository();
  private readonly tasks = new WorkflowTaskRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
    private readonly notifier: PeopleNotifier,
    private readonly files: PeopleFileStore,
  ) {}

  async list(actor: Actor, workspaceId: string, query: ListDocumentsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
      if (query.scope === 'mine') this.access.requireSelf(scope);
      const found = await this.documents.list(
        tx,
        workspaceId,
        { ...query, isHr: scope.isHr, viewerEmployeeId: scope.selfEmployeeId },
        page,
      );
      return { ...pageOf(found.items, found.total, page), stats: found.stats };
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
      const doc = await this.visible(tx, scope, id);
      return { ...doc, versions: await this.documents.versions(tx, id), canManage: this.canManage(scope, doc) };
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateDocumentBody, file: Express.Multer.File | undefined) {
    const saved = await this.files.save(workspaceId, file);
    try {
      const id = await this.sql.run(async (tx) => {
        const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
        let employeeId: string | null = input.employeeId ?? null;
        if (employeeId === null) {
          if (input.assignToSelf || !scope.isHr) {
            employeeId = this.access.requireSelf(scope);
          }
        } else {
          this.access.requireHrOrSelf(scope, employeeId);
          if ((await this.workflows.employee(tx, workspaceId, employeeId)) === null) {
            throw new ValidationError({ employeeId: 'Employee not found in this workspace' });
          }
        }
        if (employeeId === null && input.category !== 'company' && input.category !== 'policy' && input.category !== 'other') {
          throw new ValidationError({ category: 'Company documents use the company, policy or other category' });
        }
        const docId = randomUUID();
        await this.documents.insert(tx, {
          id: docId,
          organizationId: scope.organizationId,
          workspaceId,
          employeeId,
          workflowId: null,
          workflowTaskId: null,
          name: input.name,
          category: input.category,
          description: input.description ?? null,
          isRequired: false,
          expiresAt: input.expiresAt ?? null,
          createdBy: actor.userId,
        });
        await this.attach(tx, docId, saved, input.notes ?? null, actor.userId);
        await this.notifyUpload(tx, scope, actor, workspaceId, employeeId, input.name);
        return docId;
      });
      return await this.get(actor, workspaceId, id);
    } catch (error) {
      await this.files.remove(saved.storageKey);
      throw error;
    }
  }

  async addVersion(actor: Actor, workspaceId: string, id: string, notes: string | null | undefined, file: Express.Multer.File | undefined) {
    const saved = await this.files.save(workspaceId, file);
    try {
      await this.sql.run(async (tx) => {
        const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
        const doc = await this.visible(tx, scope, id);
        if (!this.canManage(scope, doc) && !this.isOwner(scope, doc)) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot upload a new version of this document');
        }
        await this.attach(tx, id, saved, notes ?? null, actor.userId);
        await this.notifyUpload(tx, scope, actor, workspaceId, doc.employeeId, doc.name);
      });
      return await this.get(actor, workspaceId, id);
    } catch (error) {
      await this.files.remove(saved.storageKey);
      throw error;
    }
  }

  /** Attach a file to a workflow task (document_upload requirement, signed forms, evidence). */
  async uploadForTask(
    actor: Actor,
    workspaceId: string,
    kind: WorkflowKind,
    taskId: string,
    notes: string | null | undefined,
    file: Express.Multer.File | undefined,
  ) {
    const saved = await this.files.save(workspaceId, file);
    try {
      const docId = await this.sql.run(async (tx) => {
        const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
        const ctx = await this.tasks.findContext(tx, workspaceId, kind, taskId);
        if (ctx === null) throw new NotFoundError('Task', taskId);
        if (!canViewWorkflow(scope, ctx) && ctx.assigneeEmployeeId !== scope.selfEmployeeId) {
          throw new NotFoundError('Task', taskId);
        }
        if (!canActOnTask(scope, ctx)) throw new AuthorizationError('TASK_NOT_ASSIGNED', 'This task is not assigned to you');
        if (!['pending', 'in_progress', 'overdue'].includes(ctx.workflowStatus)) {
          throw new ConflictError('WORKFLOW_CLOSED', `This ${kind} process is ${ctx.workflowStatus}`);
        }
        if (!['pending', 'in_progress', 'rejected'].includes(ctx.status)) {
          throw new ConflictError('TASK_LOCKED', `This task is ${ctx.status.replace('_', ' ')}`);
        }
        const existing = await this.documents.forTask(tx, taskId);
        let documentId = existing[0]?.id;
        if (documentId === undefined) {
          documentId = randomUUID();
          await this.documents.insert(tx, {
            id: documentId,
            organizationId: scope.organizationId,
            workspaceId,
            employeeId: ctx.employeeId,
            workflowId: ctx.workflowId,
            workflowTaskId: taskId,
            name: ctx.name,
            category: taskCategory(ctx.taskType),
            description: null,
            isRequired: ctx.isRequired,
            expiresAt: null,
            createdBy: actor.userId,
          });
        }
        await this.attach(tx, documentId, saved, notes ?? null, actor.userId);
        if (ctx.status === 'pending' || ctx.status === 'rejected') {
          await this.tasks.patch(tx, taskId, { status: 'in_progress', startedAt: ctx.startedAt ?? new Date() });
        }
        return documentId;
      });
      return await this.sql.read(async (tx) => {
        const row = await this.documents.find(tx, workspaceId, docId);
        return { document: row, versions: await this.documents.versions(tx, docId) };
      });
    } catch (error) {
      await this.files.remove(saved.storageKey);
      throw error;
    }
  }

  async download(actor: Actor, workspaceId: string, id: string, version: number | undefined) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
      await this.visible(tx, scope, id);
      const stored = await this.documents.file(tx, id, version);
      if (stored === null) throw new NotFoundError('Document file', id);
      const opened = await this.files.open(stored.storageKey, stored.mimeType);
      if (opened === null) throw new NotFoundError('Document file', id);
      return { stream: opened.stream, fileName: stored.fileName, mimeType: opened.contentType };
    });
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateDocumentBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
      const doc = await this.visible(tx, scope, id);
      if (!this.canManage(scope, doc) && !(this.isOwner(scope, doc) && doc.status !== 'verified')) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot edit this document');
      }
      await this.documents.update(tx, id, input);
    });
    return this.get(actor, workspaceId, id);
  }

  async review(actor: Actor, workspaceId: string, id: string, input: ReviewDocumentBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
      this.access.requireHr(scope, 'Only HR can verify documents');
      const doc = await this.visible(tx, scope, id);
      if (doc.currentVersion === 0) throw new ConflictError('DOCUMENT_EMPTY', 'Nothing has been uploaded yet');
      await this.documents.review(tx, id, { status: input.status, notes: input.notes ?? null, reviewer: actor.userId });
      if (doc.employeeUserId) {
        await this.notifier.notify(tx, {
          userId: doc.employeeUserId,
          workspaceId,
          kind: `document.${input.status}`,
          title: input.status === 'verified' ? 'Document verified' : 'Document rejected',
          body: `"${doc.name}" was ${input.status}${input.notes ? `: ${input.notes}` : ''}`,
          actionUrl: `/org/${scope.organizationId}/w/${workspaceId}/people/documents`,
          actorId: actor.userId,
        });
      }
    });
    return this.get(actor, workspaceId, id);
  }

  async remove(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, DOCUMENTS_SLUG);
      const doc = await this.visible(tx, scope, id);
      const ownUpload = this.isOwner(scope, doc) && doc.uploadedBy === actor.userId;
      if (!scope.isHr) {
        if (!ownUpload || doc.status === 'verified' || (doc.isRequired && doc.workflowTaskId !== null)) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot delete this document');
        }
      }
      await this.documents.softDelete(tx, id);
    });
  }

  // --- internals -----------------------------------------------------------

  private async attach(
    tx: SqlExecutor,
    documentId: string,
    saved: SavedFile,
    notes: string | null,
    userId: string,
  ): Promise<void> {
    await this.documents.addVersion(tx, {
      versionId: randomUUID(),
      documentId,
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      sizeBytes: saved.sizeBytes,
      storageKey: saved.storageKey,
      notes,
      uploadedBy: userId,
    });
  }

  /** HR sees everything; others see their own, their reports', and company documents. */
  private async visible(tx: SqlExecutor, scope: PeopleScope, id: string): Promise<DocumentRow> {
    const doc = await this.documents.find(tx, scope.workspaceId, id);
    if (doc === null) throw new NotFoundError('Document', id);
    const self = scope.selfEmployeeId;
    const allowed =
      scope.isHr ||
      doc.employeeId === null ||
      (self !== null && (doc.employeeId === self || doc.managerEmployeeId === self));
    if (!allowed) throw new NotFoundError('Document', id);
    return doc;
  }

  private isOwner(scope: PeopleScope, doc: DocumentRow): boolean {
    return doc.employeeId !== null && scope.selfEmployeeId === doc.employeeId;
  }

  private canManage(scope: PeopleScope, _doc: DocumentRow): boolean {
    return scope.isHr;
  }

  private async notifyUpload(
    tx: SqlExecutor,
    scope: PeopleScope,
    actor: Actor,
    workspaceId: string,
    employeeId: string | null,
    name: string,
  ): Promise<void> {
    if (scope.isHr) return;
    const who = employeeId === null ? 'Someone' : ((await this.workflows.employee(tx, workspaceId, employeeId))?.name ?? 'An employee');
    await this.notifier.notifyMany(tx, await this.notifier.hrRecipients(tx, workspaceId, DOCUMENTS_SLUG), {
      workspaceId,
      kind: 'document.uploaded',
      title: 'Document uploaded',
      body: `${who} uploaded "${name}".`,
      actionUrl: `/org/${scope.organizationId}/w/${workspaceId}/people/documents`,
      actorId: actor.userId,
    });
  }
}