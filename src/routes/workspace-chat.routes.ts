import { Router } from 'express';

import type { WorkspaceChatController } from '../controllers/workspace-chat.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

export class WorkspaceChatRoutes {
  readonly router: Router;

  constructor(
    controller: WorkspaceChatController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();

    this.router.use(requireAuth.handler);
    const read = permit.require('work.chat', AccessLevel.READ).handler;
    const write = permit.require('work.chat', AccessLevel.WRITE).handler;
    const update = permit.require('work.chat', AccessLevel.UPDATE).handler;
    const remove = permit.require('work.chat', AccessLevel.DELETE).handler;

    const base = '/workspaces/:workspaceId/chat';

    this.router.get(`${base}/channels`, read, controller.listChannels);
    this.router.post(`${base}/channels`, write, controller.createChannel);
    this.router.patch(`${base}/channels/:channelId`, update, controller.patchChannel);
    this.router.get(`${base}/channels/:channelId/messages`, read, controller.listMessages);
    this.router.post(`${base}/channels/:channelId/messages`, write, controller.postMessage);
    this.router.post(`${base}/channels/:channelId/read`, update, controller.markRead);
    this.router.get(`${base}/members`, read, controller.listMembers);
    this.router.get(`${base}/inbox-summary`, read, controller.inboxSummary);
    this.router.get(`${base}/saved`, read, controller.listSaved);
    this.router.post(`${base}/saved`, update, controller.saveMessage);
    this.router.delete(`${base}/saved`, update, controller.unsaveMessage);
    this.router.get(`${base}/mentions`, read, controller.listMentions);
    this.router.get(`${base}/reactions-inbox`, read, controller.listReactionsInbox);
    this.router.get(`${base}/search`, read, controller.searchMessages);
    this.router.get(`${base}/channels/:channelId/members`, read, controller.listChannelMembers);
    this.router.post(`${base}/channels/:channelId/members`, update, controller.addChannelMember);
    this.router.patch(`${base}/channels/:channelId/members/me`, update, controller.updateChannelPrefs);
    this.router.patch(
      `${base}/channels/:channelId/members/:userId`,
      update,
      controller.patchChannelMember,
    );
    this.router.delete(
      `${base}/channels/:channelId/members/:userId`,
      update,
      controller.removeChannelMember,
    );
    this.router.put(`${base}/drafts`, write, controller.upsertDraft);
    this.router.get(`${base}/drafts`, read, controller.listDrafts);
    this.router.get(`${base}/channels/:channelId/draft`, read, controller.getDraft);
    this.router.delete(`${base}/drafts/:draftId`, remove, controller.clearDraft);
    this.router.get(`${base}/follow-ups`, read, controller.listFollowUps);
    this.router.post(`${base}/follow-ups`, write, controller.createFollowUp);
    this.router.patch(`${base}/follow-ups/:followUpId`, update, controller.patchFollowUp);
    this.router.get(`${base}/link-search`, read, controller.searchLinkTargets);
    this.router.post(`${base}/messages/:messageId/reactions`, update, controller.toggleReaction);
    this.router.patch(`${base}/messages/:messageId`, update, controller.patchMessage);
    this.router.delete(`${base}/messages/:messageId`, remove, controller.deleteMessage);
  }
}
