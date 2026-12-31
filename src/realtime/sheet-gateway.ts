import type { Server, Socket } from 'socket.io';

import { attachSheetCallSignaling } from './sheet-call-signaling.js';

type CollabRole = 'VIEW' | 'EDIT';

type GatewayDeps = {
  canJoin: (userId: string, workspaceId: string, bookId: string) => Promise<boolean>;
  roleFor?: (userId: string, workspaceId: string, bookId: string) => Promise<CollabRole | null>;
  displayName: (userId: string) => Promise<string | null>;
};

function canChange(socket: Socket): boolean {
  return socket.data.sheetRole === 'EDIT';
}

function sheetRoom(workspaceId: string, bookId: string) {
  return `sheet:${workspaceId}:${bookId}`;
}

export function attachSheetRealtime(io: Server, deps: GatewayDeps): void {
  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as string | undefined;
    if (!userId) return;
    void socket.join(`user:${userId}`);
    attachSheetCallSignaling(io, socket, deps, userId);

    socket.on(
      'sheet:join',
      (
        payload: { workspaceId?: string; bookId?: string },
        cb?: (result: {
          ok: boolean;
          error?: string;
          role?: string;
          peers?: Array<{ userId: string; name: string | null; role: string }>;
        }) => void,
      ) => {
        void (async () => {
          const workspaceId = payload?.workspaceId;
          const bookId = payload?.bookId;
          if (typeof workspaceId !== 'string' || typeof bookId !== 'string') {
            cb?.({ ok: false, error: 'invalid payload' });
            return;
          }
          const role = deps.roleFor
            ? await deps.roleFor(userId, workspaceId, bookId)
            : (await deps.canJoin(userId, workspaceId, bookId))
              ? 'EDIT'
              : null;
          if (!role) {
            cb?.({ ok: false, error: 'forbidden' });
            return;
          }
          socket.data.sheetRole = role;
          const previous = socket.data.sheetRoom as string | undefined;
          if (previous) await socket.leave(previous);
          const room = sheetRoom(workspaceId, bookId);
          await socket.join(room);
          socket.data.sheetRoom = room;
          const name = await deps.displayName(userId);
          socket.data.sheetName = name;
          socket.to(room).emit('sheet:user-joined', { userId, name, role });
          const members = await io.in(room).fetchSockets();
          const peers = new Map<string, { userId: string; name: string | null; role: string }>();
          for (const member of members) {
            const memberId = member.data.userId as string | undefined;
            if (!memberId || memberId === userId) continue;
            peers.set(memberId, {
              userId: memberId,
              name: (member.data.sheetName as string | null | undefined) ?? null,
              role: String(member.data.sheetRole ?? 'VIEW'),
            });
          }
          cb?.({ ok: true, role, peers: [...peers.values()] });
        })().catch(() => cb?.({ ok: false, error: 'server' }));
      },
    );

    socket.on('sheet:leave', () => {
      const room = socket.data.sheetRoom as string | undefined;
      if (room) {
        socket.to(room).emit('sheet:presence-leave', { userId });
        void socket.leave(room);
      }
      socket.data.sheetRoom = undefined;
    });

    socket.on(
      'sheet:presence',
      (payload: {
        sheetId?: string | null;
        cell?: string | null;
        editing?: boolean;
        color?: string;
        name?: string | null;
        selection?: { c1: number; r1: number; c2: number; r2: number } | null;
      }) => {
        const room = socket.data.sheetRoom as string | undefined;
        if (!room) return;
        socket.to(room).emit('sheet:presence', {
          userId,
          sheetId: payload?.sheetId ?? null,
          cell: payload?.cell ?? null,
          editing: Boolean(payload?.editing),
          selection: payload?.selection ?? null,
          color: typeof payload?.color === 'string' ? payload.color : undefined,
          name:
            typeof payload?.name === 'string' || payload?.name === null
              ? payload.name
              : ((socket.data.sheetName as string | null | undefined) ?? null),
          at: Date.now(),
        });
      },
    );

    socket.on('sheet:workbook', (payload: { workbook?: unknown; version?: number }) => {
      const room = socket.data.sheetRoom as string | undefined;
      if (!room || !canChange(socket) || payload?.workbook == null) return;
      const encoded = JSON.stringify(payload.workbook);
      if (Buffer.byteLength(encoded, 'utf8') > 8 * 1024 * 1024) return;
      socket.to(room).emit('sheet:workbook', {
        userId,
        workbook: payload.workbook,
        version: typeof payload.version === 'number' ? payload.version : undefined,
        at: Date.now(),
      });
    });

    socket.on('sheet:saved', (payload: { version?: number }) => {
      const room = socket.data.sheetRoom as string | undefined;
      if (!room || !canChange(socket) || typeof payload?.version !== 'number') return;
      socket.to(room).emit('sheet:saved', { userId, version: payload.version, at: Date.now() });
    });

    socket.on('sheet:cell-lock', (payload: { sheetId?: string; cell?: string }) => {
      const room = socket.data.sheetRoom as string | undefined;
      if (!room || !canChange(socket) || typeof payload?.cell !== 'string') return;
      socket.to(room).emit('sheet:cell-lock', {
        userId,
        sheetId: payload.sheetId,
        cell: payload.cell,
        name: (socket.data.sheetName as string | null | undefined) ?? null,
        at: Date.now(),
      });
    });

    socket.on('sheet:cell-unlock', (payload: { cell?: string }) => {
      const room = socket.data.sheetRoom as string | undefined;
      if (!room || !canChange(socket)) return;
      socket.to(room).emit('sheet:cell-unlock', { userId, cell: payload?.cell, at: Date.now() });
    });

    socket.on('sheet:follow', (payload: { targetUserId?: string | null }) => {
      const room = socket.data.sheetRoom as string | undefined;
      if (!room) return;
      socket.data.sheetFollow = typeof payload?.targetUserId === 'string' ? payload.targetUserId : null;
    });

    socket.on('disconnecting', () => {
      const room = socket.data.sheetRoom as string | undefined;
      if (!room) return;
      socket.to(room).emit('sheet:presence-leave', { userId });
    });
  });
}
