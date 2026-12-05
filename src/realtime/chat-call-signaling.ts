import { randomUUID } from 'node:crypto';

import type { Server, Socket } from 'socket.io';

import {
  callSocketRoom,
  type ActiveChatCall,
  type ChatCallMode,
  type ChatCallParticipant,
} from '../lib/chat-call-access.js';
import { chatSocketRoom, workspaceSocketRoom } from '../lib/chat-access.js';
import { fanoutCallEnd, fanoutCallRing } from './chat-call-realtime-emit.js';
import type { ChatGatewayDeps } from './chat-gateway.js';

type CallRecord = ActiveChatCall & {
  participantIds: Set<string>;
  ringTimer?: ReturnType<typeof setTimeout>;
  channelName?: string;
  channelType?: 'DIRECT' | 'CHANNEL';
};

const RING_TIMEOUT_MS = 45_000;

function clearRingTimer(call: CallRecord): void {
  if (call.ringTimer) {
    clearTimeout(call.ringTimer);
    call.ringTimer = undefined;
  }
}

function scheduleRingTimeout(io: Server, deps: ChatGatewayDeps, call: CallRecord): void {
  clearRingTimer(call);
  const hostId = call.hostId;
  call.ringTimer = setTimeout(() => {
    const current = callsById.get(call.callId);
    if (!current || current.participantIds.size !== 1) return;
    clearRingTimer(current);
    void endCall(io, deps, current);
    const payload = {
      callId: current.callId,
      workspaceId: current.workspaceId,
      channelId: current.channelId,
    };
    io.to(`user:${hostId}`).emit('call:missed', payload);
    io.to(workspaceSocketRoom(current.workspaceId)).emit('call:missed', payload);
  }, RING_TIMEOUT_MS);
}

const callsById = new Map<string, CallRecord>();
const callIdByChannel = new Map<string, string>();

function channelKey(workspaceId: string, channelId: string): string {
  return `${workspaceId}:${channelId}`;
}

function snapshot(call: CallRecord): ActiveChatCall {
  return {
    callId: call.callId,
    workspaceId: call.workspaceId,
    channelId: call.channelId,
    mode: call.mode,
    hostId: call.hostId,
    startedAt: call.startedAt,
    participants: call.participants,
    channelName: call.channelName,
    channelType: call.channelType,
  };
}

function removeParticipant(call: CallRecord, userId: string): void {
  call.participantIds.delete(userId);
  call.participants = call.participants.filter((p) => p.userId !== userId);
}

async function participantRow(
  deps: ChatGatewayDeps,
  userId: string,
): Promise<ChatCallParticipant> {
  const name = await deps.displayName(userId);
  return { userId, userName: name?.trim() || 'Member' };
}

async function endCall(io: Server, deps: ChatGatewayDeps, call: CallRecord): Promise<void> {
  clearRingTimer(call);
  const payload = {
    callId: call.callId,
    workspaceId: call.workspaceId,
    channelId: call.channelId,
  };
  io.to(callSocketRoom(call.callId)).emit('call:end', payload);
  io.to(chatSocketRoom(call.workspaceId, call.channelId)).emit('call:end', payload);
  io.to(workspaceSocketRoom(call.workspaceId)).emit('call:end', payload);
  await hydrateCallChannelMeta(deps, call);
  const audience = await deps.channelAudience(call.channelId);
  const memberUserIds = (audience?.members ?? []).map((member) => member.userId);
  fanoutCallEnd(io, memberUserIds, payload);
  callsById.delete(call.callId);
  callIdByChannel.delete(channelKey(call.workspaceId, call.channelId));
}

async function hydrateCallChannelMeta(deps: ChatGatewayDeps, call: CallRecord): Promise<void> {
  if (call.channelName && call.channelType) return;
  const audience = await deps.channelAudience(call.channelId);
  call.channelName = audience?.name ?? 'Conversation';
  call.channelType = audience?.type ?? 'CHANNEL';
}

