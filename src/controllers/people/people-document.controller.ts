import type { Request, Response } from 'express';

import {
  addVersionBodySchema,
  createDocumentBodySchema,
  listDocumentsQuerySchema,
  reviewDocumentBodySchema,
  updateDocumentBodySchema,
} from '../../dtos/people/document.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { DocumentService } from '../../services/people/document.service.js';
import { BaseController } from '../base.controller.js';

export class PeopleDocumentController extends BaseController {
  constructor(private readonly documents: DocumentService) {
    super();
  }

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  private id(req: Request): string {
    return parseUuidParam(req.params.documentId, 'documentId');
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const parsed = listDocumentsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.documents.list(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.documents.get(actorOf(req), this.workspace(req), this.id(req)));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createDocumentBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.documents.create(actorOf(req), this.workspace(req), parsed.data, req.file));
  };

  addVersion = async (req: Request, res: Response): Promise<void> => {
    const parsed = addVersionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.documents.addVersion(actorOf(req), this.workspace(req), this.id(req), parsed.data.notes, req.file),
    );
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateDocumentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.documents.update(actorOf(req), this.workspace(req), this.id(req), parsed.data));
  };

  review = async (req: Request, res: Response): Promise<void> => {
    const parsed = reviewDocumentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.documents.review(actorOf(req), this.workspace(req), this.id(req), parsed.data));
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.documents.remove(actorOf(req), this.workspace(req), this.id(req));
    this.noContent(res);
  };

  download = async (req: Request, res: Response): Promise<void> => {
    const raw = req.query.version;
    const version = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined;
    const file = await this.documents.download(actorOf(req), this.workspace(req), this.id(req), version);
    const encoded = encodeURIComponent(file.fileName).replace(/['()]/g, escape);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="download"; filename*=UTF-8''${encoded}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    file.stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    file.stream.pipe(res);
  };
}
