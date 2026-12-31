import { randomUUID } from 'node:crypto';

import type { Server, Socket } from 'socket.io';

export type SheetCallMode = 'audio' | 'video';

export type SheetCallParticipant = {
  userId: string;
  userName: string;
};

export type ActiveSheetCall = {
  callId: string;
  workspaceId: string;
  bookId: string;
  mode: SheetCallMode;
  hostId: string;
  startedAt: number;
  participants: SheetCallParticipant[];
};

type CallRecord = ActiveSheetCall & {
  participantIds: Set<string>;
};

type SheetCallDeps = {
  displayName: (userId: string) => Promise<string | null>;
};

const callsById = new Map<string, CallRecord>();
const callIdByBook = new Map<string, string>();

function bookKey(workspaceId: string, bookId: string): string {
  return `${workspaceId}:${bookId}`;
}

function sheetRoom(workspaceId: string, bookId: string): string {
  return `sheet:${workspaceId}:${bookId}`;
}

function callRoom(callId: string): string {
  return `sheet-call:${callId}`;
}

function snapshot(call: CallRecord): ActiveSheetCall {
  return {
    callId: call.callId,
    workspaceId: call.workspaceId,
    bookId: call.bookId,
    mode: call.mode,
    hostId: call.hostId,
    startedAt: call.startedAt,
    participants: call.participants,
  };
}

function inSheetRoom(socket: Socket, workspaceId: string, bookId: string): boolean {
  return socket.data.sheetRoom === sheetRoom(workspaceId, bookId);
}

async function participantRow(deps: SheetCallDeps, userId: string): Promise<SheetCallParticipant> {
  const name = await deps.displayName(userId);
  return { userId, userName: name?.trim() || 'Member' };
}

function emitCallState(io: Server, call: CallRecord): void {
  const body = snapshot(call);
  io.to(sheetRoom(call.workspaceId, call.bookId)).emit('sheet:call-active', body);
  io.to(callRoom(call.callId)).emit('sheet:call-participants', {
    callId: call.callId,
    participants: call.participants,
  });
}

async function endCall(io: Server, call: CallRecord): Promise<void> {
  const payload = {
    callId: call.callId,
    workspaceId: call.workspaceId,
    bookId: call.bookId,
  };
  io.to(callRoom(call.callId)).emit('sheet:call-end', payload);
  io.to(sheetRoom(call.workspaceId, call.bookId)).emit('sheet:call-end', payload);
  callsById.delete(call.callId);
  callIdByBook.delete(bookKey(call.workspaceId, call.bookId));
}

