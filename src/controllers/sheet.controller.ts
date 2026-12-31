import type { Request, Response } from 'express';

import {
  createSheetBookBodySchema,
  createSheetCommentBodySchema,
  createSheetFolderBodySchema,
  createSheetInviteBodySchema,
  createSheetShareLinkBodySchema,
  saveWorkbookBodySchema,
  sheetListQuerySchema,
  sheetPresenceBodySchema,
  updateSheetBookBodySchema,
  updateSheetFolderBodySchema,
} from '../dtos/sheet.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { SheetService } from '../services/sheet.service.js';
import { BaseController } from './base.controller.js';

export class SheetController extends BaseController {
  constructor(private readonly sheets: SheetService) {
    super();
  }

  desk = async (req: Request, res: Response): Promise<void> => {
    const parsed = sheetListQuerySchema.safeParse({
      view: empty(req.query.view),
      q: empty(req.query.q),
      folderId: empty(req.query.folderId),
    });
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sheets.desk(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), parsed.data, readPage(req.query)),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.get(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createSheetBookBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.sheets.createBook(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), parsed.data),
    );
  };

  importBook = async (req: Request, res: Response): Promise<void> => {
    if (!req.file) throw new ValidationError({ file: 'Choose a CSV or Excel file' });
    this.created(
      res,
      await this.sheets.importBook(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        req.file,
        typeof req.body?.name === 'string' ? req.body.name : undefined,
      ),
    );
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateSheetBookBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sheets.updateBook(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parsed.data,
      ),
    );
  };

  save = async (req: Request, res: Response): Promise<void> => {
    const parsed = saveWorkbookBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sheets.save(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parsed.data,
      ),
    );
  };

  trash = async (req: Request, res: Response): Promise<void> => {
    await this.sheets.setTrash(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.bookId, 'bookId'),
      true,
    );
    this.noContent(res);
  };

  restore = async (req: Request, res: Response): Promise<void> => {
    await this.sheets.setTrash(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.bookId, 'bookId'),
      false,
    );
    this.noContent(res);
  };

  comments = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.comments(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  addComment = async (req: Request, res: Response): Promise<void> => {
    const parsed = createSheetCommentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.sheets.addComment(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parsed.data,
      ),
    );
  };

  versions = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.versions(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  restoreVersion = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.restoreVersion(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parseUuidParam(req.params.versionId, 'versionId'),
      ),
    );
  };

  exportFile = async (req: Request, res: Response): Promise<void> => {
    const format = req.query.format === 'csv' ? 'csv' : 'xlsx';
    const file = await this.sheets.exportFile(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.bookId, 'bookId'),
      format,
    );
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.status(200).send(file.body);
  };

  createFolder = async (req: Request, res: Response): Promise<void> => {
    const parsed = createSheetFolderBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.sheets.createFolder(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), parsed.data),
    );
  };

  updateFolder = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateSheetFolderBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sheets.updateFolder(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.folderId, 'folderId'),
        parsed.data,
      ),
    );
  };

  archiveFolder = async (req: Request, res: Response): Promise<void> => {
    await this.sheets.archiveFolder(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.folderId, 'folderId'),
    );
    this.noContent(res);
  };

  invites = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.invites(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  addInvite = async (req: Request, res: Response): Promise<void> => {
    const parsed = createSheetInviteBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.sheets.addInvite(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parsed.data,
      ),
    );
  };

  removeInvite = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.removeInvite(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parseUuidParam(req.params.inviteId, 'inviteId'),
      ),
    );
  };

  presence = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.presence(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  upsertPresence = async (req: Request, res: Response): Promise<void> => {
    const parsed = sheetPresenceBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.sheets.upsertPresence(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parsed.data,
      ),
    );
  };

  session = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.session(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  startSession = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.startSession(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  endSession = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.endSession(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  shareLinks = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.shareLinks(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  addShareLink = async (req: Request, res: Response): Promise<void> => {
    const parsed = createSheetShareLinkBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.sheets.addShareLink(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parsed.data,
      ),
    );
  };

  removeShareLink = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.removeShareLink(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
        parseUuidParam(req.params.linkId, 'linkId'),
      ),
    );
  };

  currentVideo = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.currentVideo(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  startVideo = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.startVideo(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };

  endVideo = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.sheets.endVideo(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.bookId, 'bookId'),
      ),
    );
  };
}

function empty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}
