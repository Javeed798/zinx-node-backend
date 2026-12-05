import type { Server } from 'socket.io';

import { publishRealtime } from './realtime-bus.js';

function emitToUser(io: Server, userId: string, event: string, payload: unknown): void {
  const room = `user:${userId}`;
  io.to(room).emit(event, payload);
  publishRealtime({ room, event, payload });
}

/** Ring a channel's members. Only members are told about the call, so private DMs stay private. */
export function fanoutCallRing(
  io: Server,
  callerId: string,
  memberUserIds: string[],
  ring: unknown,
  channelActive: unknown,
): void {
  for (const userId of memberUserIds) {
    emitToUser(io, userId, 'call:channel-active', channelActive);
    if (userId !== callerId) emitToUser(io, userId, 'call:ring', ring);
  }
}

/** Tell every channel member the call ended (including users still on the incoming prompt). */
export function fanoutCallEnd(io: Server, memberUserIds: string[], payload: unknown): void {
  for (const userId of memberUserIds) {
    emitToUser(io, userId, 'call:end', payload);
  }
}
