import { chatSocketRoom, workspaceSocketRoom } from '../lib/chat-access.js';
import { emitToRoom } from './collab-io-registry.js';

export function emitChatMessage(
  workspaceId: string,
  channelId: string,
  message: unknown,
): void {
  const payload = { workspaceId, channelId, message };
  emitToRoom(chatSocketRoom(workspaceId, channelId), 'chat:message', payload);
  emitToRoom(workspaceSocketRoom(workspaceId), 'chat:message', payload);
}

export function emitChatMessageUpdated(
  workspaceId: string,
  channelId: string,
  message: unknown,
): void {
  const payload = { workspaceId, channelId, message };
  emitToRoom(chatSocketRoom(workspaceId, channelId), 'chat:message-updated', payload);
  emitToRoom(workspaceSocketRoom(workspaceId), 'chat:message-updated', payload);
}

export function emitChatMessageDeleted(
  workspaceId: string,
  channelId: string,
  body: {
    messageId: string;
    threadRootId: string | null;
    wasRoot: boolean;
  },
): void {
  const payload = { workspaceId, channelId, ...body };
  emitToRoom(chatSocketRoom(workspaceId, channelId), 'chat:message-deleted', payload);
  emitToRoom(workspaceSocketRoom(workspaceId), 'chat:message-deleted', payload);
}

export function emitChatReactions(
  workspaceId: string,
  channelId: string,
  messageId: string,
  reactions: { emoji: string; count: number; userIds: string[] }[],
): void {
  const payload = { workspaceId, channelId, messageId, reactions };
  emitToRoom(chatSocketRoom(workspaceId, channelId), 'chat:reactions', payload);
  emitToRoom(workspaceSocketRoom(workspaceId), 'chat:reactions', payload);
}

export function emitUserChatNotice(
  userId: string,
  notice: {
    workspaceId: string;
    channelId: string;
    channelType: 'DIRECT' | 'CHANNEL';
    channelName: string;
    messageId: string;
    authorName: string;
    preview: string;
    actionUrl: string;
  },
): void {
  emitToRoom(`user:${userId}`, 'notice:chat', notice);
}

export function emitChatThreadRoot(
  workspaceId: string,
  channelId: string,
  rootMessage: unknown,
): void {
  const payload = { workspaceId, channelId, rootMessage };
  emitToRoom(chatSocketRoom(workspaceId, channelId), 'chat:thread-root', payload);
  emitToRoom(workspaceSocketRoom(workspaceId), 'chat:thread-root', payload);
}
