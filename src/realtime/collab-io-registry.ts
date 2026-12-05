import type { Server } from 'socket.io';

import { publishRealtime } from './realtime-bus.js';

let collabIo: Server | null = null;

export function setCollabIo(io: Server): void {
  collabIo = io;
}

export function getCollabIo(): Server | null {
  return collabIo;
}

export function emitToRoom(room: string, event: string, payload: unknown): void {
  collabIo?.to(room).emit(event, payload);
  publishRealtime({ room, event, payload });
}
