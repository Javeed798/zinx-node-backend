import type { Request, Response } from 'express';

import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import type { WorkspaceFileService } from '../services/workspace-file.service.js';
import { BaseController } from './base.controller.js';

export class WorkspaceFileController extends BaseController {
  constructor(private readonly files: WorkspaceFileService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const category = typeof req.query.category === 'string' ? req.query.category : null;
    const data = await this.files.list(actorOf(req), workspaceId, category, readPage(req.query));
    this.ok(res, data);
  };

  upload = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const data = await this.files.upload(actorOf(req), workspaceId, req.file);
    this.created(res, data);
  };

  content = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const fileId = parseUuidParam(req.params.fileId, 'fileId');
    const opened = await this.files.openContent(actorOf(req), workspaceId, fileId);
    const encoded = encodeURIComponent(opened.fileName).replace(/['()]/g, escape);
    res.setHeader('Content-Type', opened.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="file"; filename*=UTF-8''${encoded}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (opened.sizeBytes) res.setHeader('Content-Length', String(opened.sizeBytes));
    opened.stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    opened.stream.pipe(res);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const fileId = parseUuidParam(req.params.fileId, 'fileId');
    const data = await this.files.remove(actorOf(req), workspaceId, fileId);
    this.ok(res, data);
  };
}