export function attachSheetCallSignaling(
  io: Server,
  socket: Socket,
  deps: SheetCallDeps,
  userId: string,
): void {
  let joinedCallId: string | undefined;

  const leaveCurrentCall = async (): Promise<void> => {
    if (!joinedCallId) return;
    const call = callsById.get(joinedCallId);
    const callId = joinedCallId;
    joinedCallId = undefined;
    socket.data.sheetCallId = undefined;
    if (!call) return;
    call.participantIds.delete(userId);
    call.participants = call.participants.filter((participant) => participant.userId !== userId);
    await socket.leave(callRoom(callId));
    if (call.participantIds.size === 0) {
      await endCall(io, call);
      return;
    }
    emitCallState(io, call);
  };

  socket.on('disconnect', () => {
    void leaveCurrentCall();
  });

  socket.on('sheet:leave', () => {
    void leaveCurrentCall();
  });

  socket.on(
    'sheet:call-status',
    (payload: { workspaceId?: string; bookId?: string }, cb?: (r: { ok: boolean; call?: ActiveSheetCall | null; error?: string }) => void) => {
      const workspaceId = payload?.workspaceId;
      const bookId = payload?.bookId;
      if (typeof workspaceId !== 'string' || typeof bookId !== 'string') {
        cb?.({ ok: false, error: 'invalid' });
        return;
      }
      if (!inSheetRoom(socket, workspaceId, bookId)) {
        cb?.({ ok: false, error: 'forbidden' });
        return;
      }
      const id = callIdByBook.get(bookKey(workspaceId, bookId));
      const call = id ? callsById.get(id) : undefined;
      cb?.({ ok: true, call: call ? snapshot(call) : null });
    },
  );

  const joinOrStart = async (
    payload: { workspaceId?: string; bookId?: string; mode?: SheetCallMode; callId?: string },
    cb: ((r: { ok: boolean; call?: ActiveSheetCall; error?: string }) => void) | undefined,
    createIfMissing: boolean,
  ) => {
    try {
      const workspaceId = payload?.workspaceId;
      const bookId = payload?.bookId;
      if (typeof workspaceId !== 'string' || typeof bookId !== 'string') {
        cb?.({ ok: false, error: 'invalid' });
        return;
      }
      if (!inSheetRoom(socket, workspaceId, bookId)) {
        cb?.({ ok: false, error: 'forbidden' });
        return;
      }

      const key = bookKey(workspaceId, bookId);
      let created = false;
      let call = callIdByBook.get(key) ? callsById.get(callIdByBook.get(key)!) : undefined;
      if (!call) {
        if (!createIfMissing) {
          cb?.({ ok: false, error: 'no_call' });
          return;
        }
        created = true;
        const callId = randomUUID();
        const row = await participantRow(deps, userId);
        call = {
          callId,
          workspaceId,
          bookId,
          mode: payload?.mode === 'audio' ? 'audio' : 'video',
          hostId: userId,
          startedAt: Date.now(),
          participants: [row],
          participantIds: new Set([userId]),
        };
        callsById.set(callId, call);
        callIdByBook.set(key, callId);
      }

      if (joinedCallId && joinedCallId !== call.callId) {
        await leaveCurrentCall();
      }

      const alreadyInCall = call.participantIds.has(userId);
      if (!alreadyInCall) {
        const row = await participantRow(deps, userId);
        call.participantIds.add(userId);
        call.participants.push(row);
      }

      joinedCallId = call.callId;
      socket.data.sheetCallId = call.callId;
      await socket.join(callRoom(call.callId));

      const body = snapshot(call);
      cb?.({ ok: true, call: body });
      emitCallState(io, call);
      if (!created && !alreadyInCall) {
        socket.to(callRoom(call.callId)).emit('sheet:call-peer-joined', {
          callId: call.callId,
          userId,
          userName: body.participants.find((participant) => participant.userId === userId)?.userName ?? 'Member',
        });
      }
    } catch {
      cb?.({ ok: false, error: 'server' });
    }
  };

  socket.on(
    'sheet:call-start',
    (
      payload: { workspaceId?: string; bookId?: string; mode?: SheetCallMode },
      cb?: (r: { ok: boolean; call?: ActiveSheetCall; error?: string }) => void,
    ) => {
      void joinOrStart(payload, cb, true);
    },
  );

  socket.on(
    'sheet:call-join',
    (
      payload: { workspaceId?: string; bookId?: string; callId?: string },
      cb?: (r: { ok: boolean; call?: ActiveSheetCall; error?: string }) => void,
    ) => {
      void joinOrStart(payload, cb, true);
    },
  );

  socket.on('sheet:call-leave', (payload: { callId?: string }) => {
    const callId = payload?.callId;
    if (typeof callId === 'string' && joinedCallId && joinedCallId !== callId) return;
    void leaveCurrentCall();
  });

  socket.on(
    'sheet:call-close',
    (payload: { workspaceId?: string; bookId?: string }, cb?: (r: { ok: boolean; error?: string }) => void) => {
      const workspaceId = payload?.workspaceId;
      const bookId = payload?.bookId;
      if (typeof workspaceId !== 'string' || typeof bookId !== 'string') {
        cb?.({ ok: false, error: 'invalid' });
        return;
      }
      if (!inSheetRoom(socket, workspaceId, bookId) || socket.data.sheetRole !== 'EDIT') {
        cb?.({ ok: false, error: 'forbidden' });
        return;
      }
      const id = callIdByBook.get(bookKey(workspaceId, bookId));
      const call = id ? callsById.get(id) : undefined;
      if (call) void endCall(io, call);
      joinedCallId = undefined;
      socket.data.sheetCallId = undefined;
      cb?.({ ok: true });
    },
  );

  socket.on(
    'sheet:call-signal',
    (payload: {
      callId?: string;
      toUserId?: string;
      signal?: { type: string; sdp?: unknown; candidate?: unknown };
    }) => {
      const callId = payload?.callId;
      const toUserId = payload?.toUserId;
      const signal = payload?.signal;
      if (typeof callId !== 'string' || typeof toUserId !== 'string' || !signal?.type) return;
      const call = callsById.get(callId);
      if (!call || !call.participantIds.has(userId) || !call.participantIds.has(toUserId)) return;
      io.to(`user:${toUserId}`).emit('sheet:call-signal', {
        callId,
        fromUserId: userId,
        signal,
      });
    },
  );
}
