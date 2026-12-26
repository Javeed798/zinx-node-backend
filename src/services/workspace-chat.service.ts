import { randomUUID } from 'node:crypto';

import { AppError } from '../errors/app-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { workspaceDirectChannelSlug } from '../lib/chat-access.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { WorkspaceChatRepository } from '../repositories/workspace-chat.repository.js';
import {
  emitChatMessage,
  emitChatMessageDeleted,
  emitChatMessageUpdated,
  emitChatReactions,
  emitChatThreadRoot,
  emitUserChatNotice,
} from '../realtime/chat-realtime-emit.js';
import type { PeopleNotifier } from './people/people-notifier.js';
import type { AutomationService } from './automation.service.js';
import type { Actor } from '../types/actor.js';

type SerializedMessage = Record<string, unknown>;

type CallActivity = { callEvent: 'started' | 'joined' | 'ended' | 'missed' | 'declined'; mode: 'voice' | 'video'; durationSec?: number; callId?: string };

const CALL_EVENTS = new Set(['started', 'joined', 'ended', 'missed', 'declined']);

function callActivity(metadata: unknown): CallActivity | null {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const m = metadata as Record<string, unknown>;
  if (typeof m.callEvent !== 'string' || !CALL_EVENTS.has(m.callEvent)) return null;
  if (m.mode !== 'voice' && m.mode !== 'video') return null;
  const durationSec = typeof m.durationSec === 'number' && Number.isFinite(m.durationSec) && m.durationSec >= 0
    ? Math.min(Math.round(m.durationSec), 86_400)
    : undefined;
  const callId = typeof m.callId === 'string' ? m.callId.slice(0, 100) : undefined;
  return { callEvent: m.callEvent as CallActivity['callEvent'], mode: m.mode, durationSec, callId };
}

function callActivityText(call: CallActivity, who: string): string {
  const kind = call.mode === 'video' ? 'Video call' : 'Voice call';
  const noun = call.mode === 'video' ? 'video' : 'voice';
  switch (call.callEvent) {
    case 'started':
      return `${who} started a ${noun} call`;
    case 'joined':
      return `${who} joined the ${noun} call`;
    case 'declined':
      return `${who} declined the ${noun} call`;
    case 'missed':
      return `${kind} · no answer`;
    case 'ended': {
      const sec = call.durationSec ?? 0;
      if (sec <= 0) return `${kind} ended`;
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      return `${kind} ended · ${sec < 60 ? `${sec}s` : r > 0 ? `${m}m ${r}s` : `${m}m`}`;
    }
  }
}

