import type { Request, Response } from 'express';
import type { ZodType } from 'zod';

import {
  addChannelMemberSchema,
  channelMemberPrefsSchema,
  createFollowUpSchema,
  createChannelSchema,
  patchChannelSchema,
  patchChannelMemberSchema,
  patchFollowUpSchema,
  markReadSchema,
  patchMessageSchema,
  postMessageSchema,
  reactionSchema,
  saveMessageSchema,
  upsertDraftSchema,
} from '../dtos/workspace-chat.schema.js';
import { AppError } from '../errors/app-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import type { WorkspaceChatService } from '../services/workspace-chat.service.js';
import { BaseController } from './base.controller.js';

function readBody<T>(schema: ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid input';
    throw new AppError('VALIDATION_FAILED', message, 400);
  }
  return parsed.data;
}

export class WorkspaceChatController extends BaseController {
  constructor(private readonly chat: WorkspaceChatService) {
    super();
  }

  listChannels = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const data = await this.chat.listChannels(actorOf(req), workspaceId);
    this.ok(res, data);
  };

  createChannel = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const body = readBody(createChannelSchema, req.body);
    const data = await this.chat.createChannel(actorOf(req), workspaceId, body);
    this.created(res, data);
  };

  listMessages = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const threadRootId = typeof req.query.threadRootId === 'string' ? req.query.threadRootId : null;
    const contentType = typeof req.query.contentType === 'string' ? req.query.contentType : null;
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 100);
    const data = await this.chat.listMessages(actorOf(req), workspaceId, channelId, {
      cursor,
      limit,
      threadRootId,
      contentType,
    });
    this.ok(res, data);
  };

  postMessage = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const body = readBody(postMessageSchema, req.body);
    const data = await this.chat.postMessage(actorOf(req), workspaceId, channelId, body);
    this.created(res, data);
  };

  markRead = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const body = readBody(markReadSchema, req.body);
    const data = await this.chat.markRead(actorOf(req), workspaceId, channelId, body.messageId);
    this.ok(res, data);
  };

  listMembers = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const data = await this.chat.listMembers(actorOf(req), workspaceId);
    this.ok(res, data);
  };

  listChannelMembers = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const data = await this.chat.listChannelMembers(actorOf(req), workspaceId, channelId);
    this.ok(res, data);
  };

  addChannelMember = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const body = readBody(addChannelMemberSchema, req.body);
    const data = await this.chat.addChannelMember(
      actorOf(req),
      workspaceId,
      channelId,
      body.userId,
      body.role,
    );
    this.created(res, data);
  };

  removeChannelMember = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const userId = parseUuidParam(req.params.userId, 'userId');
    const data = await this.chat.removeChannelMember(actorOf(req), workspaceId, channelId, userId);
    this.ok(res, data);
  };

  patchChannelMember = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const userId = parseUuidParam(req.params.userId, 'userId');
    const body = readBody(patchChannelMemberSchema, req.body);
    const data = await this.chat.patchChannelMemberRole(
      actorOf(req),
      workspaceId,
      channelId,
      userId,
      body.role,
    );
    this.ok(res, data);
  };

  inboxSummary = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const data = await this.chat.inboxSummary(actorOf(req), workspaceId);
    this.ok(res, data);
  };

  toggleReaction = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const messageId = parseUuidParam(req.params.messageId, 'messageId');
    const body = readBody(reactionSchema, req.body);
    const data = await this.chat.toggleReaction(actorOf(req), workspaceId, messageId, body.emoji);
    this.ok(res, data);
  };

  patchMessage = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const messageId = parseUuidParam(req.params.messageId, 'messageId');
    const body = readBody(patchMessageSchema, req.body);
    const data = await this.chat.patchMessage(actorOf(req), workspaceId, messageId, body.content);
    this.ok(res, data);
  };

  deleteMessage = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const messageId = parseUuidParam(req.params.messageId, 'messageId');
    const data = await this.chat.deleteMessage(actorOf(req), workspaceId, messageId);
    this.ok(res, data);
  };

  listSaved = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 100);
    const data = await this.chat.listSaved(actorOf(req), workspaceId, limit);
    this.ok(res, data);
  };

  saveMessage = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const body = readBody(saveMessageSchema, req.body);
    const data = await this.chat.saveMessage(actorOf(req), workspaceId, body.messageId);
    this.ok(res, data);
  };

  unsaveMessage = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const messageId =
      typeof req.query.messageId === 'string' ? parseUuidParam(req.query.messageId, 'messageId') : null;
    if (!messageId) throw new AppError('VALIDATION_FAILED', 'messageId required', 400);
    const data = await this.chat.unsaveMessage(actorOf(req), workspaceId, messageId);
    this.ok(res, data);
  };

  listMentions = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 100);
    const data = await this.chat.listMentions(actorOf(req), workspaceId, limit);
    this.ok(res, data);
  };

  listReactionsInbox = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 100);
    const data = await this.chat.listReactionsInbox(actorOf(req), workspaceId, limit);
    this.ok(res, data);
  };

  searchMessages = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = Math.min(Number(req.query.limit ?? 30) || 30, 50);
    const data = await this.chat.searchMessages(actorOf(req), workspaceId, q, limit);
    this.ok(res, data);
  };

  updateChannelPrefs = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const body = readBody(channelMemberPrefsSchema, req.body);
    const data = await this.chat.updateChannelPrefs(actorOf(req), workspaceId, channelId, body);
    this.ok(res, data);
  };

  upsertDraft = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const body = readBody(upsertDraftSchema, req.body);
    const data = await this.chat.upsertDraft(actorOf(req), workspaceId, body.channelId, body.body);
    this.ok(res, data);
  };

  getDraft = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const data = await this.chat.getDraft(actorOf(req), workspaceId, channelId);
    this.ok(res, data);
  };

  listDrafts = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const limit = Math.min(Number(req.query.limit ?? 30) || 30, 50);
    const data = await this.chat.listDrafts(actorOf(req), workspaceId, limit);
    this.ok(res, data);
  };

  clearDraft = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const draftId = parseUuidParam(req.params.draftId, 'draftId');
    const data = await this.chat.clearDraft(actorOf(req), workspaceId, draftId);
    this.ok(res, data);
  };

  patchChannel = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const channelId = parseUuidParam(req.params.channelId, 'channelId');
    const body = readBody(patchChannelSchema, req.body);
    const data = await this.chat.patchChannel(actorOf(req), workspaceId, channelId, {
      topic: body.topic,
      isArchived: body.isArchived,
    });
    this.ok(res, data);
  };

  listFollowUps = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const scope = req.query.scope === 'created' ? 'created' : 'assigned';
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 100);
    const data = await this.chat.listFollowUps(actorOf(req), workspaceId, scope, status, limit);
    this.ok(res, data);
  };

  createFollowUp = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const body = readBody(createFollowUpSchema, req.body);
    const data = await this.chat.createFollowUp(actorOf(req), workspaceId, {
      title: body.title,
      note: body.note,
      channelId: body.channelId,
      messageId: body.messageId,
      assigneeUserId: body.assigneeUserId,
      dueAt: body.dueAt,
      linkedTaskId: body.linkedTaskId,
      linkedProjectId: body.linkedProjectId,
    });
    this.created(res, data);
  };

  patchFollowUp = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const followUpId = parseUuidParam(req.params.followUpId, 'followUpId');
    const body = readBody(patchFollowUpSchema, req.body);
    const data = await this.chat.patchFollowUp(actorOf(req), workspaceId, followUpId, body);
    this.ok(res, data);
  };

  searchLinkTargets = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = Math.min(Number(req.query.limit ?? 12) || 12, 25);
    const data = await this.chat.searchLinkTargets(actorOf(req), workspaceId, q, limit);
    this.ok(res, data);
  };
}