async function emitCallRing(
  io: Server,
  deps: ChatGatewayDeps,
  call: CallRecord,
  callerId: string,
  callerName: string,
): Promise<void> {
  await hydrateCallChannelMeta(deps, call);
  const audience = await deps.channelAudience(call.channelId);
  const body = snapshot(call);
  const ring = {
    ...body,
    callerId,
    callerName,
    channelName: call.channelName ?? 'Conversation',
    channelType: call.channelType ?? ('CHANNEL' as const),
  };
  const memberUserIds = (audience?.members ?? []).map((member) => member.userId);
  fanoutCallRing(io, callerId, memberUserIds, ring, {
    call: body,
    channelName: ring.channelName,
    channelType: ring.channelType,
    callerId,
    callerName,
  });
}

export function attachChatCallSignaling(
  io: Server,
  socket: Socket,
  deps: ChatGatewayDeps,
  userId: string,
): void {
  let joinedCallId: string | undefined;

  const leaveCurrentCall = async (): Promise<void> => {
    if (!joinedCallId) return;
    const call = callsById.get(joinedCallId);
    const callId = joinedCallId;
    joinedCallId = undefined;
    if (!call) return;
    removeParticipant(call, userId);
    await socket.leave(callSocketRoom(callId));
    io.to(callSocketRoom(callId)).emit('call:participants', {
      callId: call.callId,
      participants: call.participants,
    });
    await hydrateCallChannelMeta(deps, call);
    if (call.channelType === 'DIRECT') {
      await endCall(io, deps, call);
      return;
    }
    if (call.participantIds.size === 0) {
      await endCall(io, deps, call);
    }
  };

  socket.on('disconnect', () => {
    void leaveCurrentCall();
  });

  socket.on(
    'call:status',
    async (
      payload: { workspaceId?: string; channelId?: string },
      cb?: (r: { ok: boolean; call?: ActiveChatCall | null; error?: string }) => void,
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
        const id = callIdByChannel.get(channelKey(workspaceId, channelId));
        const call = id ? callsById.get(id) : undefined;
        cb?.({ ok: true, call: call ? snapshot(call) : null });
      } catch {
        cb?.({ ok: false, error: 'server' });
      }
    },
  );

  socket.on(
    'call:sync',
    async (
      payload: { workspaceId?: string },
      cb?: (r: { ok: boolean; calls?: ActiveChatCall[]; error?: string }) => void,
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
        const calls: ActiveChatCall[] = [];
        for (const call of callsById.values()) {
          if (call.workspaceId !== workspaceId) continue;
          if (!(await deps.isChannelMember(workspaceId, call.channelId, userId))) continue;
          await hydrateCallChannelMeta(deps, call);
          calls.push(snapshot(call));
        }
        cb?.({ ok: true, calls });
      } catch {
        cb?.({ ok: false, error: 'server' });
      }
    },
  );

  socket.on(
    'call:start',
    async (
      payload: { workspaceId?: string; channelId?: string; mode?: ChatCallMode },
      cb?: (r: { ok: boolean; call?: ActiveChatCall; error?: string }) => void,
    ) => {
      try {
        const workspaceId = payload?.workspaceId;
        const channelId = payload?.channelId;
        const mode = payload?.mode === 'video' ? 'video' : 'audio';
        if (process.env.NODE_ENV !== 'production') {
          console.log(
            JSON.stringify({ event: 'call:start', userId, workspaceId, channelId, mode }),
          );
        }
        if (typeof workspaceId !== 'string' || typeof channelId !== 'string') {
          cb?.({ ok: false, error: 'invalid' });
          return;
        }
        if (!(await deps.isChannelMember(workspaceId, channelId, userId))) {
          cb?.({ ok: false, error: 'forbidden' });
          return;
        }

        await leaveCurrentCall();

        const key = channelKey(workspaceId, channelId);
        let created = false;
        let call = callIdByChannel.get(key) ? callsById.get(callIdByChannel.get(key)!) : undefined;
        if (!call) {
          created = true;
          const callId = randomUUID();
          const row = await participantRow(deps, userId);
          call = {
            callId,
            workspaceId,
            channelId,
            mode,
            hostId: userId,
            startedAt: Date.now(),
            participants: [row],
            participantIds: new Set([userId]),
          };
          callsById.set(callId, call);
          callIdByChannel.set(key, callId);
          scheduleRingTimeout(io, deps, call);
        } else if (!call.participantIds.has(userId)) {
          const row = await participantRow(deps, userId);
          call.participantIds.add(userId);
          call.participants.push(row);
        }

        joinedCallId = call.callId;
        await socket.join(callSocketRoom(call.callId));

        const body = snapshot(call);
        cb?.({ ok: true, call: body });

        const shouldRing =
          created || (call.participantIds.size === 1 && call.hostId === userId);
        if (shouldRing) {
          const callerName =
            body.participants.find((p) => p.userId === userId)?.userName ?? 'Member';
          await emitCallRing(io, deps, call, userId, callerName);
        }
        io.to(callSocketRoom(call.callId)).emit('call:participants', {
          callId: call.callId,
          participants: call.participants,
        });
        if (!created) {
          io.to(callSocketRoom(call.callId)).emit('call:peer-joined', {
            callId: call.callId,
            userId,
            userName: body.participants.find((p) => p.userId === userId)?.userName ?? 'Member',
          });
        }
        if (call.participantIds.size >= 2) {
          clearRingTimer(call);
        }
      } catch {
        cb?.({ ok: false, error: 'server' });
      }
    },
  );

  socket.on(
    'call:join',
    async (
      payload: { workspaceId?: string; channelId?: string; callId?: string },
      cb?: (r: { ok: boolean; call?: ActiveChatCall; error?: string }) => void,
    ) => {
      try {
        const workspaceId = payload?.workspaceId;
        const channelId = payload?.channelId;
        const callId = payload?.callId;
        if (typeof workspaceId !== 'string' || typeof channelId !== 'string') {
          cb?.({ ok: false, error: 'invalid' });
          return;
        }
        if (!(await deps.isChannelMember(workspaceId, channelId, userId))) {
          cb?.({ ok: false, error: 'forbidden' });
          return;
        }

        const key = channelKey(workspaceId, channelId);
        const resolvedId = callId ?? callIdByChannel.get(key);
        if (!resolvedId) {
          cb?.({ ok: false, error: 'no_call' });
          return;
        }
        const call = callsById.get(resolvedId);
        if (!call || call.channelId !== channelId || call.workspaceId !== workspaceId) {
          cb?.({ ok: false, error: 'no_call' });
          return;
        }

        await leaveCurrentCall();

        if (!call.participantIds.has(userId)) {
          const row = await participantRow(deps, userId);
          call.participantIds.add(userId);
          call.participants.push(row);
        }

        joinedCallId = call.callId;
        await socket.join(callSocketRoom(call.callId));

        const body = snapshot(call);
        cb?.({ ok: true, call: body });

        io.to(callSocketRoom(call.callId)).emit('call:participants', {
          callId: call.callId,
          participants: call.participants,
        });
        io.to(callSocketRoom(call.callId)).emit('call:peer-joined', {
          callId: call.callId,
          userId,
          userName: body.participants.find((p) => p.userId === userId)?.userName ?? 'Member',
        });
        if (call.participantIds.size >= 2) {
          clearRingTimer(call);
        }
      } catch {
        cb?.({ ok: false, error: 'server' });
      }
    },
  );

  socket.on('call:leave', async (payload: { callId?: string }) => {
    const callId = payload?.callId;
    if (typeof callId !== 'string') return;
    if (joinedCallId === callId) {
      await leaveCurrentCall();
      return;
    }
    const call = callsById.get(callId);
    if (call?.participantIds.has(userId)) {
      joinedCallId = callId;
      await leaveCurrentCall();
    }
  });

  socket.on(
    'call:decline',
    async (payload: { callId?: string; channelId?: string; reason?: string }) => {
      if (typeof payload?.callId !== 'string') return;
      const call = callsById.get(payload.callId);
      const userName = (await deps.displayName(userId))?.trim() || 'Member';
      const body = {
        callId: payload.callId,
        userId,
        userName,
        reason: payload?.reason === 'busy' ? 'busy' : 'declined',
      };
      io.to(callSocketRoom(payload.callId)).emit('call:declined', body);
      if (call?.hostId) {
        io.to(`user:${call.hostId}`).emit('call:declined', body);
      }
      if (call && userId !== call.hostId) {
        await hydrateCallChannelMeta(deps, call);
        const aloneHost = call.participantIds.size === 1;
        if (call.channelType === 'DIRECT' && aloneHost) {
          await endCall(io, deps, call);
        }
      }
    },
  );

  socket.on(
    'call:signal',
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
      io.to(`user:${toUserId}`).emit('call:signal', {
        callId,
        fromUserId: userId,
        signal,
      });
    },
  );
}
