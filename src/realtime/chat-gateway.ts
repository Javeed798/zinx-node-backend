import type { Server, Socket } from 'socket.io';

import { chatSocketRoom, workspaceSocketRoom } from '../lib/chat-access.js';
import { attachChatCallSignaling } from './chat-call-signaling.js';

export type ChatGatewayDeps = {
  isWorkspaceMember: (workspaceId: string, userId: string) => Promise<boolean>;
  isChannelMember: (workspaceId: string, channelId: string, userId: string) => Promise<boolean>;
  displayName: (userId: string) => Promise<string | null>;
  channelAudience: (channelId: string) => Promise<{
    type: 'CHANNEL' | 'DIRECT';
    name: string;
    members: { userId: string }[];
  } | null>;
};

export function attachWorkspaceChatRealtime(io: Server, deps: ChatGatewayDeps): void {
  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as string | undefined;
    if (!userId) return;
    void socket.join(`user:${userId}`);

    socket.on(
      'realtime:ping',
      (_payload: unknown, cb?: (r: { ok: boolean; userId: string }) => void) => {
        if (typeof cb === 'function') {
          cb({ ok: true, userId });
        }
      },
    );

    socket.on(
      'workspace:join',
      async (
        payload: { workspaceId?: string },
        cb?: (r: { ok: boolean; error?: string }) => void,
      ) => {
        try {
          const workspaceId = payload?.workspaceId;
          if (typeof workspaceId !== 'string') {
            cb?.({ ok: false, error: 'invalid' });
            return;
          }
          if (!(await deps.isWorkspaceMember(workspaceId, userId))) {
            cb?.({ ok: false, error: 'forbidden' });
            return;
          }
          const prev = socket.data.workspaceRoom as string | undefined;
          if (prev) await socket.leave(prev);
          const room = workspaceSocketRoom(workspaceId);
          await socket.join(room);
          socket.data.workspaceRoom = room;
          cb?.({ ok: true });
        } catch {
          cb?.({ ok: false, error: 'server' });
        }
      },
    );

    socket.on('workspace:leave', async () => {
      const wr = socket.data.workspaceRoom as string | undefined;
      if (wr) await socket.leave(wr);
      socket.data.workspaceRoom = undefined;
    });

    socket.on(
      'chat:join',
      async (
        payload: { workspaceId?: string; channelId?: string },
        cb?: (r: { ok: boolean; error?: string; room?: string }) => void,
      ) => {
        try {
          const workspaceId = payload?.workspaceId;
          const channelId = payload?.channelId;
          if (typeof workspaceId !== 'string' || typeof channelId !== 'string') {
            cb?.({ ok: false, error: 'invalid' });
            return;
          }
          if (!(await deps.isChannelMember(workspaceId, channelId, userId))) {
            cb?.({ ok: false, error: 'forbidden' });
            return;
          }
          const prevChat = socket.data.chatRoom as string | undefined;
          if (prevChat) await socket.leave(prevChat);
          const room = chatSocketRoom(workspaceId, channelId);
          await socket.join(room);
          socket.data.chatRoom = room;
          cb?.({ ok: true, room });
        } catch {
          cb?.({ ok: false, error: 'server' });
        }
      },
    );

    socket.on('chat:leave', async () => {
      const cr = socket.data.chatRoom as string | undefined;
      if (cr) await socket.leave(cr);
      socket.data.chatRoom = undefined;
    });

    attachChatCallSignaling(io, socket, deps, userId);

    socket.on(
      'chat:typing',
      async (payload: { workspaceId?: string; channelId?: string; typing?: boolean }) => {
        try {
          const room = socket.data.chatRoom as string | undefined;
          const ws = payload?.workspaceId;
          const ch = payload?.channelId;
          if (typeof ws !== 'string' || typeof ch !== 'string' || !room) return;
          if (room !== chatSocketRoom(ws, ch)) return;
          const userName = await deps.displayName(userId);
          socket.to(room).emit('chat:typing', {
            userId,
            userName,
            channelId: ch,
            typing: Boolean(payload?.typing),
            at: Date.now(),
          });
        } catch {
          /* noop */
        }
      },
    );
  });
}
