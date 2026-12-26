import type { Server as HttpServer } from 'node:http';

import { Server, type Socket } from 'socket.io';

import type { Actor } from '../types/actor.js';
import { setCollabIo } from './collab-io-registry.js';

type CollabRole = 'VIEW' | 'EDIT' | 'PRESENT';

type GatewayDeps = {
  corsOrigin: string;
  authenticate: (token: string) => Promise<Actor>;
  canJoin: (userId: string, workspaceId: string, boardId: string) => Promise<boolean>;
  roleFor?: (userId: string, workspaceId: string, boardId: string) => Promise<CollabRole | null>;
  displayName: (userId: string) => Promise<string | null>;
};

function canChange(socket: Socket): boolean {
  return socket.data.role !== 'VIEW';
}

function canPresent(socket: Socket): boolean {
  return socket.data.role === 'PRESENT' || socket.data.role === 'EDIT';
}

function boardRoom(workspaceId: string, boardId: string) {
  return `board:${workspaceId}:${boardId}`;
}

export function attachWhiteboardRealtime(httpServer: HttpServer, deps: GatewayDeps): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: deps.corsOrigin.split(',').map((origin) => origin.trim()).filter(Boolean),
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  io.use((socket, next) => {
    const raw = socket.handshake.auth;
    const token = typeof raw === 'object' && raw && 'token' in raw ? (raw as { token?: unknown }).token : null;
    if (typeof token !== 'string' || token.length === 0) {
      next(new Error('auth token required'));
      return;
    }
    void deps
      .authenticate(token)
      .then((actor) => {
        socket.data.userId = actor.userId;
        next();
      })
      .catch(() => next(new Error('invalid or expired token')));
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as string | undefined;
    if (!userId) {
      socket.disconnect(true);
      return;
    }

    socket.on(
      'board:join',
        (
          payload: { workspaceId?: string; boardId?: string },
          cb?: (result: {
            ok: boolean;
            error?: string;
            role?: string;
            peers?: Array<{ userId: string; name: string | null; role: string }>;
            presenter?: { userId: string; name: string | null; focusId: string | null } | null;
          }) => void,
        ) => {
        void (async () => {
          const workspaceId = payload?.workspaceId;
          const boardId = payload?.boardId;
          if (typeof workspaceId !== 'string' || typeof boardId !== 'string') {
            cb?.({ ok: false, error: 'invalid payload' });
            return;
          }
          const role = deps.roleFor
            ? await deps.roleFor(userId, workspaceId, boardId)
            : (await deps.canJoin(userId, workspaceId, boardId))
              ? 'PRESENT'
              : null;
          if (!role) {
            cb?.({ ok: false, error: 'forbidden' });
            return;
          }
          socket.data.role = role;
          const previous = socket.data.boardRoom as string | undefined;
          if (previous) await socket.leave(previous);
          const room = boardRoom(workspaceId, boardId);
          await socket.join(room);
          socket.data.boardRoom = room;
          const name = await deps.displayName(userId);
          socket.data.displayName = name;
          socket.data.presenting = undefined;
          socket.to(room).emit('board:user-joined', { userId, name, role });
          const members = await io.in(room).fetchSockets();
          const peers = new Map<string, { userId: string; name: string | null; role: string }>();
          let presenter: { userId: string; name: string | null; focusId: string | null } | null = null;
          for (const member of members) {
            const memberId = member.data.userId as string | undefined;
            if (!memberId || memberId === userId) continue;
            peers.set(memberId, {
              userId: memberId,
              name: (member.data.displayName as string | null | undefined) ?? null,
              role: String(member.data.role ?? 'VIEW'),
            });
            const presenting = member.data.presenting as { focusId: string | null } | undefined;
            if (presenting) {
              presenter = {
                userId: memberId,
                name: (member.data.displayName as string | null | undefined) ?? null,
                focusId: presenting.focusId,
              };
            }
          }
          cb?.({ ok: true, role, peers: [...peers.values()], presenter });
        })().catch(() => cb?.({ ok: false, error: 'server' }));
      },
    );

    socket.on('board:leave', () => {
      const room = socket.data.boardRoom as string | undefined;
      if (room) {
        if (socket.data.presenting) socket.to(room).emit('board:present-end', { userId, at: Date.now() });
        socket.to(room).emit('board:presence-leave', { userId });
        void socket.leave(room);
      }
      socket.data.boardRoom = undefined;
      socket.data.presenting = undefined;
    });

    socket.on('board:presence', (payload: { cursor?: unknown; viewport?: unknown; color?: string; name?: string | null }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room) return;
      socket.to(room).emit('board:presence', {
        userId,
        cursor: payload?.cursor ?? null,
        viewport: payload?.viewport ?? null,
        color: typeof payload?.color === 'string' ? payload.color : undefined,
        name: typeof payload?.name === 'string' || payload?.name === null ? payload.name : undefined,
        at: Date.now(),
      });
    });

    socket.on('board:scene-broadcast', (payload: { sceneJson?: unknown }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canChange(socket) || typeof payload?.sceneJson !== 'string') return;
      if (Buffer.byteLength(payload.sceneJson, 'utf8') > 5 * 1024 * 1024) return;
      socket.to(room).emit('board:scene-remote', { userId, sceneJson: payload.sceneJson, at: Date.now() });
    });

    socket.on('board:flow-connect', (payload: { sourceNodeId?: string; cursorX?: number; cursorY?: number }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canChange(socket)) return;
      socket.to(room).emit('board:flow-connect', { userId, ...payload, at: Date.now() });
    });

    socket.on('board:flow-connect-end', () => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room) return;
      socket.to(room).emit('board:flow-connect-end', { userId, at: Date.now() });
    });

    socket.on('board:document', (payload: { document?: unknown }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canChange(socket) || payload?.document == null) return;
      const encoded = JSON.stringify(payload.document);
      if (Buffer.byteLength(encoded, 'utf8') > 5 * 1024 * 1024) return;
      socket.to(room).emit('board:document', { userId, document: payload.document, at: Date.now() });
    });

    socket.on('board:present', (payload: { focusId?: string | null; viewport?: unknown }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canPresent(socket)) return;
      const focusId = typeof payload?.focusId === 'string' ? payload.focusId : null;
      socket.data.presenting = { focusId };
      socket.to(room).emit('board:present', {
        userId,
        name: (socket.data.displayName as string | null | undefined) ?? null,
        focusId,
        viewport: payload?.viewport ?? null,
        at: Date.now(),
      });
    });

    socket.on('board:present-end', () => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canPresent(socket)) return;
      socket.data.presenting = undefined;
      socket.to(room).emit('board:present-end', { userId, at: Date.now() });
    });

    socket.on('board:node-lock', (payload: { nodeId?: string }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canChange(socket)) return;
      socket.to(room).emit('board:node-lock', { userId, nodeId: payload?.nodeId, at: Date.now() });
    });

    socket.on('board:node-unlock', (payload: { nodeId?: string }) => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room || !canChange(socket)) return;
      socket.to(room).emit('board:node-unlock', { userId, nodeId: payload?.nodeId, at: Date.now() });
    });

    socket.on('disconnecting', () => {
      const room = socket.data.boardRoom as string | undefined;
      if (!room) return;
      if (socket.data.presenting) socket.to(room).emit('board:present-end', { userId, at: Date.now() });
      socket.to(room).emit('board:presence-leave', { userId });
    });
  });

  setCollabIo(io);
  return io;
}
