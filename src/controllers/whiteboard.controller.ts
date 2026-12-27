import type { Request, Response } from 'express';
import type { ZodType } from 'zod';

import {
  assumptionSchema,
  commentSchema,
  createBoardSchema,
  diagramSourceSchema,
  exportSchema,
  facilitationSchema,
  importSchema,
  inviteSchema,
  integrationSchema,
  patchAssumptionSchema,
  patchBoardSchema,
  patchCommentSchema,
  patchDiagramSourceSchema,
  patchFacilitationSchema,
  patchIntegrationSchema,
  presenceSchema,
  revisionSchema,
  shareDocumentSchema,
  shareLinkSchema,
  templateSchema,
  voteSchema,
} from '../dtos/whiteboard.schema.js';
import { AppError } from '../errors/app-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import type { WhiteboardService } from '../services/whiteboard.service.js';
import { BaseController } from './base.controller.js';

function readBody<T>(schema: ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid input';
    throw new AppError('VALIDATION_FAILED', message, 400);
  }
  return parsed.data;
}

export class WhiteboardController extends BaseController {
  constructor(private readonly whiteboards: WhiteboardService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const scope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    const kind = typeof req.query.kind === 'string' ? req.query.kind : null;
    const pageRaw = Number(req.query.page);
    const pageSizeRaw = Number(req.query.pageSize);
    const q = typeof req.query.q === 'string' ? req.query.q : null;
    this.ok(
      res,
      await this.whiteboards.list(actorOf(req), workspaceId, scope, projectId, kind, {
        page: Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : undefined,
        pageSize: Number.isInteger(pageSizeRaw) && pageSizeRaw > 0 ? pageSizeRaw : undefined,
        q,
      }),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const body = readBody(createBoardSchema, req.body);
    this.created(
      res,
      await this.whiteboards.create(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), body),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.get(actorOf(req), this.workspace(req), this.board(req)));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const body = readBody(patchBoardSchema, req.body);
    this.ok(res, await this.whiteboards.update(actorOf(req), this.workspace(req), this.board(req), body));
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.remove(actorOf(req), this.workspace(req), this.board(req)));
  };

  comments = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.comments(actorOf(req), this.workspace(req), this.board(req)));
  };

  addComment = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addComment(actorOf(req), this.workspace(req), this.board(req), readBody(commentSchema, req.body)),
    );
  };

  patchComment = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.patchComment(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.commentId, 'commentId'),
        readBody(patchCommentSchema, req.body),
      ),
    );
  };

  removeComment = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeComment(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.commentId, 'commentId'),
      ),
    );
  };

  presence = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.presence(actorOf(req), this.workspace(req), this.board(req)));
  };

  upsertPresence = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.upsertPresence(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        readBody(presenceSchema, req.body),
      ),
    );
  };

  revisions = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.revisions(actorOf(req), this.workspace(req), this.board(req)));
  };

  addRevision = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addRevision(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        readBody(revisionSchema, req.body),
      ),
    );
  };

  assumptions = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.assumptions(actorOf(req), this.workspace(req), this.board(req)));
  };

  addAssumption = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addAssumption(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        readBody(assumptionSchema, req.body),
      ),
    );
  };

  patchAssumption = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.patchAssumption(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.assumptionId, 'assumptionId'),
        readBody(patchAssumptionSchema, req.body),
      ),
    );
  };

  removeAssumption = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeAssumption(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.assumptionId, 'assumptionId'),
      ),
    );
  };

  facilitation = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.facilitation(actorOf(req), this.workspace(req), this.board(req)));
  };

  addFacilitation = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addFacilitation(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        readBody(facilitationSchema, req.body),
      ),
    );
  };

  patchFacilitation = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.patchFacilitation(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.facilitationId, 'facilitationId'),
        readBody(patchFacilitationSchema, req.body),
      ),
    );
  };

  vote = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.vote(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.facilitationId, 'facilitationId'),
        readBody(voteSchema, req.body),
      ),
    );
  };

  shareLinks = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.shareLinks(actorOf(req), this.workspace(req), this.board(req)));
  };

  addShareLink = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addShareLink(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        readBody(shareLinkSchema, req.body),
      ),
    );
  };

  removeShareLink = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeShareLink(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.linkId, 'linkId'),
      ),
    );
  };

  publicShare = async (req: Request, res: Response): Promise<void> => {
    const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
    if (!token) throw new AppError('VALIDATION_FAILED', 'Missing token', 400);
    this.ok(res, await this.whiteboards.publicShare(token));
  };

  publicSave = async (req: Request, res: Response): Promise<void> => {
    const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
    if (!token) throw new AppError('VALIDATION_FAILED', 'Missing token', 400);
    this.ok(res, await this.whiteboards.publicSave(token, readBody(shareDocumentSchema, req.body).document));
  };

  startVideo = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.whiteboards.startVideo(actorOf(req), this.workspace(req), this.board(req)));
  };

  currentVideo = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.currentVideo(actorOf(req), this.workspace(req), this.board(req)));
  };

  exports = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.exports(actorOf(req), this.workspace(req), this.board(req)));
  };

  addExport = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addExport(actorOf(req), this.workspace(req), this.board(req), readBody(exportSchema, req.body)),
    );
  };

  diagramSources = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.diagramSources(actorOf(req), this.workspace(req), this.board(req)));
  };

  addDiagramSource = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addDiagramSource(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        readBody(diagramSourceSchema, req.body),
      ),
    );
  };

  patchDiagramSource = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.patchDiagramSource(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.sourceId, 'sourceId'),
        readBody(patchDiagramSourceSchema, req.body),
      ),
    );
  };

  removeDiagramSource = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeDiagramSource(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.sourceId, 'sourceId'),
      ),
    );
  };

  imports = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.imports(actorOf(req), this.workspace(req), this.board(req)));
  };

  addImport = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addImport(actorOf(req), this.workspace(req), this.board(req), readBody(importSchema, req.body)),
    );
  };

  templates = async (req: Request, res: Response): Promise<void> => {
    const category = typeof req.query.category === 'string' ? req.query.category : null;
    this.ok(res, await this.whiteboards.templates(actorOf(req), this.workspace(req), category));
  };

  addTemplate = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addTemplate(actorOf(req), this.workspace(req), readBody(templateSchema, req.body)),
    );
  };

  removeTemplate = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeTemplate(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.templateId, 'templateId'),
      ),
    );
  };

  integrations = async (req: Request, res: Response): Promise<void> => {
    const boardId = typeof req.query.whiteboardId === 'string' ? req.query.whiteboardId : null;
    this.ok(res, await this.whiteboards.integrations(actorOf(req), this.workspace(req), boardId));
  };

  addIntegration = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addIntegration(actorOf(req), this.workspace(req), readBody(integrationSchema, req.body)),
    );
  };

  patchIntegration = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.patchIntegration(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.integrationId, 'integrationId'),
        readBody(patchIntegrationSchema, req.body),
      ),
    );
  };

  removeIntegration = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeIntegration(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.integrationId, 'integrationId'),
      ),
    );
  };

  invites = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.whiteboards.invites(actorOf(req), this.workspace(req), this.board(req)));
  };

  addInvite = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.whiteboards.addInvite(actorOf(req), this.workspace(req), this.board(req), readBody(inviteSchema, req.body)),
    );
  };

  removeInvite = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.whiteboards.removeInvite(
        actorOf(req),
        this.workspace(req),
        this.board(req),
        parseUuidParam(req.params.inviteId, 'inviteId'),
      ),
    );
  };

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  private board(req: Request): string {
    return parseUuidParam(req.params.whiteboardId, 'whiteboardId');
  }
}