export class WorkspaceChatService {
  private readonly chat = new WorkspaceChatRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly notifier: PeopleNotifier | null = null,
    private readonly automations: AutomationService | null = null,
  ) {}

  async isWorkspaceMember(workspaceId: string, userId: string): Promise<boolean> {
    return this.sql.read((tx) => this.chat.isWorkspaceMember(tx, workspaceId, userId));
  }

  async isChannelMember(workspaceId: string, channelId: string, userId: string): Promise<boolean> {
    return this.sql.read((tx) => this.chat.isChannelMember(tx, workspaceId, channelId, userId));
  }

  displayName(userId: string): Promise<string | null> {
    return this.sql.read((tx) => this.chat.displayName(tx, userId));
  }

  channelAudience(channelId: string) {
    return this.sql.read((tx) => this.chat.channelAudience(tx, channelId));
  }

  async listChannels(actor: Actor, workspaceId: string) {
    const needsSeed = await this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return (await this.chat.countChannels(tx, workspaceId)) === 0;
    });
    if (needsSeed) {
      await this.sql.run(async (tx) => {
        await this.requireMember(tx, actor, workspaceId);
        if ((await this.chat.countChannels(tx, workspaceId)) === 0) {
          await this.ensureGeneralChannel(tx, workspaceId, actor.userId);
        }
      });
    }

    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.chat.listChannelsForUser(tx, workspaceId, actor.userId);
      const channels = await Promise.all(
        rows.map(async (c) => {
          const since = c.lastReadAt ? new Date(c.lastReadAt) : new Date(0);
          const unreadApprox = await this.chat.countUnread(tx, c.id, actor.userId, since);
          return { ...c, unreadApprox };
        }),
      );
      return { channels };
    });
  }

  async createChannel(
    actor: Actor,
    workspaceId: string,
    body:
      | {
          type: 'CHANNEL';
          name: string;
          slug: string;
          topic?: string;
          isPrivate?: boolean;
          teamId?: string;
          memberUserIds?: string[];
        }
      | { type: 'DIRECT'; peerUserId: string },
  ) {
    const result = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      let systemMessage: SerializedMessage | null = null;
      if (body.type === 'CHANNEL') {
        if (await this.chat.slugExists(tx, workspaceId, body.slug)) {
          throw new AppError('CONFLICT', 'Slug already in use', 409);
        }
        const id = randomUUID();
        const groupMembers = body.memberUserIds?.length
          ? [...new Set([actor.userId, ...body.memberUserIds])]
          : null;
        const isPrivate = Boolean(body.isPrivate || groupMembers || body.teamId);
        let teamId: string | null = body.teamId ?? null;
        if (teamId && !(await this.chat.teamInWorkspace(tx, workspaceId, teamId))) {
          throw new AppError('VALIDATION_FAILED', 'Team not found in workspace', 400);
        }
        await this.chat.createChannel(tx, {
          id,
          workspaceId,
          type: 'CHANNEL',
          name: body.name,
          slug: body.slug,
          topic: body.topic?.trim() || null,
          createdById: actor.userId,
          isPrivate,
          teamId,
        });
        let memberIds: string[] = [];
        if (teamId) {
          memberIds = await this.chat.listTeamMemberUserIds(tx, teamId);
        } else if (groupMembers) {
          memberIds = groupMembers;
          for (const uid of memberIds) {
            if (!(await this.chat.isWorkspaceMember(tx, workspaceId, uid))) {
              throw new AppError('VALIDATION_FAILED', 'All group members must be in the workspace', 400);
            }
          }
        } else if (isPrivate) {
          memberIds = [actor.userId];
        } else {
          memberIds = await this.chat.listWorkspaceMemberIds(tx, workspaceId);
        }
        const uniqueMembers = [...new Set([actor.userId, ...memberIds])];
        for (const memberId of uniqueMembers) {
          await this.chat.addChannelMember(
            tx,
            id,
            memberId,
            memberId === actor.userId ? 'ADMIN' : 'MEMBER',
          );
        }
        const creatorName = (await this.chat.displayName(tx, actor.userId))?.trim() || 'Someone';
        systemMessage = await this.insertSystemMessageInTx(
          tx,
          actor,
          workspaceId,
          id,
          `${creatorName} created this channel`,
          { memberEvent: 'channel_created' },
        );
        return { channel: { id, slug: body.slug, type: 'CHANNEL' as const }, systemMessage };
      }

      const peerUserId = body.peerUserId;
      if (peerUserId === actor.userId) {
        throw new AppError('VALIDATION_FAILED', 'Invalid peer', 400);
      }
      const peerOk = await this.chat.isWorkspaceMember(tx, workspaceId, peerUserId);
      if (!peerOk) {
        throw new AppError('FORBIDDEN', 'Both users must be workspace members', 403);
      }
      const slug = workspaceDirectChannelSlug(actor.userId, peerUserId);
      const existing = await this.chat.findChannelBySlug(tx, workspaceId, slug);
      if (existing) {
        return { channel: { id: existing.id, slug: existing.slug, type: existing.type }, systemMessage: null };
      }
      const [myName, peerName] = await Promise.all([
        this.chat.displayName(tx, actor.userId),
        this.chat.displayName(tx, peerUserId),
      ]);
      const id = randomUUID();
      await this.chat.createChannel(tx, {
        id,
        workspaceId,
        type: 'DIRECT',
        name: `${myName ?? 'You'} · ${peerName ?? 'Teammate'}`,
        slug,
        topic: null,
        createdById: actor.userId,
      });
      await this.chat.addChannelMember(tx, id, actor.userId, 'MEMBER');
      await this.chat.addChannelMember(tx, id, peerUserId, 'MEMBER');
      return { channel: { id, slug, type: 'DIRECT' as const }, systemMessage: null };
    });
    if (result.systemMessage) {
      emitChatMessage(workspaceId, result.channel.id, result.systemMessage);
    }
    return { channel: result.channel };
  }

  async listMessages(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    query: {
      cursor: string | null;
      limit: number;
      threadRootId: string | null;
      contentType: string | null;
    },
  ) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);

      const ids = await this.chat.listMessages(tx, channelId, {
        limit: query.limit,
        cursor: query.cursor,
        threadRootId: query.threadRootId,
        contentType: query.contentType,
      });
      const ordered = query.threadRootId ? ids : [...ids].reverse();
      const messages = await this.serializeMessages(
        tx,
        workspaceId,
        ordered.map((r) => r.id),
        actor.userId,
      );
      const nextCursor = !query.threadRootId && ids.length === query.limit ? ids[ids.length - 1]?.id : null;
      return { messages, nextCursor };
    });
  }

  async postMessage(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    body: {
      content: string;
      contentType: string;
      title?: string | null;
      metadata?: unknown;
      parentId?: string | null;
      mentionUserIds: string[];
      links: { entityType: string; entityId: string; label?: string }[];
      attachmentFileIds?: string[];
    },
  ) {
    const result = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);

      const attachmentIds = [...new Set(body.attachmentFileIds ?? [])];
      let metadata: unknown = body.metadata ?? null;
      let attachmentFallback = '';
      if (attachmentIds.length > 0) {
        const files = await this.chat.loadStorageFilesForChat(tx, workspaceId, attachmentIds);
        if (files.length !== attachmentIds.length) {
          throw new AppError('VALIDATION_FAILED', 'One or more attachments were not found', 400);
        }
        attachmentFallback =
          files.length === 1
            ? `Shared ${files[0]!.fileName}`
            : `Shared ${files.length} files`;
        const base =
          metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
            ? (metadata as Record<string, unknown>)
            : {};
        metadata = {
          ...base,
          attachments: files.map((f) => ({
            fileId: f.id,
            fileName: f.fileName,
            mimeType: f.mimeType,
            sizeBytes: f.sizeBytes,
            category: f.category,
          })),
        };
      }

      const uniqueMentions = [...new Set(body.mentionUserIds)];
      for (const uid of uniqueMentions) {
        if (!(await this.chat.isWorkspaceMember(tx, workspaceId, uid))) {
          throw new AppError('VALIDATION_FAILED', 'Invalid mention', 400);
        }
      }
      await this.assertLinks(tx, workspaceId, body.links);

      let threadRootId: string | null = null;
      if (body.parentId) {
        const parent = await this.chat.getParentMessage(tx, channelId, body.parentId);
        if (!parent) throw new AppError('VALIDATION_FAILED', 'Parent message not found', 400);
        threadRootId = parent.threadRootId ?? parent.id;
      }

      let content = body.content.trim() || attachmentFallback;
      if (body.contentType === 'SYSTEM') {
        const call = callActivity(metadata);
        if (call === null) {
          throw new AppError('VALIDATION_FAILED', 'Only call activity can be posted as a system message', 422);
        }
        const [me] = await tx.query<{ name: string }>(
          `SELECT trim(first_name || ' ' || last_name) AS name FROM core_users WHERE id = $1`,
          [actor.userId],
        );
        content = callActivityText(call, me?.name || 'Someone');
        metadata = { ...call, who: me?.name ?? null };
      }

      const id = randomUUID();
      await this.chat.insertMessage(tx, {
        id,
        channelId,
        authorId: actor.userId,
        content,
        contentType: body.contentType,
        title: body.title ?? null,
        metadata,
        parentId: body.parentId ?? null,
        threadRootId,
      });
      if (uniqueMentions.length > 0) {
        await this.chat.insertMentions(tx, id, uniqueMentions);
      }
      const linkRows = await this.resolveLinkLabels(tx, workspaceId, body.links);
      if (linkRows.length > 0) {
        await this.chat.insertLinks(tx, id, linkRows);
      }
      if (threadRootId) {
        await this.chat.updateThreadRootLastReply(tx, threadRootId);
      }
      await this.chat.touchChannelActivity(tx, channelId);

      const [message] = await this.serializeMessages(tx, workspaceId, [id], actor.userId);
      if (!message) throw new NotFoundError('Message', id);
      const audience = await this.chat.channelAudience(tx, channelId);
      const mentionIds = new Set(uniqueMentions);
      const recipients = (audience?.members ?? []).filter((member) => {
        if (member.userId === actor.userId) return false;
        if (audience?.type === 'DIRECT') return !member.muted;
        return mentionIds.has(member.userId);
      });
      const author = (message.author ?? null) as { name?: string | null } | null;
      const authorName = author?.name?.trim() || 'Someone';
      const preview = String(message.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);
      const actionUrl = actor.organizationId
        ? `/org/${actor.organizationId}/w/${workspaceId}/work/chat?channelId=${channelId}&messageId=${id}`
        : null;
      if (this.notifier && actionUrl) {
        for (const member of recipients) {
          await this.notifier.notify(tx, {
            userId: member.userId,
            workspaceId,
            actorId: actor.userId,
            kind: audience?.type === 'DIRECT' ? 'chat.direct' : 'chat.mention',
            title: audience?.type === 'DIRECT' ? authorName : `${authorName} mentioned you`,
            body: preview,
            actionUrl,
            metadata: { channelId, messageId: id, channelType: audience?.type ?? 'CHANNEL' },
          });
        }
      }
      return {
        message,
        threadRootId,
        notices: recipients.map((member) => ({
          userId: member.userId,
          channelType: audience?.type ?? 'CHANNEL',
          channelName: audience?.name ?? 'Chat',
          authorName,
          preview,
          actionUrl: actionUrl ?? '',
        })),
      };
    });

    emitChatMessage(workspaceId, channelId, result.message);
    for (const notice of result.notices) {
      if (!notice.actionUrl) continue;
      emitUserChatNotice(notice.userId, {
        workspaceId,
        channelId,
        channelType: notice.channelType,
        channelName: notice.channelName,
        messageId: String(result.message.id ?? ''),
        authorName: notice.authorName,
        preview: notice.preview,
        actionUrl: notice.actionUrl,
      });
    }
    if (result.threadRootId) {
      const root = await this.sql.read(async (tx) => {
        const rows = await this.serializeMessages(tx, workspaceId, [result.threadRootId!], actor.userId);
        return rows[0];
      });
      if (root) emitChatThreadRoot(workspaceId, channelId, root);
    }
    void this.automations
      ?.dispatchAppEvent(workspaceId, 'work.chat.message_created', {
        channelId,
        message: result.message,
        authorId: actor.userId,
      })
      .catch(() => undefined);
    return { message: result.message };
  }

  async markRead(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    messageId: string | null | undefined,
  ) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      await this.chat.markRead(tx, channelId, actor.userId, messageId ?? null);
    });
    return { ok: true };
  }

  async toggleReaction(actor: Actor, workspaceId: string, messageId: string, emoji: string) {
    const channelId = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.messageChannel(tx, workspaceId, messageId);
      if (!meta) throw new NotFoundError('Message', messageId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, meta.channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', meta.channelId);
      await this.chat.toggleReaction(tx, messageId, actor.userId, emoji);
      return meta.channelId;
    });

    const reactions = await this.sql.read(async (tx) => {
      const map = await this.chat.loadReactionsForMessages(tx, [messageId]);
      return map.get(messageId) ?? [];
    });
    emitChatReactions(workspaceId, channelId, messageId, reactions);
    return { reactions };
  }

  async patchMessage(actor: Actor, workspaceId: string, messageId: string, content: string) {
    const channelId = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.messageChannel(tx, workspaceId, messageId);
      if (!meta) throw new NotFoundError('Message', messageId);
      if (meta.authorId !== actor.userId) throw new AppError('FORBIDDEN', 'Not your message', 403);
      const updated = await this.chat.patchMessage(tx, messageId, actor.userId, content);
      if (!updated) throw new NotFoundError('Message', messageId);
      return meta.channelId;
    });
    const [message] = await this.sql.read((tx) =>
      this.serializeMessages(tx, workspaceId, [messageId], actor.userId),
    );
    emitChatMessageUpdated(workspaceId, channelId, message);
    return { message };
  }

  async deleteMessage(actor: Actor, workspaceId: string, messageId: string) {
    const info = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.messageChannel(tx, workspaceId, messageId);
      if (!meta) throw new NotFoundError('Message', messageId);
      if (meta.authorId !== actor.userId) throw new AppError('FORBIDDEN', 'Not your message', 403);
      const parent = await tx.query<{ threadRootId: string | null; parentId: string | null }>(
        `SELECT thread_root_id AS "threadRootId", parent_id AS "parentId"
           FROM workspace_chat_messages WHERE id = $1`,
        [messageId],
      );
      const deleted = await this.chat.softDeleteMessage(tx, messageId, actor.userId);
      if (!deleted) throw new NotFoundError('Message', messageId);
      return {
        channelId: meta.channelId,
        threadRootId: parent[0]?.threadRootId ?? null,
        wasRoot: parent[0]?.parentId == null,
      };
    });
    emitChatMessageDeleted(workspaceId, info.channelId, {
      messageId,
      threadRootId: info.threadRootId,
      wasRoot: info.wasRoot,
    });
    return { ok: true };
  }

  async listMembers(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const members = await this.chat.listWorkspaceMembers(tx, workspaceId);
      return { members };
    });
  }

  async listChannelMembers(actor: Actor, workspaceId: string, channelId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const meta = await this.chat.getChannelMeta(tx, workspaceId, channelId);
      if (!meta || meta.type === 'DIRECT') {
        throw new AppError('VALIDATION_FAILED', 'Not a channel', 400);
      }
      const members = await this.chat.listChannelMembers(tx, channelId);
      const myRole =
        members.find((m) => m.userId === actor.userId)?.role === 'ADMIN' ? 'ADMIN' : 'MEMBER';
      return { members, myRole, isPrivate: meta.isPrivate };
    });
  }

  async addChannelMember(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    userId: string,
    role: 'MEMBER' | 'ADMIN',
  ) {
    const systemMessage = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.getChannelMeta(tx, workspaceId, channelId);
      if (!meta || meta.type === 'DIRECT') throw new NotFoundError('Channel', channelId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const admin = await this.chat.channelAdmin(tx, channelId, actor.userId);
      if (!admin && !actor.isOrgAdmin && !actor.isSuper) {
        throw new AppError('FORBIDDEN', 'Only channel admins can add members', 403);
      }
      if (!(await this.chat.isWorkspaceMember(tx, workspaceId, userId))) {
        throw new AppError('VALIDATION_FAILED', 'User must be a workspace member', 400);
      }
      await this.chat.addChannelMember(tx, channelId, userId, role);
      const [actorName, targetName] = await Promise.all([
        this.chat.displayName(tx, actor.userId),
        this.chat.displayName(tx, userId),
      ]);
      const actorLabel = actorName?.trim() || 'Someone';
      const targetLabel = targetName?.trim() || 'Someone';
      const content =
        actor.userId === userId
          ? `${targetLabel} joined the channel`
          : `${actorLabel} added ${targetLabel} to the channel`;
      return this.insertSystemMessageInTx(tx, actor, workspaceId, channelId, content, {
        memberEvent: actor.userId === userId ? 'joined' : 'added',
        targetUserId: userId,
      });
    });
    emitChatMessage(workspaceId, channelId, systemMessage);
    return { ok: true };
  }

  async removeChannelMember(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    targetUserId: string,
  ) {
    const systemMessage = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.getChannelMeta(tx, workspaceId, channelId);
      if (!meta || meta.type === 'DIRECT') throw new NotFoundError('Channel', channelId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const self = targetUserId === actor.userId;
      if (!self) {
        const admin = await this.chat.channelAdmin(tx, channelId, actor.userId);
        if (!admin && !actor.isOrgAdmin && !actor.isSuper) {
          throw new AppError('FORBIDDEN', 'Only channel admins can remove members', 403);
        }
      } else if (await this.chat.channelAdmin(tx, channelId, actor.userId)) {
        const admins = await this.chat.countChannelAdmins(tx, channelId);
        if (admins <= 1) {
          throw new AppError('VALIDATION_FAILED', 'Promote another admin before leaving', 400);
        }
      }
      const [actorName, targetName] = await Promise.all([
        this.chat.displayName(tx, actor.userId),
        this.chat.displayName(tx, targetUserId),
      ]);
      const actorLabel = actorName?.trim() || 'Someone';
      const targetLabel = targetName?.trim() || 'Someone';
      const content = self
        ? `${targetLabel} left the channel`
        : `${actorLabel} removed ${targetLabel} from the channel`;
      const message = await this.insertSystemMessageInTx(tx, actor, workspaceId, channelId, content, {
        memberEvent: self ? 'left' : 'removed',
        targetUserId,
      });
      const removed = await this.chat.removeChannelMember(tx, channelId, targetUserId);
      if (!removed) throw new NotFoundError('Member', targetUserId);
      return message;
    });
    emitChatMessage(workspaceId, channelId, systemMessage);
    return { ok: true };
  }

  async patchChannelMemberRole(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    targetUserId: string,
    role: 'MEMBER' | 'ADMIN',
  ) {
    const systemMessage = await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.getChannelMeta(tx, workspaceId, channelId);
      if (!meta || meta.type === 'DIRECT') throw new NotFoundError('Channel', channelId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const admin = await this.chat.channelAdmin(tx, channelId, actor.userId);
      if (!admin && !actor.isOrgAdmin && !actor.isSuper) {
        throw new AppError('FORBIDDEN', 'Only channel admins can change roles', 403);
      }
      if (!(await this.chat.isChannelMember(tx, workspaceId, channelId, targetUserId))) {
        throw new NotFoundError('Member', targetUserId);
      }
      if (role === 'MEMBER' && (await this.chat.channelAdmin(tx, channelId, targetUserId))) {
        const admins = await this.chat.countChannelAdmins(tx, channelId);
        if (admins <= 1) {
          throw new AppError('VALIDATION_FAILED', 'Promote another admin before demoting', 400);
        }
      }
      const updated = await this.chat.updateChannelMemberRole(tx, channelId, targetUserId, role);
      if (!updated) throw new NotFoundError('Member', targetUserId);
      const [actorName, targetName] = await Promise.all([
        this.chat.displayName(tx, actor.userId),
        this.chat.displayName(tx, targetUserId),
      ]);
      const actorLabel = actorName?.trim() || 'Someone';
      const targetLabel = targetName?.trim() || 'Someone';
      const content =
        role === 'ADMIN'
          ? `${actorLabel} made ${targetLabel} a channel admin`
          : `${actorLabel} changed ${targetLabel} to a member`;
      return this.insertSystemMessageInTx(tx, actor, workspaceId, channelId, content, {
        memberEvent: role === 'ADMIN' ? 'role_admin' : 'role_member',
        targetUserId,
      });
    });
    emitChatMessage(workspaceId, channelId, systemMessage);
    return { ok: true };
  }

  async inboxSummary(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const unreadChannels = await this.chat.inboxUnreadChannelCount(tx, workspaceId, actor.userId);
      const mentions = await this.chat.countUnreadMentions(tx, workspaceId, actor.userId);
      const reactions = await this.chat.countUnreadReactionsOnMyMessages(tx, workspaceId, actor.userId);
      const followUpsOpen = await this.chat.countOpenFollowUps(tx, workspaceId, actor.userId);
      const drafts = await this.chat.countDrafts(tx, workspaceId, actor.userId);
      return {
        unreadChannels,
        mentions,
        reactions,
        followUpsOpen,
        drafts,
      };
    });
  }

  async saveMessage(actor: Actor, workspaceId: string, messageId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const meta = await this.chat.messageChannel(tx, workspaceId, messageId);
      if (!meta) throw new NotFoundError('Message', messageId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, meta.channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', meta.channelId);
      await this.chat.upsertSavedMessage(tx, workspaceId, actor.userId, messageId, randomUUID());
    });
    return { ok: true };
  }

  async unsaveMessage(actor: Actor, workspaceId: string, messageId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.chat.deleteSavedMessage(tx, workspaceId, actor.userId, messageId);
    });
    return { ok: true };
  }

  async listSaved(actor: Actor, workspaceId: string, limit: number) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.chat.listSavedInbox(tx, workspaceId, actor.userId, limit);
      const messages = await this.serializeMessages(
        tx,
        workspaceId,
        rows.map((r) => r.messageId),
        actor.userId,
      );
      return {
        items: rows.map((r, i) => ({
          savedAt: r.savedAt,
          channel: { id: r.channelId, name: r.channelName, slug: r.channelSlug },
          message: messages[i],
        })),
      };
    });
  }

  async listMentions(actor: Actor, workspaceId: string, limit: number) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.chat.listMentionInbox(tx, workspaceId, actor.userId, limit);
      const messages = await this.serializeMessages(
        tx,
        workspaceId,
        rows.map((r) => r.messageId),
        actor.userId,
      );
      return {
        items: rows.map((r, i) => ({
          mentionedAt: r.mentionedAt,
          channel: { id: r.channelId, name: r.channelName, slug: r.channelSlug },
          message: messages[i],
        })),
      };
    });
  }

  async listReactionsInbox(actor: Actor, workspaceId: string, limit: number) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const rows = await this.chat.listReactionsInbox(tx, workspaceId, actor.userId, limit);
      const messages = await this.serializeMessages(
        tx,
        workspaceId,
        rows.map((r) => r.messageId),
        actor.userId,
      );
      return {
        items: rows.map((r, i) => ({
          reactedAt: r.reactedAt,
          emoji: r.emoji,
          reactor: { id: r.reactorId, name: r.reactorName, image: null },
          channel: { id: r.channelId, name: r.channelName, slug: r.channelSlug },
          message: messages[i],
        })),
      };
    });
  }

  async searchMessages(actor: Actor, workspaceId: string, query: string, limit: number) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const q = query.trim();
      if (q.length < 2) return { items: [] as Record<string, unknown>[] };
      const hits = await this.chat.searchMessages(tx, workspaceId, actor.userId, q, limit);
      return { items: hits };
    });
  }

  async updateChannelPrefs(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    prefs: { pinned?: boolean; muted?: boolean },
  ) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const updated = await this.chat.updateMemberPrefs(tx, channelId, actor.userId, prefs);
      if (!updated) throw new AppError('VALIDATION_FAILED', 'Nothing to update', 400);
    });
    return { ok: true };
  }

  async upsertDraft(actor: Actor, workspaceId: string, channelId: string, body: string) {
    return this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const id = await this.chat.upsertChannelDraft(
        tx,
        workspaceId,
        actor.userId,
        channelId,
        body,
        randomUUID(),
      );
      return { draftId: id };
    });
  }

  async getDraft(actor: Actor, workspaceId: string, channelId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      const draft = await this.chat.getChannelDraft(tx, workspaceId, actor.userId, channelId);
      return { draft };
    });
  }

  async clearDraft(actor: Actor, workspaceId: string, draftId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.chat.deleteChannelDraft(tx, draftId, actor.userId);
    });
    return { ok: true };
  }

  async listDrafts(actor: Actor, workspaceId: string, limit: number) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const drafts = await this.chat.listDrafts(tx, workspaceId, actor.userId, limit);
      return { drafts };
    });
  }

  async patchChannel(
    actor: Actor,
    workspaceId: string,
    channelId: string,
    patch: { topic?: string | null; isArchived?: boolean },
  ) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', channelId);
      if (patch.topic !== undefined || patch.isArchived !== undefined) {
        const admin = await this.chat.channelAdmin(tx, channelId, actor.userId);
        if (!admin && !actor.isOrgAdmin && !actor.isSuper) {
          throw new AppError('FORBIDDEN', 'Only channel admins can update channel settings', 403);
        }
      }
      const updated = await this.chat.patchChannel(tx, workspaceId, channelId, patch);
      if (!updated) throw new NotFoundError('Channel', channelId);
    });
    return { ok: true };
  }

  async createFollowUp(
    actor: Actor,
    workspaceId: string,
    body: {
      title: string;
      note?: string | null;
      channelId: string;
      messageId?: string | null;
      assigneeUserId?: string;
      dueAt?: string | null;
      linkedTaskId?: string | null;
      linkedProjectId?: string | null;
    },
  ) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ok = await this.chat.isChannelMember(tx, workspaceId, body.channelId, actor.userId);
      if (!ok) throw new NotFoundError('Channel', body.channelId);
      const assignee = body.assigneeUserId ?? actor.userId;
      if (!(await this.chat.isWorkspaceMember(tx, workspaceId, assignee))) {
        throw new AppError('VALIDATION_FAILED', 'Assignee must be in workspace', 400);
      }
      if (body.messageId) {
        const meta = await this.chat.messageChannel(tx, workspaceId, body.messageId);
        if (!meta || meta.channelId !== body.channelId) {
          throw new AppError('VALIDATION_FAILED', 'Message not in channel', 400);
        }
      }
      await this.chat.insertFollowUp(tx, {
        id,
        workspaceId,
        userId: assignee,
        createdById: actor.userId,
        channelId: body.channelId,
        messageId: body.messageId ?? null,
        title: body.title,
        note: body.note?.trim() || null,
        dueAt: body.dueAt ?? null,
        linkedTaskId: body.linkedTaskId ?? null,
        linkedProjectId: body.linkedProjectId ?? null,
      });
    });
    return { followUp: { id } };
  }

  async listFollowUps(
    actor: Actor,
    workspaceId: string,
    scope: 'assigned' | 'created',
    status: string | null,
    limit: number,
  ) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const followUps = await this.chat.listFollowUps(tx, workspaceId, actor.userId, scope, status, limit);
      return { followUps };
    });
  }

  async patchFollowUp(
    actor: Actor,
    workspaceId: string,
    followUpId: string,
    patch: { status?: string; title?: string; note?: string | null; dueAt?: string | null },
  ) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const updated = await this.chat.patchFollowUp(tx, workspaceId, followUpId, actor.userId, patch);
      if (!updated) throw new NotFoundError('Follow-up', followUpId);
    });
    return { ok: true };
  }

  async searchLinkTargets(actor: Actor, workspaceId: string, query: string, limit: number) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const items = await this.chat.searchLinkTargets(tx, workspaceId, query, limit);
      return { items };
    });
  }

  private async ensureGeneralChannel(tx: SqlExecutor, workspaceId: string, userId: string): Promise<void> {
    const n = await this.chat.countChannels(tx, workspaceId);
    if (n > 0) return;
    const memberIds = await this.chat.listWorkspaceMemberIds(tx, workspaceId);
    if (memberIds.length === 0) memberIds.push(userId);
    await this.chat.insertGeneralChannel(tx, workspaceId, randomUUID(), userId, memberIds);
  }

  private async serializeMessages(
    tx: SqlExecutor,
    workspaceId: string,
    messageIds: string[],
    userId: string,
  ): Promise<SerializedMessage[]> {
    const rows = await this.chat.loadMessagesByIds(tx, messageIds);
    const reactions = await this.chat.loadReactionsForMessages(tx, messageIds);
    const mentions = await this.chat.loadMentionsForMessages(tx, messageIds);
    const links = await this.chat.loadLinksForMessages(tx, messageIds);
    const saved =
      messageIds.length > 0
        ? await this.chat.savedIdsForUser(tx, workspaceId, userId, messageIds)
        : new Set<string>();

    return rows.map((m) => {
      const id = String(m.id);
      return {
        ...m,
        savedByMe: saved.has(id),
        reactions: reactions.get(id) ?? [],
        mentions: mentions.get(id) ?? [],
        links: links.get(id) ?? [],
      };
    });
  }

  private async assertLinks(
    tx: SqlExecutor,
    workspaceId: string,
    links: { entityType: string; entityId: string }[],
  ): Promise<void> {
    for (const link of links) {
      if (link.entityType === 'TASK') {
        const rows = await tx.query<{ ok: number }>(
          `SELECT 1 AS ok FROM prj_tasks t
            JOIN prj_projects p ON p.id = t.project_id
           WHERE t.id = $1 AND p.workspace_id = $2 AND t.deleted_at IS NULL`,
          [link.entityId, workspaceId],
        );
        if (rows.length === 0) throw new AppError('VALIDATION_FAILED', 'Task not found', 400);
      } else if (link.entityType === 'PROJECT') {
        const rows = await tx.query<{ ok: number }>(
          `SELECT 1 AS ok FROM prj_projects WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [link.entityId, workspaceId],
        );
        if (rows.length === 0) throw new AppError('VALIDATION_FAILED', 'Project not found', 400);
      } else if (link.entityType === 'USER') {
        if (!(await this.chat.isWorkspaceMember(tx, workspaceId, link.entityId))) {
          throw new AppError('VALIDATION_FAILED', 'User not in workspace', 400);
        }
      }
    }
  }

  private async resolveLinkLabels(
    tx: SqlExecutor,
    workspaceId: string,
    links: { entityType: string; entityId: string; label?: string }[],
  ): Promise<{ entityType: string; entityId: string; label: string }[]> {
    const out: { entityType: string; entityId: string; label: string }[] = [];
    for (const link of links) {
      let label = link.label?.trim() ?? '';
      if (!label) {
        if (link.entityType === 'TASK') {
          const rows = await tx.query<{ title: string }>(
            `SELECT title FROM prj_tasks WHERE id = $1`,
            [link.entityId],
          );
          label = rows[0]?.title ?? 'Task';
        } else if (link.entityType === 'PROJECT') {
          const rows = await tx.query<{ name: string }>(
            `SELECT name FROM prj_projects WHERE id = $1 AND workspace_id = $2`,
            [link.entityId, workspaceId],
          );
          label = rows[0]?.name ?? 'Project';
        } else {
          label = (await this.chat.displayName(tx, link.entityId)) ?? 'User';
        }
      }
      out.push({ entityType: link.entityType, entityId: link.entityId, label: label.slice(0, 500) });
    }
    return out;
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<void> {
    const row = await this.chat.memberRole(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin;
    if (row.memberRole === null && !privileged) throw new NotFoundError('Workspace', workspaceId);
  }

  private async insertSystemMessageInTx(
    tx: SqlExecutor,
    actor: Actor,
    workspaceId: string,
    channelId: string,
    content: string,
    metadata: Record<string, unknown>,
  ): Promise<SerializedMessage> {
    const id = randomUUID();
    await this.chat.insertMessage(tx, {
      id,
      channelId,
      authorId: actor.userId,
      content,
      contentType: 'SYSTEM',
      title: null,
      metadata,
      parentId: null,
      threadRootId: null,
    });
    await this.chat.touchChannelActivity(tx, channelId);
    const [message] = await this.serializeMessages(tx, workspaceId, [id], actor.userId);
    if (!message) {
      throw new AppError('SERVER_ERROR', 'Could not load system message', 500);
    }
    return message;
  }
}
