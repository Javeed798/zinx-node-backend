import type { Request, Response } from 'express';

import {
  createCommentBodySchema,
  createDocumentBodySchema,
  createFolderBodySchema,
  documentListQuerySchema,
  updateDocumentBodySchema,
  updateFolderBodySchema,
} from '../dtos/document.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { DocumentService } from '../services/document.service.js';
import { BaseController } from './base.controller.js';

export class DocumentController extends BaseController {
  constructor(private readonly documents: DocumentService) {
    super();
  }

  desk = async (req: Request, res: Response): Promise<void> => {
    const parsed = documentListQuerySchema.safeParse({
      view: empty(req.query.view),
      q: empty(req.query.q),
      kind: empty(req.query.kind),
      ownerId: empty(req.query.ownerId),
      folderId: empty(req.query.folderId),
    });
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const desk = await this.documents.desk(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parsed.data,
      readPage(req.query),
    );
    this.ok(res, desk);
  };

  get = async (req: Request, res: Response): Promise<void> => {
    const doc = await this.documents.get(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.documentId, 'documentId'),
    );
    this.ok(res, doc);
  };

  createFolder = async (req: Request, res: Response): Promise<void> => {
    const parsed = createFolderBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const folder = await this.documents.createFolder(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parsed.data,
    );
    this.created(res, folder);
  };

  updateFolder = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateFolderBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const folder = await this.documents.updateFolder(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.folderId, 'folderId'),
      parsed.data,
    );
    this.ok(res, folder);
  };

  archiveFolder = async (req: Request, res: Response): Promise<void> => {
    await this.documents.archiveFolder(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.folderId, 'folderId'),
    );
    this.noContent(res);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createDocumentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const doc = await this.documents.createDocument(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parsed.data,
    );
    this.created(res, doc);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateDocumentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const doc = await this.documents.updateDocument(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.documentId, 'documentId'),
      parsed.data,
    );
    this.ok(res, doc);
  };

  upload = async (req: Request, res: Response): Promise<void> => {
    const documentId = typeof req.query.documentId === 'string' && req.query.documentId.length > 0
      ? parseUuidParam(req.query.documentId, 'documentId')
      : null;
    const asset = await this.documents.upload(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      req.file,
      documentId,
    );
    this.created(res, asset);
  };

  asset = async (req: Request, res: Response): Promise<void> => {
    const opened = await this.documents.openAsset(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.assetId, 'assetId'),
    );
    res.setHeader('Content-Type', opened.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    opened.stream.pipe(res);
  };

  comments = async (req: Request, res: Response): Promise<void> => {
    const items = await this.documents.listComments(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.documentId, 'documentId'),
    );
    this.ok(res, { items });
  };

  addComment = async (req: Request, res: Response): Promise<void> => {
    const parsed = createCommentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const items = await this.documents.addComment(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.documentId, 'documentId'),
      parsed.data,
    );
    this.created(res, { items });
  };

  trash = async (req: Request, res: Response): Promise<void> => {
    await this.documents.setTrash(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.documentId, 'documentId'),
      true,
    );
    this.noContent(res);
  };

  restore = async (req: Request, res: Response): Promise<void> => {
    await this.documents.setTrash(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.documentId, 'documentId'),
      false,
    );
    this.noContent(res);
  };
}

function empty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}
